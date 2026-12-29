import type { MediasiteReport } from '@viddock/shared';
import { isMediasiteUrl } from '@viddock/shared';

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
  private boundRuntimeMessageListener = (message: unknown) => {
    if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'mediasiteRouteChanged') {
      this.handleRouteChange();
    }
  };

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
    let attachedAny = false;
    if (typeof this.win?.addEventListener === 'function') {
      this.win.addEventListener('popstate', this.boundRouteListener);
      this.win.addEventListener('hashchange', this.boundRouteListener);
      this.win.addEventListener('load', this.boundLoadListener, { once: true });
      attachedAny = true;
    }
    const nav = (this.win as unknown as { navigation?: EventTarget })?.navigation;
    if (typeof nav?.addEventListener === 'function') {
      nav.addEventListener('currententrychange', this.boundRouteListener);
      attachedAny = true;
    }
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.onMessage?.addListener === 'function') {
      chrome.runtime.onMessage.addListener(this.boundRuntimeMessageListener);
      attachedAny = true;
    }
    if (attachedAny) this.routeListenersAttached = true;
  }

  private detachRouteListeners(): void {
    if (!this.routeListenersAttached) return;
    if (typeof this.win?.removeEventListener === 'function') {
      this.win.removeEventListener('popstate', this.boundRouteListener);
      this.win.removeEventListener('hashchange', this.boundRouteListener);
      this.win.removeEventListener('load', this.boundLoadListener);
    }
    const nav = (this.win as unknown as { navigation?: EventTarget })?.navigation;
    if (typeof nav?.removeEventListener === 'function') {
      nav.removeEventListener('currententrychange', this.boundRouteListener);
    }
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.onMessage?.removeListener === 'function') {
      chrome.runtime.onMessage.removeListener(this.boundRuntimeMessageListener);
    }
    this.routeListenersAttached = false;
  }

  /** Re-create the MutationObserver and bounded rescan interval (idempotent). */
  private startObservation(): void {
    if (this.reported || this.observing) return;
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
        if (this.reported || this.rescanAttempts >= MAX_RESCAN_ATTEMPTS) this.stopObservation();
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
    // The initial scan may have produced a definitive report; route listeners stay attached so a
    // later SPA transition can still re-arm detection.
    if (this.reported) return;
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
    if (this.reported) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.scan();
    }, SCAN_DEBOUNCE_MS);
  }

  public scan(): MediasiteReport | null {
    if (this.reported) return null;
    if (!this.isMediasitePage()) return null;

    // 1. Look for embedded Mediasite Player Options in script tags
    const scripts = this.doc?.querySelectorAll ? this.doc.querySelectorAll('script') : [];
    for (const s of Array.from(scripts)) {
      const text = s.textContent || '';
      if (
        text.includes('GetPlayerOptions') ||
        text.includes('MediasitePlayerConfiguration') ||
        text.includes('"Presentation"')
      ) {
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
                    return this.dispatchReport(parsed);
                  }
                } catch {}
              }
            }
          }
        }

        // Try extracting JSON payload
        const jsonMatch = text.match(/\{["']?Presentation["']?\s*:\s*\{[\s\S]*?\}\s*\}\s*\}/);
        if (jsonMatch) {
          try {
            const parsed = JSON.parse(jsonMatch[0]);
            return this.dispatchReport(parsed);
          } catch {}
        }

        // Try extracting broader object containing Presentation
        const varMatch = text.match(/var\s+\w+\s*=\s*(\{[\s\S]*?"Presentation"[\s\S]*?\});/);
        if (varMatch && varMatch[1]) {
          try {
            const parsed = JSON.parse(varMatch[1]);
            return this.dispatchReport(parsed);
          } catch {}
        }
      }
    }

    // 2. Fallback: inspect DOM slide metadata. This is *provisional*: more streams may load later.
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
    this.lastProvisionalKey = '';
    this.rescanAttempts = 0;
    this.stopObservation();
    this.active = false;
    this.start();
  }

  private dispatchReport(payload: unknown, provisional = false): MediasiteReport {
    if (!provisional) {
      this.reported = true;
      // Stop mutation/interval observation only; route listeners stay attached for SPA transitions.
      this.stopObservation();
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
    this.lastProvisionalKey = '';
    this.rescanAttempts = 0;
    if (!this.isMediasitePage()) {
      this.stopObservation();
      return;
    }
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
