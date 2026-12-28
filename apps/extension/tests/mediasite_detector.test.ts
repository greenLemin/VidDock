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

    it('MS-07: reports an initial 1-stream script and emits a second report when a 2-stream script hydrates later', () => {
      vi.useFakeTimers();
      let observerDisconnected = false;
      const originalMutationObserver = globalThis.MutationObserver;
      const observerCallbacks: (() => void)[] = [];
      class FakeMutationObserver {
        constructor(cb: () => void) {
          observerCallbacks.push(cb);
        }
        observe(): void {}
        disconnect(): void {
          observerDisconnected = true;
        }
      }
      (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = FakeMutationObserver;

      try {
        const script1 = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
          Presentation: {
            Id: 'pres30',
            Title: 'Algorithms Lecture',
            Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/cam.m3u8' }] }],
          },
        })} };`;

        const script2 = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
          Presentation: {
            Id: 'pres30',
            Title: 'Algorithms Lecture',
            Streams: [
              { StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/cam.m3u8' }] },
              { StreamType: 1, VideoUrls: [{ Location: 'https://cdn.mediasite.com/slides.m3u8' }] },
            ],
          },
        })} };`;

        const scripts: { textContent: string }[] = [{ textContent: script1 }];
        const intervals = new Set<number>();
        const mockWin = {
          location: { href: 'https://university.edu/Mediasite/Play/pres30' },
          addEventListener: () => {},
          removeEventListener: () => {},
          setInterval: (fn: () => void, ms: number) => {
            const id = globalThis.setInterval(fn, ms) as unknown as number;
            intervals.add(id);
            return id;
          },
          clearInterval: (id: number) => {
            intervals.delete(id);
            globalThis.clearInterval(id as unknown as ReturnType<typeof setInterval>);
          },
        } as unknown as Window;

        const mockDoc = {
          readyState: 'complete',
          documentElement: {},
          querySelector: () => null,
          querySelectorAll: (sel: string) => (sel === 'script' ? scripts : []),
        } as unknown as Document;

        const reports: MediasiteReport[] = [];
        const detector = new MediasiteDetector((r) => reports.push(r), mockDoc, mockWin);

        detector.start();
        expect(reports).toHaveLength(1);
        expect(detector.isReported()).toBe(true);
        // Continues observing after 1-stream script
        expect(intervals.size).toBe(1);
        expect(observerDisconnected).toBe(false);

        // Repeated scan with unchanged 1-stream script emits no duplicate
        expect(detector.scan()).toBeNull();
        expect(reports).toHaveLength(1);

        // Later, a 2-stream script is appended to the DOM
        scripts.push({ textContent: script2 });
        observerCallbacks.forEach((cb) => cb());
        vi.advanceTimersByTime(250);

        expect(reports).toHaveLength(2);
        const secondPres = (reports[1]!.payload as { Presentation: { Streams: unknown[] } }).Presentation;
        expect(secondPres.Streams).toHaveLength(2);
        // Disconnects observer and clears interval once >= 2 video streams are found
        expect(observerDisconnected).toBe(true);
        expect(intervals.size).toBe(0);

        // Further scans emit nothing
        expect(detector.scan()).toBeNull();
        expect(reports).toHaveLength(2);
      } finally {
        (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = originalMutationObserver;
        vi.useRealTimers();
      }
    });

    it('inspects all script tags on the page and selects the richest payload even when a 1-stream script comes first', () => {
      const script1 = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
        Presentation: {
          Id: 'pres40',
          Title: 'Biology 101',
          Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/cam.m3u8' }] }],
        },
      })} };`;

      const script2 = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
        Presentation: {
          Id: 'pres40',
          Title: 'Biology 101',
          Streams: [
            { StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/cam.m3u8' }] },
            { StreamType: 1, VideoUrls: [{ Location: 'https://cdn.mediasite.com/slides.m3u8' }] },
          ],
        },
      })} };`;

      const mockDoc = {
        querySelector: () => null,
        querySelectorAll: (sel: string) =>
          sel === 'script' ? [{ textContent: script1 }, { textContent: script2 }] : [],
      } as unknown as Document;
      const mockWin = {
        location: { href: 'https://university.edu/Mediasite/Play/pres40' },
      } as unknown as Window;

      const reports: MediasiteReport[] = [];
      const detector = new MediasiteDetector((r) => reports.push(r), mockDoc, mockWin);

      const report = detector.scan();
      expect(report).not.toBeNull();
      expect(reports).toHaveLength(1);
      const pres = (report!.payload as { Presentation: { Streams: unknown[] } }).Presentation;
      expect(pres.Streams).toHaveLength(2);
      // Repeated scan does not duplicate
      expect(detector.scan()).toBeNull();
      expect(reports).toHaveLength(1);
    });

    it('disconnects MutationObserver and rescan interval after MAX_RESCAN_ATTEMPTS for single-stream lectures', () => {
      vi.useFakeTimers();
      let observerDisconnected = false;
      const originalMutationObserver = globalThis.MutationObserver;
      class FakeMutationObserver {
        observe(): void {}
        disconnect(): void {
          observerDisconnected = true;
        }
      }
      (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = FakeMutationObserver;

      try {
        const singleStreamScript = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
          Presentation: {
            Id: 'pres50',
            Title: 'Camera Only Lecture',
            Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/only-cam.m3u8' }] }],
          },
        })} };`;

        const intervals = new Set<number>();
        const mockWin = {
          location: { href: 'https://university.edu/Mediasite/Play/pres50' },
          addEventListener: () => {},
          removeEventListener: () => {},
          setInterval: (fn: () => void, ms: number) => {
            const id = globalThis.setInterval(fn, ms) as unknown as number;
            intervals.add(id);
            return id;
          },
          clearInterval: (id: number) => {
            intervals.delete(id);
            globalThis.clearInterval(id as unknown as ReturnType<typeof setInterval>);
          },
        } as unknown as Window;

        const mockDoc = {
          readyState: 'complete',
          documentElement: {},
          querySelector: () => null,
          querySelectorAll: (sel: string) => (sel === 'script' ? [{ textContent: singleStreamScript }] : []),
        } as unknown as Document;

        const reports: MediasiteReport[] = [];
        const detector = new MediasiteDetector((r) => reports.push(r), mockDoc, mockWin);

        detector.start();
        expect(reports).toHaveLength(1);
        expect(intervals.size).toBe(1);
        expect(observerDisconnected).toBe(false);

        // Advance past MAX_RESCAN_ATTEMPTS (20 * 2000ms = 40000ms)
        vi.advanceTimersByTime(20 * 2000);

        expect(reports).toHaveLength(1);
        expect(intervals.size).toBe(0);
        expect(observerDisconnected).toBe(true);
      } finally {
        (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = originalMutationObserver;
        vi.useRealTimers();
      }
    });
  });
});
