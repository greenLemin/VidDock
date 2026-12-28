import type { DomMediaItem, DomMediaReport } from '@viddock/shared';
import { sanitizeThumbnailUrl } from '@viddock/shared';

export function resolveUrl(url: string, base?: string): string {
  if (!url || typeof url !== 'string') return '';
  try {
    const baseUri =
      base ||
      (typeof document !== 'undefined' ? document.baseURI : undefined) ||
      (typeof window !== 'undefined' ? window.location?.href : undefined);
    return baseUri ? new URL(url, baseUri).href : new URL(url).href;
  } catch {
    return url;
  }
}

export function isTrackerOrHidden(el: HTMLMediaElement): boolean {
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toLowerCase();

  if (tag === 'video') {
    const v = el as HTMLVideoElement;
    const is0x0 =
      (v.videoWidth === 0 && v.videoHeight === 0 && v.clientWidth === 0 && v.clientHeight === 0) ||
      (v.getAttribute?.('width') === '0' && v.getAttribute?.('height') === '0');

    const style = typeof el.style !== 'undefined' ? el.style : undefined;
    const isHiddenStyle = style?.display === 'none' || style?.visibility === 'hidden' || style?.opacity === '0';

    if (is0x0 && isHiddenStyle && (!el.duration || el.duration === 0)) {
      return true;
    }
  } else if (tag === 'audio') {
    const style = typeof el.style !== 'undefined' ? el.style : undefined;
    const isHiddenStyle = style?.display === 'none' || style?.visibility === 'hidden';
    const hasNoSize = el.clientWidth === 0 && el.clientHeight === 0;
    if (isHiddenStyle && hasNoSize && (!el.duration || el.duration === 0)) {
      return true;
    }
  }

  return false;
}

export function collectMediaElements(
  root: Document | ShadowRoot | Element,
  onShadowRoot?: (sr: ShadowRoot) => void,
  visitedRoots: WeakSet<object> = new WeakSet(),
): HTMLMediaElement[] {
  const list: HTMLMediaElement[] = [];

  const walker = (node: Node) => {
    if (!node) return;
    if (node.nodeType === 1 /* Node.ELEMENT_NODE */) {
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (tag === 'video' || tag === 'audio') {
        list.push(el as HTMLMediaElement);
      }

      if (el.shadowRoot && !visitedRoots.has(el.shadowRoot)) {
        visitedRoots.add(el.shadowRoot);
        onShadowRoot?.(el.shadowRoot);
        walker(el.shadowRoot);
      }
    }

    const children = node.childNodes;
    if (children) {
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child) walker(child);
      }
    }
  };

  walker(root);
  return list;
}

export function harvestPageMetadata(doc?: Document): { pageTitle: string; ogTitle?: string } {
  const targetDoc = doc || (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc) {
    return { pageTitle: 'Web Video' };
  }

  const pageTitle = targetDoc.title || '';
  const ogTitle =
    (targetDoc.querySelector?.('meta[property="og:title"]') as HTMLMetaElement)?.content ||
    (targetDoc.querySelector?.('meta[name="twitter:title"]') as HTMLMetaElement)?.content ||
    undefined;

  return { pageTitle, ogTitle };
}

interface ShadowObserverEntry {
  observer: MutationObserver;
  root: ShadowRoot;
}

export class VideoDetector {
  private reportedUrls = new Set<string>();
  private reportedSignatures = new Map<string, string>();
  private observedShadowRoots = new WeakSet<ShadowRoot>();
  private shadowObservers: ShadowObserverEntry[] = [];
  private hookedMediaElements = new WeakSet<HTMLMediaElement>();
  private mainObserver: MutationObserver | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastUrl: string = '';
  private active = false;

  private boundRouteListener = () => this.handleRouteChange();

  constructor(
    private readonly onMediaDiscovered?: (report: DomMediaReport) => void,
    private readonly doc: Document = typeof document !== 'undefined' ? document : ({} as Document),
    private readonly win: Window = typeof window !== 'undefined' ? window : ({} as Window),
  ) {
    if (this.win?.location?.href) {
      this.lastUrl = this.win.location.href;
    }
  }

