import { describe, expect, it, vi } from 'vitest';
import type { MediasiteReport } from '@viddock/shared';
import { extractBalancedJson, initMediasiteDetector, MediasiteDetector } from '../src/content/mediasite_detector.ts';

describe('apps/extension: mediasite_detector.ts', () => {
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

    it('extracts direct Presentation objects and d.Presentation wrappers', () => {
      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/direct123' },
      } as unknown as Window;

      const directScript = `var payload = { "Presentation" : { "Title": "Direct Lecture", "Streams": [] } };`;
      const directDoc = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === 'script' ? [{ textContent: directScript }] : []),
      } as unknown as Document;

      const directDetector = new MediasiteDetector(undefined, directDoc, mockWin);
      const directReport = directDetector.scan();
      expect(directReport).not.toBeNull();
      expect((directReport?.payload as { Presentation: { Title: string } }).Presentation.Title).toBe('Direct Lecture');

      const wrappedPayload = {
        d: {
          Presentation: {
            Title: 'Wrapped Lecture',
            Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/wrapped.m3u8' }] }],
          },
        },
      };
      const wrappedScript = `window.__MEDIASITE_RESPONSE__ = ${JSON.stringify(wrappedPayload)};`;
      const wrappedDoc = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === 'script' ? [{ textContent: wrappedScript }] : []),
      } as unknown as Document;

      const wrappedDetector = new MediasiteDetector(undefined, wrappedDoc, mockWin);
      const wrappedReport = wrappedDetector.scan();
      expect(wrappedReport).not.toBeNull();
      const root = wrappedReport?.payload as {
        d?: { Presentation?: { Title: string } };
        Presentation?: { Title: string };
      };
      const title = root.Presentation?.Title ?? root.d?.Presentation?.Title;
      expect(title).toBe('Wrapped Lecture');
    });

    it('handles escaped quotes, braces inside strings, and unclosed outer braces', () => {
      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/escaped123' },
      } as unknown as Window;

      const payload = {
        Presentation: {
          Title: 'Lecture "Math" } {101} \\\\ end',
          Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/math.m3u8' }] }],
        },
      };
      // Includes an unclosed outer `{`, a single-quoted string with a fake Presentation key,
      // and escaped quotes/braces inside the real payload string.
      const scriptContent = `
        function bootstrap() {
          const fake = '{"Presentation": {"Title": "Fake"}}';
          const note = "ignored \\"Presentation\\": {}";
          window.opts = ${JSON.stringify(payload)};
      `;
      const mockDoc = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === 'script' ? [{ textContent: scriptContent }] : []),
      } as unknown as Document;

      const detector = new MediasiteDetector(undefined, mockDoc, mockWin);
      const report = detector.scan();
      expect(report).not.toBeNull();
      expect((report?.payload as { Presentation: { Title: string } }).Presentation.Title).toBe(
        'Lecture "Math" } {101} \\\\ end',
      );
    });

    it('skips unchanged scripts on rescan, detects in-place hydration, and handles non-object mocks', () => {
      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/cache123' },
      } as unknown as Window;

      // Flagged-but-invalid JSON so scan() does not mark reported=true, allowing us to observe JSON.parse calls.
      const scriptEl = { textContent: 'var broken = { "Presentation": notValidJson };' };
      const mockDoc = {
        querySelector: () => null,
        querySelectorAll: (sel: string) =>
          sel === 'script' ? [null as unknown as { textContent: string }, scriptEl] : [],
      } as unknown as Document;

      const parseSpy = vi.spyOn(JSON, 'parse');
      try {
        const detector = new MediasiteDetector(undefined, mockDoc, mockWin);

        expect(detector.scan()).toBeNull();
        expect(parseSpy).toHaveBeenCalledTimes(1);

        // Unchanged script should be skipped via WeakMap cache without calling JSON.parse again.
        expect(detector.scan()).toBeNull();
        expect(parseSpy).toHaveBeenCalledTimes(1);

        // In-place textContent hydration invalidates the cached string for this element.
        scriptEl.textContent = `window.cfg = ${JSON.stringify({
          Presentation: { Title: 'Hydrated In Place', Streams: [] },
        })};`;
        const report = detector.scan();
        expect(report).not.toBeNull();
        expect((report?.payload as { Presentation: { Title: string } }).Presentation.Title).toBe('Hydrated In Place');
        expect(parseSpy).toHaveBeenCalledTimes(2);
      } finally {
        parseSpy.mockRestore();
      }
    });

    it('clears the script cache on reset() and SPA route changes', () => {
      const listeners = new Map<string, Set<() => void>>();
      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/route1' },
        addEventListener: (type: string, fn: () => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
      } as unknown as Window;

      const scriptEl = { textContent: 'var broken = { "Presentation": notValidJson };' };
      const mockDoc = {
        readyState: 'complete',
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === 'script' ? [scriptEl] : []),
      } as unknown as Document;

      const parseSpy = vi.spyOn(JSON, 'parse');
      try {
        const detector = new MediasiteDetector(undefined, mockDoc, mockWin);
        detector.start();
        expect(parseSpy).toHaveBeenCalledTimes(1);

        // Cached on rescan.
        detector.scan();
        expect(parseSpy).toHaveBeenCalledTimes(1);

        // reset() clears the cache and re-scans immediately via start().
        detector.reset();
        expect(parseSpy).toHaveBeenCalledTimes(2);

        // Cached again until route change.
        detector.scan();
        expect(parseSpy).toHaveBeenCalledTimes(2);

        // Route change clears the cache so the next scan parses the script again.
        mockWin.location.href = 'https://university.edu/Mediasite/Play/route2';
        for (const fn of listeners.get('hashchange') ?? []) fn();
        detector.scan();
        expect(parseSpy).toHaveBeenCalledTimes(3);
        detector.stop();
      } finally {
        parseSpy.mockRestore();
      }
    });

    it('ignores non-JSON PresentationId identifiers and scans large nested scripts in linear time', () => {
      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/perf123' },
      } as unknown as Window;

      const nestedBlock = 'function f(){ if(a){ const PresentationId = "abc"; const x = { PresentationId: 1 }; } }\n';
      const filler = nestedBlock.repeat(3200); // ~280 KB with thousands of braces & PresentationId tokens
      const deepOpen = '{'.repeat(250);
      const deepClose = '}'.repeat(250);
      const noiseOnlyScript = `window.MediasitePlayerConfiguration = {}; ${filler} ${deepOpen} const PresentationId = "z"; ${deepClose}`;

      const noiseDoc = {
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === 'script' ? [{ textContent: noiseOnlyScript }] : []),
      } as unknown as Document;

      const parseSpy = vi.spyOn(JSON, 'parse');
      try {
        const noiseDetector = new MediasiteDetector(undefined, noiseDoc, mockWin);
        const startNoiseMs = performance.now();
        expect(noiseDetector.scan()).toBeNull();
        expect(performance.now() - startNoiseMs).toBeLessThan(50);
        expect(parseSpy).not.toHaveBeenCalled();

        // Also exercise the full forward brace-stack pass across ~300 KB ending with a real payload.
        const payload = {
          Presentation: {
            Title: 'Large Bundle Lecture',
            Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/large.m3u8' }] }],
          },
        };
        const largeWithPayload = `${noiseOnlyScript}\nwindow.__OPTS__ = ${JSON.stringify(payload)};`;
        const payloadDoc = {
          querySelector: () => null,
          querySelectorAll: (sel: string) => (sel === 'script' ? [{ textContent: largeWithPayload }] : []),
        } as unknown as Document;

        const payloadDetector = new MediasiteDetector(undefined, payloadDoc, mockWin);
        const startPayloadMs = performance.now();
        const report = payloadDetector.scan();
        expect(performance.now() - startPayloadMs).toBeLessThan(50);
        expect(report).not.toBeNull();
        expect((report?.payload as { Presentation: { Title: string } }).Presentation.Title).toBe(
          'Large Bundle Lecture',
        );
        expect(parseSpy).toHaveBeenCalledTimes(1);
      } finally {
        parseSpy.mockRestore();
      }
    });
  });
});
