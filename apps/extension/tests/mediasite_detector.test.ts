import { describe, expect, it } from 'vitest';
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

    it('calls reset() when receiving a rescan runtime message', () => {
      let messageListener: ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => void) | null =
        null;
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          onMessage: {
            addListener: (fn: (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => void) => {
              messageListener = fn;
            },
          },
          sendMessage: () => {},
        },
      };

      const mockWin = {
        document: {
          readyState: 'complete',
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        location: { href: 'https://university.edu/Mediasite/Play/chem102' },
        addEventListener: () => {},
      } as unknown as Window;

      const detector = initMediasiteDetector(mockWin);
      expect(detector).not.toBeNull();
      expect(messageListener).not.toBeNull();

      let resetCount = 0;
      const origReset = detector!.reset.bind(detector!);
      detector!.reset = () => {
        resetCount++;
        origReset();
      };

      let reply: unknown = null;
      messageListener!({ type: 'rescan' }, {}, (res) => {
        reply = res;
      });

      expect(resetCount).toBe(1);
      expect(reply).toEqual({ ok: true });
      detector!.stop();
    });
  });
});
