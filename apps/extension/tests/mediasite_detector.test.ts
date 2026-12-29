import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediasiteReport } from '@viddock/shared';
import { extractBalancedJson, initMediasiteDetector, MediasiteDetector } from '../src/content/mediasite_detector.ts';

describe('apps/extension: mediasite_detector.ts', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as Record<string, unknown>).chrome;
  });
  describe('extractBalancedJson', () => {
    it('extracts balanced JSON objects with nested braces and escaped quotes', () => {
      const text =
        'prefix var opts = { "Presentation": { "Title": "Lecture \\"Math\\" {101}" }, "Streams": [] }; suffix';
      const startIdx = text.indexOf('{');
      const extracted = extractBalancedJson(text, startIdx);

      expect(extracted).not.toBeNull();
      const parsed = JSON.parse(extracted!);
      expect(parsed.Presentation.Title).toBe('Lecture "Math" {101}');
      expect(Array.isArray(parsed.Streams)).toBe(true);
    });

    it('returns null on invalid index or unbalanced braces', () => {
      expect(extractBalancedJson('', 0)).toBeNull();
      expect(extractBalancedJson('no brace', 0)).toBeNull();
      expect(extractBalancedJson('{ unclosed brace', 0)).toBeNull();
      expect(extractBalancedJson('{ "foo": "bar" }', 5)).toBeNull();
    });
  });

  describe('MediasiteDetector class', () => {
    it('detects Mediasite URLs and DOM player containers', () => {
      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/abcdef123456' },
      } as unknown as Window;

      const detector1 = new MediasiteDetector(undefined, {} as Document, mockWin);
      expect(detector1.isMediasitePage()).toBe(true);

      const mockDocWithPlayer = {
        querySelector: (sel: string) => (sel.includes('#MediasitePlayer') ? {} : null),
      } as unknown as Document;

      const nonMediasiteWin = {
        location: { href: 'https://generic-video-site.com/watch' },
      } as unknown as Window;

      const detector2 = new MediasiteDetector(undefined, mockDocWithPlayer, nonMediasiteWin);
      expect(detector2.isMediasitePage()).toBe(true);
    });

    it('extracts PlayerOptions Presentation payload from inline script tags', () => {
      const payload = {
        Presentation: {
          Title: 'Physics 101 Lecture',
          Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/video.m3u8' }] }],
        },
      };

      const scriptContent = `
        window.MediasitePlayerConfiguration = {
          GetPlayerOptions: ${JSON.stringify(payload)}
        };
      `;

      const mockDoc = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
          if (sel === 'script') {
            return [{ textContent: scriptContent }];
          }
          return [];
        },
      } as unknown as Document;

      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/abcdef123456' },
      } as unknown as Window;

      const reports: MediasiteReport[] = [];
      const detector = new MediasiteDetector((r) => reports.push(r), mockDoc, mockWin);

      const report = detector.scan();
      expect(report).toBeDefined();
      expect(reports.length).toBe(1);
      const reportPayload = report?.payload as {
        Presentation?: { Title?: string };
        GetPlayerOptions?: { Presentation?: { Title?: string } };
      };
      const title = reportPayload.Presentation?.Title ?? reportPayload.GetPlayerOptions?.Presentation?.Title;
      expect(title).toBe('Physics 101 Lecture');

      // Second scan does not duplicate
      expect(detector.scan()).toBeNull();
    });

    it('harvests slide metadata from DOM elements when script payload is absent', () => {
      const slideElements = [
        {
          getAttribute: (name: string) => (name === 'data-slide-time' ? '0' : null),
          src: 'https://cdn.mediasite.com/slides/0.jpg',
        },
        {
          getAttribute: (name: string) => (name === 'data-slide-time' ? '30000' : null),
          src: 'https://cdn.mediasite.com/slides/1.jpg',
        },
      ];

      const mockDoc = {
        title: 'Chemistry Slides',
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
          if (sel === 'script') return [];
          if (sel.includes('.slide-image')) return slideElements;
          return [];
        },
      } as unknown as Document;

      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/chem101' },
      } as unknown as Window;

      const reports: MediasiteReport[] = [];
      const detector = new MediasiteDetector((r) => reports.push(r), mockDoc, mockWin);

      const report = detector.scan();
      expect(report).toBeDefined();
      const pres = (
        report?.payload as {
          Presentation: { Title: string; Slides: { thumbnailUrl: string; timeMs: number }[] };
        }
      ).Presentation;
      expect(pres.Title).toBe('Chemistry Slides');
      expect(pres.Slides.length).toBe(2);
      expect(pres.Slides[0]!.thumbnailUrl).toBe('https://cdn.mediasite.com/slides/0.jpg');
      expect(pres.Slides[1]!.timeMs).toBe(30000);
    });

    it('keeps a slides-only scan provisional and recovers when real streams arrive', () => {
      const slideElements = [
        {
          getAttribute: (name: string) => (name === 'data-slide-time' ? '0' : null),
          src: 'https://cdn.mediasite.com/slides/0.jpg',
        },
      ];
      let scriptText = '';
      const mockDoc = {
        title: 'Recovering Lecture',
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
          if (sel === 'script') return scriptText ? [{ textContent: scriptText }] : [];
          if (sel.includes('.slide-image')) return slideElements;
          return [];
        },
      } as unknown as Document;

      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/recover123' },
      } as unknown as Window;

      const reports: MediasiteReport[] = [];
      const detector = new MediasiteDetector((r) => reports.push(r), mockDoc, mockWin);

      const provisional = detector.scan();
      expect(provisional).not.toBeNull();
      expect(detector.isReported()).toBe(false);
      expect(reports).toHaveLength(1);

      // The player hydrates its full configuration after the slides were rendered.
      scriptText = `
        window.MediasitePlayerConfiguration = {
          GetPlayerOptions: ${JSON.stringify({
            Presentation: {
              Title: 'Recovering Lecture',
              Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/video.m3u8' }] }],
            },
          })}
        };
      `;

      const recovered = detector.scan();
      expect(recovered).not.toBeNull();
      expect(detector.isReported()).toBe(true);
      const pres = (recovered?.payload as { Presentation: { Title: string; Streams: unknown[] } }).Presentation;
      expect(pres.Title).toBe('Recovering Lecture');
      expect(pres.Streams).toHaveLength(1);
      expect(detector.scan()).toBeNull();
    });

    it('enforces window singleton guard to avoid duplicate initialization and resets on re-init', () => {
      const mockWin = {
        document: {
          readyState: 'complete',
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        location: { href: 'https://university.edu/Mediasite/Play/chem101' },
        addEventListener: () => {},
      } as unknown as Window & {
        __VIDDOCK_MEDIASITE_INIT__?: boolean;
        __VIDDOCK_MEDIASITE_INSTANCE__?: MediasiteDetector;
      };

      const first = initMediasiteDetector(mockWin);
      expect(first).not.toBeNull();
      expect(mockWin.__VIDDOCK_MEDIASITE_INIT__).toBe(true);
      expect(mockWin.__VIDDOCK_MEDIASITE_INSTANCE__).toBe(first);

      const second = initMediasiteDetector(mockWin);
      expect(second).toBe(first);
    });

    it('resets and reports Lecture 2 on SPA history.pushState after Lecture 1 was reported', () => {
      vi.useFakeTimers();

      const navListeners = new Map<string, Set<() => void>>();
      const runtimeListeners = new Set<(msg: unknown) => void>();
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          onMessage: {
            addListener: (fn: (msg: unknown) => void) => runtimeListeners.add(fn),
            removeListener: (fn: (msg: unknown) => void) => runtimeListeners.delete(fn),
          },
        },
      };

      const locationState = { href: 'https://university.edu/Mediasite/Play/11111111111111111111111111111111' };
      let currentScript = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
        Presentation: {
          Id: '11111111111111111111111111111111',
          Title: 'Lecture 1',
          Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/lec1.m3u8' }] }],
        },
      })} };`;

      const mockDoc = {
        readyState: 'complete',
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === 'script' && currentScript ? [{ textContent: currentScript }] : []),
      } as unknown as Document;

      const mockWin = {
        location: locationState,
        addEventListener: () => {},
        removeEventListener: () => {},
        setInterval: (fn: () => void, ms: number) => globalThis.setInterval(fn, ms),
        clearInterval: (id: number) => globalThis.clearInterval(id),
        navigation: {
          addEventListener: (event: string, fn: () => void) => {
            if (!navListeners.has(event)) navListeners.set(event, new Set());
            navListeners.get(event)!.add(fn);
          },
          removeEventListener: (event: string, fn: () => void) => {
            navListeners.get(event)?.delete(fn);
          },
        },
      } as unknown as Window;

      const reports: MediasiteReport[] = [];
      const detector = new MediasiteDetector((r) => reports.push(r), mockDoc, mockWin);
      detector.start();

      expect(detector.isReported()).toBe(true);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.pageUrl).toContain('11111111111111111111111111111111');

      // Simulate history.pushState to Lecture 2 -> navigation currententrychange fires
      locationState.href = 'https://university.edu/Mediasite/Play/22222222222222222222222222222222';
      currentScript = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
        Presentation: {
          Id: '22222222222222222222222222222222',
          Title: 'Lecture 2',
          Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/lec2.m3u8' }] }],
        },
      })} };`;

      for (const listener of navListeners.get('currententrychange') ?? []) {
        listener();
      }
      vi.advanceTimersByTime(250);

      expect(detector.isReported()).toBe(true);
      expect(reports).toHaveLength(2);
      expect(reports[1]?.pageUrl).toContain('22222222222222222222222222222222');

      // Also verify background-pushed mediasiteRouteChanged message re-arms for Lecture 3
      locationState.href = 'https://university.edu/Mediasite/Play/33333333333333333333333333333333';
      currentScript = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
        Presentation: {
          Id: '33333333333333333333333333333333',
          Title: 'Lecture 3',
          Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/lec3.m3u8' }] }],
        },
      })} };`;

      for (const listener of runtimeListeners) {
        listener({ type: 'mediasiteRouteChanged', url: locationState.href });
      }
      vi.advanceTimersByTime(250);

      expect(reports).toHaveLength(3);
      expect(reports[2]?.pageUrl).toContain('33333333333333333333333333333333');

      detector.stop();
      expect(runtimeListeners.size).toBe(0);
      expect(navListeners.get('currententrychange')?.size ?? 0).toBe(0);
    });

    it('re-arms after 20 rescan ticks (40s) on a Mediasite catalog when navigating to a lecture via pushState', () => {
      vi.useFakeTimers();

      const runtimeListeners = new Set<(msg: unknown) => void>();
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          onMessage: {
            addListener: (fn: (msg: unknown) => void) => runtimeListeners.add(fn),
            removeListener: (fn: (msg: unknown) => void) => runtimeListeners.delete(fn),
          },
        },
      };

      const locationState = { href: 'https://university.edu/Mediasite/Catalog/Full/catalog123' };
      let currentScript = '';

      const mockDoc = {
        readyState: 'complete',
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === 'script' && currentScript ? [{ textContent: currentScript }] : []),
      } as unknown as Document;

      const setIntervalSpy = vi.fn((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
      const clearIntervalSpy = vi.fn((id: number) => globalThis.clearInterval(id));

      const mockWin = {
        location: locationState,
        addEventListener: () => {},
        removeEventListener: () => {},
        setInterval: setIntervalSpy,
        clearInterval: clearIntervalSpy,
      } as unknown as Window;

      const reports: MediasiteReport[] = [];
      const detector = new MediasiteDetector((r) => reports.push(r), mockDoc, mockWin);
      detector.start();

      // Advance past 20 rescan ticks (40 seconds): detector stops polling on the catalog page.
      vi.advanceTimersByTime(42_000);
      expect(reports).toHaveLength(0);
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

      // Student clicks a lecture via history.pushState; background pushes mediasiteRouteChanged.
      locationState.href = 'https://university.edu/Mediasite/Play/44444444444444444444444444444444';
      for (const listener of runtimeListeners) {
        listener({ type: 'mediasiteRouteChanged', url: locationState.href });
      }
      // Observation restarted for the new lecture route.
      expect(setIntervalSpy).toHaveBeenCalledTimes(2);

      // Player hydrates its script config 1.5 seconds after route change.
      vi.advanceTimersByTime(1500);
      currentScript = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
        Presentation: {
          Id: '44444444444444444444444444444444',
          Title: 'Catalog Lecture',
          Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/cat-lec.m3u8' }] }],
        },
      })} };`;
      vi.advanceTimersByTime(1000);

      expect(detector.isReported()).toBe(true);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.pageUrl).toContain('44444444444444444444444444444444');

      detector.stop();
    });

    it('stays idle on non-Mediasite pages when SPA route changes occur', () => {
      const navListeners = new Map<string, Set<() => void>>();
      const setIntervalSpy = vi.fn();
      const locationState = { href: 'https://example.com/page-1' };

      const mockDoc = {
        readyState: 'complete',
        querySelector: () => null,
        querySelectorAll: () => [],
      } as unknown as Document;

      const mockWin = {
        location: locationState,
        addEventListener: () => {},
        removeEventListener: () => {},
        setInterval: setIntervalSpy,
        navigation: {
          addEventListener: (event: string, fn: () => void) => {
            if (!navListeners.has(event)) navListeners.set(event, new Set());
            navListeners.get(event)!.add(fn);
          },
          removeEventListener: (event: string, fn: () => void) => {
            navListeners.get(event)?.delete(fn);
          },
        },
      } as unknown as Window;

      const detector = new MediasiteDetector(undefined, mockDoc, mockWin);
      detector.start();
      expect(setIntervalSpy).not.toHaveBeenCalled();

      locationState.href = 'https://example.com/page-2';
      for (const listener of navListeners.get('currententrychange') ?? []) {
        listener();
      }
      expect(setIntervalSpy).not.toHaveBeenCalled();
      detector.stop();
    });
  });
});
