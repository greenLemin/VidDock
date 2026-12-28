import type { DomMediaItem, DomMediaReport } from '@viddock/shared';
import { sanitizeThumbnailUrl } from '@viddock/shared';

/** Built-in HTML tags permitted to host an open ShadowRoot per the DOM Living Standard. */
const SHADOW_CAPABLE_TAGS = new Set([
  'article',
  'aside',
  'blockquote',
  'body',
  'div',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'main',
  'nav',
  'p',
  'section',
  'span',
]);

const MAX_IDLE_NODES_PER_SLICE = 250;
const MOCK_SYNC_SHADOW_BUDGET = 16;
const SCAN_DEBOUNCE_MS = 200;
const SCAN_IDLE_TIMEOUT_MS = 250;
const SHADOW_IDLE_TIMEOUT_MS = 500;
const SHADOW_FALLBACK_DELAY_MS = 50;

interface IdleDeadlineLike {
  didTimeout: boolean;
  timeRemaining: () => number;
}

type IdleCallbackHandle = number;
type RequestIdleCallbackFn = (
  callback: (deadline: IdleDeadlineLike) => void,
  options?: { timeout?: number },
) => IdleCallbackHandle;
type CancelIdleCallbackFn = (handle: IdleCallbackHandle) => void;

type IdleHost = {
  requestIdleCallback?: RequestIdleCallbackFn;
  cancelIdleCallback?: CancelIdleCallbackFn;
};

type ShadowDiscoveryCursor =
  { kind: 'walker'; walker: TreeWalker; pendingStart: Element | null } | { kind: 'stack'; nodes: Node[] };

function getTagName(node: Node | null | undefined): string {
  if (!node || node.nodeType !== 1) return '';
  const tag = (node as Element).tagName;
  return typeof tag === 'string' ? tag.toLowerCase() : '';
}

function isMediaTag(tag: string): boolean {
  return tag === 'video' || tag === 'audio';
}

function isShadowCapableElement(el: Element): boolean {
  const tag = getTagName(el);
  if (!tag) return false;
  return tag.includes('-') || SHADOW_CAPABLE_TAGS.has(tag);
}

function hasElementChildren(root: Element | ShadowRoot): boolean {
  const firstEl = (root as { firstElementChild?: Element | null }).firstElementChild;
  if (firstEl !== undefined) {
    return firstEl !== null;
  }
  const children = root.childNodes;
  if (!children || children.length === 0) return false;
  for (let i = 0; i < children.length; i++) {
    if (children[i]?.nodeType === 1) return true;
  }
  return false;
}

function getTreeWalkerDocument(root: Document | ShadowRoot | Element): Document | null {
  if (!root) return null;
  if (typeof (root as Document).createTreeWalker === 'function') {
    return root as Document;
  }
  const ownerDoc = (root as Node).ownerDocument;
  if (ownerDoc && typeof ownerDoc.createTreeWalker === 'function') {
    return ownerDoc;
  }
  if (typeof document !== 'undefined' && typeof document.createTreeWalker === 'function') {
    return document;
  }
  return null;
}

function queryDirectMediaInRoot(
  root: Document | ShadowRoot | Element,
  seen: Set<HTMLMediaElement>,
): HTMLMediaElement[] {
  const collected: HTMLMediaElement[] = [];
  const addMedia = (el: HTMLMediaElement) => {
    if (!seen.has(el)) {
      seen.add(el);
      collected.push(el);
    }
  };

  if (root.nodeType === 1 && isMediaTag(getTagName(root as Element))) {
    addMedia(root as HTMLMediaElement);
  }

  let matchedCount = 0;
  if (typeof root.querySelectorAll === 'function') {
    const matches = root.querySelectorAll<HTMLMediaElement>('video, audio');
    matchedCount = matches.length;
    for (let i = 0; i < matches.length; i++) {
      const item = matches[i];
      if (item) addMedia(item);
    }
  }

  // Lightweight mock DOM fallback: some unit tests stub querySelectorAll() to []
  // while providing childNodes or querySelector() without createTreeWalker.
  if (matchedCount === 0 && !getTreeWalkerDocument(root)) {
    const hasChildNodes = Boolean(root.childNodes && root.childNodes.length > 0);
    const singleMatch = typeof root.querySelector === 'function' ? root.querySelector('video, audio') : null;
    if (singleMatch && isMediaTag(getTagName(singleMatch))) {
      addMedia(singleMatch as HTMLMediaElement);
    } else if (hasChildNodes && typeof root.querySelectorAll !== 'function') {
      const stack: Node[] = [];
      for (let i = root.childNodes.length - 1; i >= 0; i--) {
        const child = root.childNodes[i];
        if (child) stack.push(child);
      }
      while (stack.length > 0) {
        const node = stack.pop()!;
        if (node.nodeType === 1 && isMediaTag(getTagName(node))) {
          addMedia(node as HTMLMediaElement);
        }
        const children = node.childNodes;
        if (children) {
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (child) stack.push(child);
          }
        }
      }
    }
  }

  return collected;
}

