import type { MediasitePresentation, MediasiteReport } from '@viddock/shared';
import { isAudioUrlOrMime, isMediasiteUrl, mediasitePresentationId, parsePlayerOptions } from '@viddock/shared';

interface ScriptCandidate {
  payload: unknown;
  presentation: MediasitePresentation;
  videoUrls: string[];
  videoStreamCount: number;
  streamCount: number;
  uniqueUrlCount: number;
}

export function extractBalancedJson(text: string, startIndex: number): string | null {
  if (!text || startIndex < 0 || startIndex >= text.length || text[startIndex] !== '{') {
    return null;
  }
  let depth = 0;
  let inString = false;
  let stringChar = '';
  let escape = false;

  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === stringChar) {
        inString = false;
      }
    } else {
      if (ch === '"' || ch === "'") {
        inString = true;
        stringChar = ch;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          return text.slice(startIndex, i + 1);
        }
      }
    }
  }
  return null;
}

const RESCAN_INTERVAL_MS = 2000;
const MAX_RESCAN_ATTEMPTS = 20;
const SCAN_DEBOUNCE_MS = 200;

export class MediasiteDetector {
  private reported = false;
  private observationComplete = false;
  private lastReportSignature = '';
  private discoveredVideoUrls = new Set<string>();
  private lastProvisionalKey = '';
  private lastUrl = '';
  private active = false;
  private observer: MutationObserver | null = null;
  private intervalId: number | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private rescanAttempts = 0;
  private routeListenersAttached = false;
  private observing = false;

  private boundRouteListener = () => this.handleRouteChange();
  private boundLoadListener = () => this.scan();

  constructor(
    private readonly onReport?: (report: MediasiteReport) => void,
    private readonly doc: Document = typeof document !== 'undefined' ? document : ({} as Document),
    private readonly win: Window = typeof window !== 'undefined' ? window : ({} as Window),
  ) {
    this.lastUrl = this.win?.location?.href || '';
  }

  public isMediasitePage(): boolean {
    const href = this.win?.location?.href || '';
    if (isMediasiteUrl(href)) return true;
    if (this.doc?.querySelector?.('#MediasitePlayer, .mediasite-player, iframe[src*="mediasite"]')) {
      return true;
    }
    return false;
  }

  /**
   * Keeps the SPA route listeners attached for the whole page lifetime. A definitive report only
   * stops mutation/interval observation; the next `popstate`/`hashchange` (or popup Refresh via
   * `reset`) must be able to re-arm detection for a different presentation loaded without a
   * document reload.
   */
  private attachRouteListeners(): void {
    if (this.routeListenersAttached) return;
    if (typeof this.win?.addEventListener !== 'function') return;
    this.win.addEventListener('popstate', this.boundRouteListener);
    this.win.addEventListener('hashchange', this.boundRouteListener);
    this.win.addEventListener('load', this.boundLoadListener, { once: true });
    this.routeListenersAttached = true;
  }

  private detachRouteListeners(): void {
    if (!this.routeListenersAttached) return;
    if (typeof this.win?.removeEventListener === 'function') {
      this.win.removeEventListener('popstate', this.boundRouteListener);
      this.win.removeEventListener('hashchange', this.boundRouteListener);
      this.win.removeEventListener('load', this.boundLoadListener);
    }
    this.routeListenersAttached = false;
  }

  /** Re-create the MutationObserver and bounded rescan interval (idempotent). */
  private startObservation(): void {
    if (this.observationComplete || this.observing) return;
    this.attachRouteListeners();
    this.observing = true;

    const target = this.doc?.documentElement || this.doc?.body;
    if (typeof MutationObserver !== 'undefined' && target) {
      try {
        this.observer = new MutationObserver(() => this.scheduleScan());
        this.observer.observe(target, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['src', 'data-slide-time', 'data-time'],
        });
      } catch {}
    }