  public start(): void {
    if (this.active) return;
    this.active = true;

    // Initial scan
    if (this.doc?.readyState === 'loading') {
      this.doc.addEventListener?.('DOMContentLoaded', () => this.scheduleScan(), { once: true });
    } else {
      this.scheduleScan();
    }

    // Attach SPA route change listeners
    if (typeof this.win?.addEventListener === 'function') {
      this.win.addEventListener('popstate', this.boundRouteListener);
      this.win.addEventListener('hashchange', this.boundRouteListener);
    }

    // Main MutationObserver
    if (typeof MutationObserver !== 'undefined' && this.doc?.documentElement) {
      this.mainObserver = new MutationObserver((mutations) => this.handleMutations(mutations));
      this.mainObserver.observe(this.doc.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'poster', 'data-src'],
      });
    }
  }

  public stop(): void {
    this.active = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.mainObserver) {
      this.mainObserver.disconnect();
      this.mainObserver = null;
    }
    for (const entry of this.shadowObservers) {
      try {
        entry.observer.disconnect();
      } catch {}
    }
    this.shadowObservers = [];
    this.observedShadowRoots = new WeakSet();
    this.hookedMediaElements = new WeakSet();

    if (typeof this.win?.removeEventListener === 'function') {
      this.win.removeEventListener('popstate', this.boundRouteListener);
      this.win.removeEventListener('hashchange', this.boundRouteListener);
    }
  }

  public reset(): void {
    this.clearReportedUrls();
    this.scan();
  }

  public scheduleScan(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => this.scan());
      } else {
        this.scan();
      }
    }, 200);
  }

  public scan(rootNode?: Document | ShadowRoot | Element): DomMediaReport | null {
    if (this.win?.location?.href && this.win.location.href !== this.lastUrl) {
      this.lastUrl = this.win.location.href;
      this.clearReportedUrls();
    }

    const root = rootNode || this.doc;
    if (!root) return null;

    const { pageTitle, ogTitle } = harvestPageMetadata(this.doc);
    const discovered: DomMediaItem[] = [];
    const visitedInScan = new WeakSet<object>();

    this.pruneDetachedShadowObservers();

    const elements = collectMediaElements(root, (sr) => this.observeShadowRoot(sr), visitedInScan);

    for (let elementIndex = 0; elementIndex < elements.length; elementIndex++) {
      const el = elements[elementIndex]!;
      if (isTrackerOrHidden(el)) continue;

      const isVideo = el.tagName.toLowerCase() === 'video';
      const kind: 'video' | 'audio' = isVideo ? 'video' : 'audio';
      const pageHref = this.win?.location?.href || this.doc.baseURI || '';
      const resolvedElementSrc = (() => {
        const rawSrc = el.currentSrc || el.src || el.getAttribute?.('src') || el.getAttribute?.('data-src') || '';
        return rawSrc ? resolveUrl(rawSrc, this.doc.baseURI || pageHref) : undefined;
      })();
      const rawPoster = isVideo ? (el as HTMLVideoElement).poster : undefined;
      // SEC-D1 (round 2): first-party https-only posters; never an extension GET to an arbitrary or
      // private host chosen by the page.
      const poster = sanitizeThumbnailUrl(rawPoster, {
        base: this.doc.baseURI || pageHref,
        pageUrl: pageHref,
        mediaUrl: resolvedElementSrc,
      });
      const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined;

      const vEl = isVideo ? (el as HTMLVideoElement) : null;
      const width = vEl?.videoWidth || el.clientWidth || undefined;
      const height = vEl?.videoHeight || el.clientHeight || undefined;
      const elementTitle = ((el as { title?: string }).title || el.getAttribute?.('title') || '').trim() || undefined;

      const drmDetected = Boolean((el as { mediaKeys?: unknown }).mediaKeys);
      const unsupportedReason = drmDetected ? 'DRM-protected stream (EME / Widevine / PlayReady)' : undefined;
      // Poster/title/currentSrc are included so lazy metadata updates re-emit exactly once.
      const signature = `${duration ?? ''}|${width ?? ''}|${height ?? ''}|${Boolean(drmDetected)}|${
        poster ?? ''
      }|${elementTitle ?? ''}|${el.currentSrc || ''}|${pageTitle}|${ogTitle ?? ''}`;

      // 1. Direct src attribute or currentSrc
      const src = el.currentSrc || el.src || el.getAttribute?.('src') || el.getAttribute?.('data-src') || '';
      if (src) {
        const resolvedSrc = resolveUrl(src, this.doc.baseURI || this.win.location?.href);
        const signatureKey = `${src}|el:${elementIndex}`;
        if (/^https?:|^blob:/i.test(resolvedSrc) && this.reportedSignatures.get(signatureKey) !== signature) {
          this.reportedUrls.add(src);
          this.reportedSignatures.set(signatureKey, signature);
          discovered.push({
            url: resolvedSrc,
            kind,
            title: elementTitle,
            duration,
            poster,
            blob: resolvedSrc.startsWith('blob:') || src.startsWith('blob:'),
            width: width || undefined,
            height: height || undefined,
            drmDetected,
            unsupportedReason,
          });
        }
      }

      // 2. <source> child elements
      const sources = el.querySelectorAll ? el.querySelectorAll<HTMLSourceElement>('source') : [];
      for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex++) {
        const source = sources[sourceIndex]!;
        const sourceUrl = source.src || source.getAttribute?.('src') || source.getAttribute?.('data-src') || '';
        if (sourceUrl) {
          const resolvedSourceUrl = resolveUrl(sourceUrl, this.doc.baseURI || this.win.location?.href);
          const signatureKey = `${sourceUrl}|el:${elementIndex}|src:${sourceIndex}`;
          if (/^https?:|^blob:/i.test(resolvedSourceUrl) && this.reportedSignatures.get(signatureKey) !== signature) {
            this.reportedUrls.add(sourceUrl);
            this.reportedSignatures.set(signatureKey, signature);
            discovered.push({
              url: resolvedSourceUrl,
              kind,
              title: elementTitle,
              duration,
              poster,
              blob: resolvedSourceUrl.startsWith('blob:') || sourceUrl.startsWith('blob:'),
              width: width || undefined,
              height: height || undefined,
              drmDetected,
              unsupportedReason,
            });
          }
        }
      }

      // Hook media events for async duration / dimensions / DRM
      this.hookMediaEvents(el);
    }

    if (discovered.length === 0) return null;

    const isIframe = typeof this.win !== 'undefined' && this.win.self !== this.win.top;
    const report: DomMediaReport = {
      type: 'domMedia',
      pageTitle: pageTitle || 'Web Video',
      pageUrl: this.win?.location?.href || '',
      ogTitle,
      isIframe,
      media: discovered,
    };

    if (this.onMediaDiscovered) {
      this.onMediaDiscovered(report);
    } else if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      try {
        chrome.runtime.sendMessage(report);
      } catch {}
    }

    return report;
  }

  public getReportedUrls(): ReadonlySet<string> {
    return this.reportedUrls;
  }

  public clearReportedUrls(): void {
    this.reportedUrls.clear();
    this.reportedSignatures.clear();
  }

  private inspectSubtreeForMediaAndShadow(root: Element | ShadowRoot): boolean {
    let found = false;
    if (root instanceof Element) {
      const tag = root.tagName ? root.tagName.toLowerCase() : '';
      if (tag === 'video' || tag === 'audio' || tag === 'source') {
        found = true;
      }
      if (root.shadowRoot) {
        this.observeShadowRoot(root.shadowRoot);
        found = true;
        if (this.inspectSubtreeForMediaAndShadow(root.shadowRoot)) {
          found = true;
        }
      }
    }

    if (root.querySelector?.('video, audio, source')) {
      found = true;
    }

    const descendants = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const child of Array.from(descendants)) {
      if (child.shadowRoot) {
        this.observeShadowRoot(child.shadowRoot);
        found = true;
        if (this.inspectSubtreeForMediaAndShadow(child.shadowRoot)) {
          found = true;
        }
      }
    }

    return found;
  }

  private handleMutations(mutations: MutationRecord[]): void {
    this.pruneDetachedShadowObservers();
    let shouldScan = false;
    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        const added = mutation.addedNodes;
        for (let i = 0; i < added.length; i++) {
          const node = added[i];
          if (node && node.nodeType === 1) {
            const el = node as Element;
            if (this.inspectSubtreeForMediaAndShadow(el)) {
              shouldScan = true;
            }
          }
        }
      } else if (mutation.type === 'attributes') {
        shouldScan = true;
      }
    }

    if (shouldScan) {
      this.scheduleScan();
    }
  }

  private observeShadowRoot(shadowRoot: ShadowRoot): void {
    if (typeof MutationObserver === 'undefined') return;
    if (this.observedShadowRoots.has(shadowRoot)) return;
    this.observedShadowRoots.add(shadowRoot);
    try {
      const obs = new MutationObserver((mutations) => this.handleMutations(mutations));
      obs.observe(shadowRoot, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'poster', 'data-src'],
      });
      this.shadowObservers.push({ observer: obs, root: shadowRoot });
    } catch {}
  }

  /** Disposes observers for shadow roots whose host was removed from the document (SPA churn). */
  private pruneDetachedShadowObservers(): void {
    if (this.shadowObservers.length === 0) return;
    const alive: ShadowObserverEntry[] = [];
    for (const entry of this.shadowObservers) {
      if (this.isShadowRootConnected(entry.root)) {
        alive.push(entry);
      } else {
        try {
          entry.observer.disconnect();
        } catch {}
        this.observedShadowRoots.delete(entry.root);
      }
    }
    this.shadowObservers = alive;
  }

  private isShadowRootConnected(root: ShadowRoot): boolean {
    const host = (root as ShadowRoot & { host?: Element }).host;
    if (!host) return true; // Cannot determine in lightweight/mocked DOMs - keep observing.
    if (typeof host.isConnected === 'boolean') return host.isConnected;
    const contains = (this.doc as Document).contains;
    if (typeof contains === 'function') return contains.call(this.doc, host);
    return true;
  }

  private hookMediaEvents(el: HTMLMediaElement): void {
    if (!el || typeof el.addEventListener !== 'function') return;
    // Hook exactly once per element; repeated scans must not accumulate listeners.
    if (this.hookedMediaElements.has(el)) return;
    this.hookedMediaElements.add(el);

    const onMetadata = () => {
      this.scheduleScan();
    };

    const onEncrypted = () => {
      this.scheduleScan();
    };

    try {
      el.addEventListener('loadedmetadata', onMetadata, { once: true });
      el.addEventListener('encrypted', onEncrypted, { once: true });
    } catch {}
  }

  private handleRouteChange(): void {
    if (this.win?.location?.href && this.win.location.href !== this.lastUrl) {
      this.lastUrl = this.win.location.href;
      this.clearReportedUrls();
      this.scheduleScan();
    }
  }
}

export function initVideoDetector(
  win: Window = typeof window !== 'undefined' ? window : ({} as Window),
  doc?: Document,
): VideoDetector | null {
  if (!win) return null;
  const guard = win as unknown as {
    __VIDDOCK_DETECTOR_INIT__?: boolean;
    __VIDDOCK_DETECTOR_INSTANCE__?: VideoDetector;
  };
  if (guard.__VIDDOCK_DETECTOR_INIT__) {
    const existing = guard.__VIDDOCK_DETECTOR_INSTANCE__;
    if (existing) {
      existing.reset();
      return existing;
    }
    return null;
  }
  guard.__VIDDOCK_DETECTOR_INIT__ = true;

  const detector = new VideoDetector(undefined, doc ?? win.document, win);
  guard.__VIDDOCK_DETECTOR_INSTANCE__ = detector;
  detector.start();

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
    chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
      if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'rescan') {
        const active = guard.__VIDDOCK_DETECTOR_INSTANCE__;
        if (active) active.reset();
        sendResponse?.({ ok: true });
      }
    });
  }

  return detector;
}

// Auto-run if injected into a browser environment
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  initVideoDetector(window);
}