function discoverOpenShadowRoots(
  root: Document | ShadowRoot | Element,
  onShadowRoot?: (sr: ShadowRoot) => void,
  visitedRoots: WeakSet<object> = new WeakSet(),
): ShadowRoot[] {
  const discovered: ShadowRoot[] = [];
  const rootQueue: Array<Document | ShadowRoot | Element> = [root];
  const showElement = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_ELEMENT : 1;

  const recordShadowRoot = (sr: ShadowRoot) => {
    if (visitedRoots.has(sr)) return;
    visitedRoots.add(sr);
    discovered.push(sr);
    onShadowRoot?.(sr);
    rootQueue.push(sr);
  };

  while (rootQueue.length > 0) {
    const currentRoot = rootQueue.shift()!;
    const walkerDoc = getTreeWalkerDocument(currentRoot);

    if (walkerDoc) {
      const startNode =
        currentRoot === walkerDoc ? (walkerDoc.documentElement ?? (currentRoot as Node)) : (currentRoot as Node);
      if (startNode.nodeType === 1) {
        const startEl = startNode as Element;
        if (isShadowCapableElement(startEl) && startEl.shadowRoot) {
          recordShadowRoot(startEl.shadowRoot);
        }
      }
      const walker = walkerDoc.createTreeWalker(startNode, showElement);
      let next = walker.nextNode();
      while (next) {
        const el = next as Element;
        if (isShadowCapableElement(el) && el.shadowRoot) {
          recordShadowRoot(el.shadowRoot);
        }
        next = walker.nextNode();
      }
    } else {
      // Iterative fallback for lightweight mock DOMs without createTreeWalker.
      const stack: Node[] = [currentRoot as Node];
      while (stack.length > 0) {
        const node = stack.pop()!;
        if (node.nodeType === 1) {
          const el = node as Element;
          if (isShadowCapableElement(el) && el.shadowRoot) {
            recordShadowRoot(el.shadowRoot);
          }
        }
        const children = node.childNodes;
        if (children) {
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (child) stack.push(child);
          }
        }
      }
    }
  }

  return discovered;
}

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
  trackedShadowRoots?: Iterable<ShadowRoot>,
): HTMLMediaElement[] {
  if (!root) return [];

  const seen = new Set<HTMLMediaElement>();
  const list = queryDirectMediaInRoot(root, seen);

  const shadowRoots = trackedShadowRoots
    ? Array.from(trackedShadowRoots)
    : discoverOpenShadowRoots(root, onShadowRoot, visitedRoots);

  for (let i = 0; i < shadowRoots.length; i++) {
    const sr = shadowRoots[i];
    if (!sr) continue;
    const shadowMedia = queryDirectMediaInRoot(sr, seen);
    for (let j = 0; j < shadowMedia.length; j++) {
      list.push(shadowMedia[j]!);
    }
  }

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
  private trackedShadowRoots = new Set<ShadowRoot>();
  private shadowObservers: ShadowObserverEntry[] = [];
  private mediaRegistry = new Set<HTMLMediaElement>();
  private dirtyMediaElements = new Set<HTMLMediaElement>();
  private mediaElementIds = new WeakMap<HTMLMediaElement, number>();
  private nextMediaElementId = 0;
  private hookedMediaElements = new WeakSet<HTMLMediaElement>();
  private pendingShadowSubtrees = new Set<Element | ShadowRoot>();
  private activeShadowCursor: ShadowDiscoveryCursor | null = null;
  private mainObserver: MutationObserver | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private idleScanHandle: IdleCallbackHandle | null = null;
  private shadowDiscoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private shadowDiscoveryIdleHandle: IdleCallbackHandle | null = null;
  private initialIndexComplete = false;
  private needsFullScan = false;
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
    this.needsFullScan = true;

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
    this.cancelIdleScan();
    this.cancelShadowDiscovery();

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
    this.trackedShadowRoots.clear();
    this.mediaRegistry.clear();
    this.dirtyMediaElements.clear();
    this.pendingShadowSubtrees.clear();
    this.activeShadowCursor = null;
    this.hookedMediaElements = new WeakSet();
    this.initialIndexComplete = false;
    this.needsFullScan = false;

    if (typeof this.win?.removeEventListener === 'function') {
      this.win.removeEventListener('popstate', this.boundRouteListener);
      this.win.removeEventListener('hashchange', this.boundRouteListener);
    }
  }

  public reset(): void {
    this.clearReportedUrls();
    this.initialIndexComplete = false;
    this.needsFullScan = true;
    this.scan();
  }

  public scheduleScan(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.cancelIdleScan();

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const ric = this.getRequestIdleCallback();
      if (ric) {
        this.idleScanHandle = ric(
          () => {
            this.idleScanHandle = null;
            this.runScheduledScan();
          },
          { timeout: SCAN_IDLE_TIMEOUT_MS },
        );
      } else {
        this.runScheduledScan();
      }
    }, SCAN_DEBOUNCE_MS);
  }

  public scan(rootNode?: Document | ShadowRoot | Element): DomMediaReport | null {
    this.syncRouteState();

    const root = rootNode || this.doc;
    if (!root) return null;

    this.pruneDetachedShadowObservers();
    this.pruneDetachedMediaElements();

    let elements: HTMLMediaElement[];
    if (rootNode) {
      const visitedInScan = new WeakSet<object>();
      elements = collectMediaElements(rootNode, (sr) => this.observeShadowRoot(sr), visitedInScan);
      for (let i = 0; i < elements.length; i++) {
        this.mediaRegistry.add(elements[i]!);
      }
    } else if (!this.initialIndexComplete || this.needsFullScan) {
      const visitedInScan = new WeakSet<object>();
      elements = collectMediaElements(root, (sr) => this.observeShadowRoot(sr), visitedInScan);
      for (let i = 0; i < elements.length; i++) {
        this.mediaRegistry.add(elements[i]!);
      }
      this.initialIndexComplete = true;
      this.needsFullScan = false;
      this.dirtyMediaElements.clear();
    } else {
      // Already indexed: query native 'video, audio' across root and tracked shadow roots only.
      elements = collectMediaElements(root, undefined, new WeakSet(), this.trackedShadowRoots);
      for (let i = 0; i < elements.length; i++) {
        this.mediaRegistry.add(elements[i]!);
      }
      this.dirtyMediaElements.clear();
    }

    return this.evaluateMediaElements(elements);
  }

  public getReportedUrls(): ReadonlySet<string> {
    return this.reportedUrls;
  }

  public clearReportedUrls(): void {
    this.reportedUrls.clear();
    this.reportedSignatures.clear();
  }

  private runScheduledScan(): DomMediaReport | null {
    if (!this.initialIndexComplete || this.needsFullScan) {
      return this.scan();
    }
    return this.scanDirtyElements();
  }

  private scanDirtyElements(): DomMediaReport | null {
    this.syncRouteState();
    if (this.needsFullScan) {
      return this.scan();
    }

    this.pruneDetachedShadowObservers();
    this.pruneDetachedMediaElements();

    if (this.dirtyMediaElements.size === 0) return null;

    const candidates: HTMLMediaElement[] = [];
    for (const el of this.dirtyMediaElements) {
      if (this.isElementConnected(el)) {
        candidates.push(el);
      } else {
        this.mediaRegistry.delete(el);
      }
    }
    this.dirtyMediaElements.clear();

    if (candidates.length === 0) return null;
    return this.evaluateMediaElements(candidates);
  }

  private evaluateMediaElements(elements: HTMLMediaElement[]): DomMediaReport | null {
    if (elements.length === 0) return null;

    const { pageTitle, ogTitle } = harvestPageMetadata(this.doc);
    const discovered: DomMediaItem[] = [];
    const pageHref = this.win?.location?.href || this.doc.baseURI || '';
    const baseHref = this.doc.baseURI || pageHref;

    for (let i = 0; i < elements.length; i++) {
      const el = elements[i]!;
      if (isTrackerOrHidden(el)) continue;

      const elementId = this.getMediaElementId(el);
      const isVideo = el.tagName.toLowerCase() === 'video';
      const kind: 'video' | 'audio' = isVideo ? 'video' : 'audio';
      const rawDirectSrc = el.currentSrc || el.src || el.getAttribute?.('src') || el.getAttribute?.('data-src') || '';
      const resolvedElementSrc = rawDirectSrc ? resolveUrl(rawDirectSrc, baseHref) : undefined;
      const rawPoster = isVideo ? (el as HTMLVideoElement).poster : undefined;
      // SEC-D1 (round 2): first-party https-only posters; never an extension GET to an arbitrary or
      // private host chosen by the page.
      const poster = sanitizeThumbnailUrl(rawPoster, {
        base: baseHref,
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
      if (rawDirectSrc) {
        const resolvedSrc = resolvedElementSrc || resolveUrl(rawDirectSrc, baseHref);
        const signatureKey = `${rawDirectSrc}|el:${elementId}`;
        if (/^https?:|^blob:/i.test(resolvedSrc) && this.reportedSignatures.get(signatureKey) !== signature) {
          this.reportedUrls.add(rawDirectSrc);
          this.reportedSignatures.set(signatureKey, signature);
          discovered.push({
            url: resolvedSrc,
            kind,
            title: elementTitle,
            duration,
            poster,
            blob: resolvedSrc.startsWith('blob:') || rawDirectSrc.startsWith('blob:'),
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
          const resolvedSourceUrl = resolveUrl(sourceUrl, baseHref);
          const signatureKey = `${sourceUrl}|el:${elementId}|src:${sourceIndex}`;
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

  private getMediaElementId(el: HTMLMediaElement): number {
    let id = this.mediaElementIds.get(el);
    if (id === undefined) {
      id = this.nextMediaElementId++;
      this.mediaElementIds.set(el, id);
    }
    return id;
  }

  private registerAndMarkDirty(el: HTMLMediaElement): void {
    this.mediaRegistry.add(el);
    this.dirtyMediaElements.add(el);
  }

  private asMediaElement(node: Node | null | undefined): HTMLMediaElement | null {
    if (!node || node.nodeType !== 1) return null;
    const tag = getTagName(node);
    return isMediaTag(tag) ? (node as HTMLMediaElement) : null;
  }

  private findParentMediaElement(node: Node | null | undefined): HTMLMediaElement | null {
    let current = node ? node.parentNode : null;
    while (current) {
      const media = this.asMediaElement(current);
      if (media) return media;
      current = current.parentNode;
    }
    return null;
  }

  private collectDirectMediaCandidates(root: Element | ShadowRoot): boolean {
    if (typeof root.querySelectorAll !== 'function') return false;
    const matches = root.querySelectorAll('video, audio, source');
    let foundMedia = false;
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      if (!match) continue;
      const tag = getTagName(match);
      if (isMediaTag(tag)) {
        this.registerAndMarkDirty(match as HTMLMediaElement);
        foundMedia = true;
      } else if (tag === 'source') {
        const parentMedia = this.findParentMediaElement(match);
        if (parentMedia) {
          this.registerAndMarkDirty(parentMedia);
          foundMedia = true;
        }
      }
    }
    return foundMedia;
  }

  private inspectAddedElement(el: Element, mutationTarget?: Node | null): boolean {
    let foundMedia = false;
    const tag = getTagName(el);

    if (isMediaTag(tag)) {
      this.registerAndMarkDirty(el as HTMLMediaElement);
      return true;
    }

    if (tag === 'source') {
      const parentMedia = this.findParentMediaElement(el) || this.asMediaElement(mutationTarget);
      if (parentMedia) {
        this.registerAndMarkDirty(parentMedia);
        return true;
      }
      return false;
    }

    if (el.shadowRoot) {
      this.observeShadowRoot(el.shadowRoot);
      if (this.collectDirectMediaCandidates(el.shadowRoot)) {
        foundMedia = true;
      }
      if (hasElementChildren(el.shadowRoot)) {
        if (this.enqueueShadowDiscovery(el.shadowRoot)) {
          foundMedia = true;
        }
      }
    }

    if (hasElementChildren(el)) {
      if (this.collectDirectMediaCandidates(el)) {
        foundMedia = true;
      }
      if (this.enqueueShadowDiscovery(el)) {
        foundMedia = true;
      }
    }

    return foundMedia;
  }

  private enqueueShadowDiscovery(subtree: Element | ShadowRoot): boolean {
    const hasIdle = Boolean(this.getRequestIdleCallback());
    const hasWalker = Boolean(getTreeWalkerDocument(subtree) || getTreeWalkerDocument(this.doc));

    if (hasIdle || hasWalker) {
      this.pendingShadowSubtrees.add(subtree);
      this.scheduleShadowDiscovery();
      return false;
    }

    // Lightweight mock DOM fallback (no requestIdleCallback and no createTreeWalker):
    // inspect a tiny bounded budget synchronously and defer any remainder via timer fallback.
    let foundMedia = false;
    const stack: Node[] = [];
    const pushChildren = (node: Node) => {
      const children = node.childNodes;
      if (!children) return;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && child.nodeType === 1) stack.push(child);
      }
    };
    pushChildren(subtree);

    let visited = 0;
    while (stack.length > 0 && visited < MOCK_SYNC_SHADOW_BUDGET) {
      const el = stack.pop() as Element;
      visited++;
      if (isShadowCapableElement(el) && el.shadowRoot && !this.observedShadowRoots.has(el.shadowRoot)) {
        this.observeShadowRoot(el.shadowRoot);
        if (this.collectDirectMediaCandidates(el.shadowRoot)) {
          foundMedia = true;
        }
        pushChildren(el.shadowRoot);
      }
      pushChildren(el);
    }

    if (stack.length > 0) {
      for (let i = 0; i < stack.length; i++) {
        this.pendingShadowSubtrees.add(stack[i] as Element);
      }
      this.scheduleShadowDiscovery();
    }

    return foundMedia;
  }

  private scheduleShadowDiscovery(): void {
    if (this.shadowDiscoveryIdleHandle !== null || this.shadowDiscoveryTimer !== null) return;
    if (this.activeShadowCursor === null && this.pendingShadowSubtrees.size === 0) return;

    const ric = this.getRequestIdleCallback();
    if (ric) {
      this.shadowDiscoveryIdleHandle = ric(
        (deadline) => {
          this.shadowDiscoveryIdleHandle = null;
          this.flushPendingShadowSubtrees(deadline);
        },
        { timeout: SHADOW_IDLE_TIMEOUT_MS },
      );
    } else {
      this.shadowDiscoveryTimer = setTimeout(() => {
        this.shadowDiscoveryTimer = null;
        this.flushPendingShadowSubtrees();
      }, SHADOW_FALLBACK_DELAY_MS);
    }
  }

  private createShadowCursor(subtree: Element | ShadowRoot): ShadowDiscoveryCursor | null {
    const walkerDoc = getTreeWalkerDocument(subtree) || getTreeWalkerDocument(this.doc);
    if (walkerDoc) {
      const showElement = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_ELEMENT : 1;
      const walker = walkerDoc.createTreeWalker(subtree, showElement);
      const pendingStart = subtree.nodeType === 1 ? (subtree as Element) : null;
      return { kind: 'walker', walker, pendingStart };
    }
    const nodes: Node[] = [];
    if (subtree.nodeType === 1) {
      nodes.push(subtree);
    } else if (subtree.childNodes) {
      for (let i = subtree.childNodes.length - 1; i >= 0; i--) {
        const child = subtree.childNodes[i];
        if (child && child.nodeType === 1) nodes.push(child);
      }
    }
    return nodes.length > 0 ? { kind: 'stack', nodes } : null;
  }

  private nextElementFromCursor(cursor: ShadowDiscoveryCursor): Element | null {
    if (cursor.kind === 'walker') {
      if (cursor.pendingStart) {
        const start = cursor.pendingStart;
        cursor.pendingStart = null;
        return start;
      }
      const next = cursor.walker.nextNode();
      return next ? (next as Element) : null;
    }

    while (cursor.nodes.length > 0) {
      const node = cursor.nodes.pop()!;
      if (node.nodeType === 1) {
        const children = node.childNodes;
        if (children) {
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (child && child.nodeType === 1) cursor.nodes.push(child);
          }
        }
        return node as Element;
      }
    }
    return null;
  }

  private flushPendingShadowSubtrees(deadline?: IdleDeadlineLike): void {
    let steps = 0;
    let foundMedia = false;

    while (steps < MAX_IDLE_NODES_PER_SLICE) {
      if (deadline && steps > 0 && (steps & 31) === 0 && deadline.timeRemaining() <= 1) {
        break;
      }

      if (!this.activeShadowCursor) {
        const nextRoot = this.popNextPendingShadowSubtree();
        if (!nextRoot) break;
        if (!this.isSubtreeConnected(nextRoot)) continue;
        this.activeShadowCursor = this.createShadowCursor(nextRoot);
        if (!this.activeShadowCursor) continue;
      }

      const el = this.nextElementFromCursor(this.activeShadowCursor);
      if (!el) {
        this.activeShadowCursor = null;
        continue;
      }

      steps++;
      if (isShadowCapableElement(el) && el.shadowRoot && !this.observedShadowRoots.has(el.shadowRoot)) {
        this.observeShadowRoot(el.shadowRoot);
        if (this.collectDirectMediaCandidates(el.shadowRoot)) {
          foundMedia = true;
        }
        if (hasElementChildren(el.shadowRoot)) {
          this.pendingShadowSubtrees.add(el.shadowRoot);
        }
      }
    }

    if (foundMedia) {
      this.scheduleScan();
    }

    if (this.activeShadowCursor !== null || this.pendingShadowSubtrees.size > 0) {
      this.scheduleShadowDiscovery();
    }
  }

  private popNextPendingShadowSubtree(): Element | ShadowRoot | null {
    const iter = this.pendingShadowSubtrees.values().next();
    if (iter.done) return null;
    this.pendingShadowSubtrees.delete(iter.value);
    return iter.value;
  }

  private handleMutations(mutations: MutationRecord[]): void {
    this.pruneDetachedShadowObservers();
    let shouldScan = false;

    for (let m = 0; m < mutations.length; m++) {
      const mutation = mutations[m];
      if (!mutation) continue;

      if (mutation.type === 'childList') {
        const added = mutation.addedNodes;
        for (let i = 0; i < added.length; i++) {
          const node = added[i];
          if (node && node.nodeType === 1) {
            if (this.inspectAddedElement(node as Element, mutation.target)) {
              shouldScan = true;
            }
          }
        }
      } else if (mutation.type === 'attributes') {
        const target = mutation.target as Element | null;
        const tag = getTagName(target);
        if (!tag) continue;

        const attrName = typeof mutation.attributeName === 'string' ? mutation.attributeName.toLowerCase() : '';

        if (tag === 'video') {
          if (
            !attrName ||
            attrName === 'src' ||
            attrName === 'data-src' ||
            attrName === 'poster' ||
            attrName === 'title'
          ) {
            this.registerAndMarkDirty(target as HTMLMediaElement);
            shouldScan = true;
          }
        } else if (tag === 'audio') {
          if (
            attrName !== 'poster' &&
            (!attrName || attrName === 'src' || attrName === 'data-src' || attrName === 'title')
          ) {
            this.registerAndMarkDirty(target as HTMLMediaElement);
            shouldScan = true;
          }
        } else if (tag === 'source') {
          if (attrName !== 'poster' && (!attrName || attrName === 'src' || attrName === 'data-src')) {
            const parentMedia = this.findParentMediaElement(target);
            if (parentMedia) {
              this.registerAndMarkDirty(parentMedia);
              shouldScan = true;
            }
          }
        }
      }
    }

    if (shouldScan) {
      this.scheduleScan();
    }
  }

  private observeShadowRoot(shadowRoot: ShadowRoot): void {
    this.trackedShadowRoots.add(shadowRoot);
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
    if (this.shadowObservers.length === 0 && this.trackedShadowRoots.size === 0) return;

    if (this.shadowObservers.length > 0) {
      const alive: ShadowObserverEntry[] = [];
      for (const entry of this.shadowObservers) {
        if (this.isShadowRootConnected(entry.root)) {
          alive.push(entry);
        } else {
          try {
            entry.observer.disconnect();
          } catch {}
          this.observedShadowRoots.delete(entry.root);
          this.trackedShadowRoots.delete(entry.root);
          this.pendingShadowSubtrees.delete(entry.root);
        }
      }
      this.shadowObservers = alive;
    }

    for (const root of this.trackedShadowRoots) {
      if (!this.isShadowRootConnected(root)) {
        this.trackedShadowRoots.delete(root);
        this.pendingShadowSubtrees.delete(root);
      }
    }
  }

  private pruneDetachedMediaElements(): void {
    if (this.mediaRegistry.size === 0) return;
    for (const el of this.mediaRegistry) {
      if (!this.isElementConnected(el)) {
        this.mediaRegistry.delete(el);
        this.dirtyMediaElements.delete(el);
      }
    }
  }

  private isSubtreeConnected(root: Element | ShadowRoot): boolean {
    if (root.nodeType === 1) {
      return this.isElementConnected(root as Element);
    }
    return this.isShadowRootConnected(root as ShadowRoot);
  }

  private isElementConnected(el: Element): boolean {
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    const contains = (this.doc as Document).contains;
    if (typeof contains === 'function') return contains.call(this.doc, el);
    return true; // Cannot determine in lightweight/mocked DOMs - keep element.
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
      this.registerAndMarkDirty(el);
      this.scheduleScan();
    };

    const onEncrypted = () => {
      this.registerAndMarkDirty(el);
      this.scheduleScan();
    };

    try {
      el.addEventListener('loadedmetadata', onMetadata, { once: true });
      el.addEventListener('encrypted', onEncrypted, { once: true });
    } catch {}
  }

  private syncRouteState(): void {
    if (this.win?.location?.href && this.win.location.href !== this.lastUrl) {
      this.lastUrl = this.win.location.href;
      this.clearReportedUrls();
      this.needsFullScan = true;
    }
  }

  private handleRouteChange(): void {
    if (this.win?.location?.href && this.win.location.href !== this.lastUrl) {
      this.lastUrl = this.win.location.href;
      this.clearReportedUrls();
      this.needsFullScan = true;
      this.scheduleScan();
    }
  }

  private getRequestIdleCallback(): RequestIdleCallbackFn | null {
    const winRic = (this.win as unknown as IdleHost | undefined)?.requestIdleCallback;
    if (typeof winRic === 'function') return winRic.bind(this.win);
    const globalRic = (globalThis as unknown as IdleHost | undefined)?.requestIdleCallback;
    if (typeof globalRic === 'function') return globalRic.bind(globalThis);
    return null;
  }

  private getCancelIdleCallback(): CancelIdleCallbackFn | null {
    const winCic = (this.win as unknown as IdleHost | undefined)?.cancelIdleCallback;
    if (typeof winCic === 'function') return winCic.bind(this.win);
    const globalCic = (globalThis as unknown as IdleHost | undefined)?.cancelIdleCallback;
    if (typeof globalCic === 'function') return globalCic.bind(globalThis);
    return null;
  }

  private cancelIdleScan(): void {
    if (this.idleScanHandle !== null) {
      const cic = this.getCancelIdleCallback();
      try {
        cic?.(this.idleScanHandle);
      } catch {}
      this.idleScanHandle = null;
    }
  }

  private cancelShadowDiscovery(): void {
    if (this.shadowDiscoveryTimer !== null) {
      clearTimeout(this.shadowDiscoveryTimer);
      this.shadowDiscoveryTimer = null;
    }
    if (this.shadowDiscoveryIdleHandle !== null) {
      const cic = this.getCancelIdleCallback();
      try {
        cic?.(this.shadowDiscoveryIdleHandle);
      } catch {}
      this.shadowDiscoveryIdleHandle = null;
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
  return detector;
}

// Auto-run if injected into a browser environment
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  initVideoDetector(window);
}