    // A bounded interval catches players that hydrate their config without a DOM mutation we see.
    if (typeof this.win?.setInterval === 'function') {
      this.intervalId = this.win.setInterval(() => {
        this.rescanAttempts++;
        this.scan();
        if (this.observationComplete || this.rescanAttempts >= MAX_RESCAN_ATTEMPTS) this.stopObservation();
      }, RESCAN_INTERVAL_MS);
    }
  }

  private stopObservation(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.intervalId !== null) {
      try {
        if (typeof this.win?.clearInterval === 'function') this.win.clearInterval(this.intervalId);
        else clearInterval(this.intervalId);
      } catch {}
      this.intervalId = null;
    }
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    this.observing = false;
  }

  /** Starts observing mutations/routes and bounded periodic rescans until real streams appear. */
  public start(): void {
    if (this.active) return;
    this.active = true;
    this.attachRouteListeners();

    if (this.doc?.readyState === 'loading') {
      this.doc.addEventListener?.('DOMContentLoaded', () => this.scheduleScan(), { once: true });
    } else {
      this.scan();
    }
    // The initial scan may have already discovered all streams (>= 2 video streams); route
    // listeners stay attached so a later SPA transition can still re-arm detection.
    if (this.observationComplete) return;
    // Do not pay for a mutation observer + 40 s of periodic rescans on every unrelated page: only
    // Mediasite-looking documents get continuous observation. Route listeners stay attached, so an
    // SPA navigation onto a Mediasite player re-arms observation through this method.
    if (!this.isMediasitePage()) return;
    this.startObservation();
  }

  public stop(): void {
    this.active = false;
    this.stopObservation();
    this.detachRouteListeners();
  }

  public scheduleScan(): void {
    if (this.observationComplete) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.scan();
    }, SCAN_DEBOUNCE_MS);
  }

  private extractPayloadsFromScript(text: string): unknown[] {
    if (
      !text.includes('GetPlayerOptions') &&
      !text.includes('MediasitePlayerConfiguration') &&
      !text.includes('"Presentation"')
    ) {
      return [];
    }

    const payloads: unknown[] = [];

    // Try balanced-brace extraction around "Presentation" matches
    const presRegex = /["']?Presentation["']?/g;
    let presMatch: RegExpExecArray | null;
    while ((presMatch = presRegex.exec(text)) !== null) {
      const presIdx = presMatch.index;
      for (let i = presIdx - 1; i >= 0; i--) {
        if (text[i] === '{') {
          const candidate = extractBalancedJson(text, i);
          if (candidate && i + candidate.length > presIdx) {
            try {
              const parsed = JSON.parse(candidate);
              if (
                parsed &&
                typeof parsed === 'object' &&
                ('Presentation' in (parsed as Record<string, unknown>) ||
                  Boolean((parsed as { d?: { Presentation?: unknown } })?.d?.Presentation))
              ) {
                payloads.push(parsed);
                break;
              }
            } catch {}
          }
        }
      }
    }

    if (payloads.length > 0) return payloads;

    // Try extracting JSON payload
    const jsonMatch = text.match(/\{["']?Presentation["']?\s*:\s*\{[\s\S]*?\}\s*\}\s*\}/);
    if (jsonMatch) {
      try {
        payloads.push(JSON.parse(jsonMatch[0]));
        return payloads;
      } catch {}
    }

    // Try extracting broader object containing Presentation
    const varMatch = text.match(/var\s+\w+\s*=\s*(\{[\s\S]*?"Presentation"[\s\S]*?\});/);
    if (varMatch && varMatch[1]) {
      try {
        payloads.push(JSON.parse(varMatch[1]));
      } catch {}
    }

    return payloads;
  }

  private evaluateCandidate(payload: unknown, pageUrl: string): ScriptCandidate | null {
    const presentation = parsePlayerOptions(payload, pageUrl);
    if (!presentation) return null;

    const playableStreams = presentation.streams.filter((s) => !s.slidesOnly && s.urls.length > 0);
    const videoStreams = playableStreams.filter(
      (s) => s.streamType !== 2 && !s.urls.every((u) => isAudioUrlOrMime(u.mimeType, u.url)),
    );
    const videoUrls = Array.from(new Set(videoStreams.flatMap((s) => s.urls.map((u) => u.derivedHls || u.url))));
    const allUrls = new Set(playableStreams.flatMap((s) => s.urls.map((u) => u.derivedHls || u.url)));

    return {
      payload,
      presentation,
      videoUrls,
      videoStreamCount: videoStreams.length,
      streamCount: playableStreams.length,
      uniqueUrlCount: allUrls.size,
    };
  }

  private isBetterCandidate(candidate: ScriptCandidate, current: ScriptCandidate | null): boolean {
    if (!current) return true;
    if (candidate.videoStreamCount !== current.videoStreamCount) {
      return candidate.videoStreamCount > current.videoStreamCount;
    }
    if (candidate.streamCount !== current.streamCount) {
      return candidate.streamCount > current.streamCount;
    }
    if (candidate.uniqueUrlCount !== current.uniqueUrlCount) {
      return candidate.uniqueUrlCount > current.uniqueUrlCount;
    }
    // Prefer the later script in DOM order on ties so updated scripts replace earlier ones.
    return true;
  }

  private buildStreamSignature(pres: MediasitePresentation, pageUrl: string): string {
    const presentationIdentity = pres.presentationId || mediasitePresentationId(pageUrl) || pres.title || '';
    const streamUrls = Array.from(
      new Set(
        pres.streams
          .filter((s) => !s.slidesOnly && s.urls.length > 0)
          .flatMap((s) => s.urls.map((u) => u.derivedHls || u.url)),
      ),
    ).sort();
    return JSON.stringify({
      id: presentationIdentity,
      urls: streamUrls,
    });
  }

  public scan(): MediasiteReport | null {
    if (this.observationComplete) return null;
    if (!this.isMediasitePage()) return null;

    const pageUrl = this.win?.location?.href || '';

    // 1. Inspect all matching script tags on the page and pick the richest Presentation payload.
    const scripts = this.doc?.querySelectorAll ? this.doc.querySelectorAll('script') : [];
    let bestCandidate: ScriptCandidate | null = null;
    for (const s of Array.from(scripts)) {
      const text = s.textContent || '';
      const payloads = this.extractPayloadsFromScript(text);
      for (const parsed of payloads) {
        const evaluated = this.evaluateCandidate(parsed, pageUrl);
        if (evaluated && this.isBetterCandidate(evaluated, bestCandidate)) {
          bestCandidate = evaluated;
        }
      }
    }

    if (bestCandidate) {
      for (const url of bestCandidate.videoUrls) {
        this.discoveredVideoUrls.add(url);
      }
      const complete = bestCandidate.videoStreamCount >= 2 || this.discoveredVideoUrls.size >= 2;
      const signature = this.buildStreamSignature(bestCandidate.presentation, pageUrl);

      if (signature === this.lastReportSignature) {
        if (complete) {
          this.observationComplete = true;
          this.stopObservation();
        }
        return null;
      }

      this.lastReportSignature = signature;
      return this.dispatchReport(bestCandidate.payload, false, complete);
    }

    // 2. Fallback: inspect DOM slide metadata. This is *provisional*: more streams may load later.
    if (this.reported) return null;
    const slides = this.doc?.querySelectorAll
      ? this.doc.querySelectorAll('.slide-image, .thumbnail-item img, [data-slide-time]')
      : [];
    if (slides.length > 0) {
      const slideItems: { index: number; timeMs: number; thumbnailUrl?: string }[] = [];
      Array.from(slides).forEach((sl, idx) => {
        const timeAttr = sl.getAttribute?.('data-slide-time') || sl.getAttribute?.('data-time') || '0';
        const timeMs = parseInt(timeAttr, 10) || idx * 30000;
        const img = sl as HTMLImageElement;
        slideItems.push({
          index: idx,
          timeMs,
          thumbnailUrl: img.src || undefined,
        });
      });

      const syntheticPayload = {
        Presentation: {
          Title: this.doc?.title || 'Mediasite Lecture',
          Streams: [],
          Slides: slideItems,
        },
      };

      const provisionalKey = JSON.stringify({
        title: this.doc?.title || '',
        slides: slideItems.map((slide) => `${slide.index}|${slide.timeMs}|${slide.thumbnailUrl ?? ''}`),
      });
      if (provisionalKey !== this.lastProvisionalKey) {
        this.lastProvisionalKey = provisionalKey;
        return this.dispatchReport(syntheticPayload, true);
      }
    }

    return null;
  }

  public isReported(): boolean {
    return this.reported;
  }

  /**
   * Popup Refresh path (`initMediasiteDetector` re-run). Re-arms detection instead of performing a
   * single one-shot scan: a player config that hydrates later must still be observed.
   */
  public reset(): void {
    this.reported = false;
    this.observationComplete = false;
    this.lastReportSignature = '';
    this.discoveredVideoUrls.clear();
    this.lastProvisionalKey = '';
    this.rescanAttempts = 0;
    this.stopObservation();
    this.active = false;
    this.start();
  }

  private dispatchReport(payload: unknown, provisional = false, complete = false): MediasiteReport {
    if (!provisional) {
      this.reported = true;
      if (complete) {
        this.observationComplete = true;
        // Stop mutation/interval observation only; route listeners stay attached for SPA transitions.
        this.stopObservation();
      }
    }
    const report: MediasiteReport = {
      type: 'mediasiteOptions',
      pageUrl: this.win?.location?.href || '',
      payload,
    };

    if (this.onReport) {
      this.onReport(report);
    } else if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      try {
        chrome.runtime.sendMessage(report);
      } catch {}
    }

    return report;
  }

  private handleRouteChange(): void {
    const href = this.win?.location?.href || '';
    if (href === this.lastUrl) return;
    this.lastUrl = href;
    this.reported = false;
    this.observationComplete = false;
    this.lastReportSignature = '';
    this.discoveredVideoUrls.clear();
    this.lastProvisionalKey = '';
    this.rescanAttempts = 0;
    if (this.active) {
      this.startObservation();
      this.scheduleScan();
    } else {
      this.start();
    }
  }
}

export function initMediasiteDetector(
  win: Window = typeof window !== 'undefined' ? window : ({} as Window),
  doc?: Document,
): MediasiteDetector | null {
  if (!win) return null;
  const guard = win as unknown as {
    __VIDDOCK_MEDIASITE_INIT__?: boolean;
    __VIDDOCK_MEDIASITE_INSTANCE__?: MediasiteDetector;
  };
  if (guard.__VIDDOCK_MEDIASITE_INIT__) {
    const existing = guard.__VIDDOCK_MEDIASITE_INSTANCE__;
    if (existing) {
      existing.reset();
      return existing;
    }
    return null;
  }
  guard.__VIDDOCK_MEDIASITE_INIT__ = true;

  const detector = new MediasiteDetector(undefined, doc ?? win.document, win);
  guard.__VIDDOCK_MEDIASITE_INSTANCE__ = detector;
  detector.start();
  return detector;
}

// Auto-run if injected into a browser environment
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  initMediasiteDetector(window);
}
