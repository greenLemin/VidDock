/**
 * Third-pass detection hardening regression tests (IMPL-CORE-B, extension).
 *
 * Maps to RECON-B-2 (Mediasite re-arm), RECON-B-3 (tab-aware ids), RECON-B-4 (hash route prune),
 * RECON-B-5 (dedupeKey semantic values), RECON-B-6 (chunked minDirectBytes), RECON-B-7 (numbered
 * filenames), SEC-D1 (page-controlled poster gate).
 *
 * Run: npx vitest run apps/extension/tests/detection_third_pass.test.ts
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dedupeKey, sanitizeThumbnailUrl } from '@viddock/shared';
import type { MediasiteReport } from '@viddock/shared';
import { MediasiteDetector } from '../src/content/mediasite_detector.ts';
import { VideoDetector } from '../src/content/video_detector.ts';
import { setupChromeMock } from './mocks/chrome.ts';

// Fake timers must exist before the background modules are imported (native_client schedules timers
// at module load); the Mediasite detector also uses timers.
vi.useFakeTimers();

let chromeMock: ReturnType<typeof setupChromeMock>;
let mediaStore: typeof import('../src/background/media_store.ts').mediaStore;
let taskCoordinator: typeof import('../src/background/task_coordinator.ts').taskCoordinator;
let snifferModule: typeof import('../src/background/sniffer.ts');

beforeAll(async () => {
  chromeMock = setupChromeMock();
  ({ mediaStore } = await import('../src/background/media_store.ts'));
  ({ taskCoordinator } = await import('../src/background/task_coordinator.ts'));
  snifferModule = await import('../src/background/sniffer.ts');
});

beforeEach(async () => {
  await mediaStore.clearTabMedia(5);
  await mediaStore.clearTabMedia(21);
  await mediaStore.clearTabMedia(22);
});

/* ------------------------------------------------------------------------------------------------
 * RECON-B-2 — MediasiteDetector must re-arm after a definitive report.
 * ---------------------------------------------------------------------------------------------- */

const SCRIPT_A_DUAL = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
  Presentation: {
    Title: 'First presentation',
    Streams: [
      { StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/a-cam.m3u8' }] },
      { StreamType: 1, VideoUrls: [{ Location: 'https://cdn.mediasite.com/a-slides.m3u8' }] },
    ],
  },
})} };`;
const SCRIPT_A = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
  Presentation: {
    Title: 'First presentation',
    Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/a.m3u8' }] }],
  },
})} };`;
const SCRIPT_B = `window.MediasitePlayerConfiguration = { GetPlayerOptions: ${JSON.stringify({
  Presentation: {
    Title: 'Second presentation',
    Streams: [{ StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.com/b.m3u8' }] }],
  },
})} };`;

function makeMediasiteEnvironment(initialHref = 'https://university.edu/Mediasite/Play/aaaaaaaa') {
  let scripts: { textContent: string }[] = [];
  const listeners = new Map<string, Set<() => void>>();
  const intervals = new Set<number>();
  const win = {
    location: { href: initialHref },
    setInterval: (fn: () => void, ms: number) => {
      const id = globalThis.setInterval(fn, ms) as unknown as number;
      intervals.add(id);
      return id;
    },
    clearInterval: (id: number) => {
      intervals.delete(id);
      globalThis.clearInterval(id as unknown as ReturnType<typeof setInterval>);
    },
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
  };
  const doc = {
    title: 'Lecture',
    readyState: 'complete',
    documentElement: {},
    querySelector: () => null,
    querySelectorAll: (sel: string) => (sel === 'script' ? scripts : []),
  };
  return {
    win,
    doc,
    setScripts(next: { textContent: string }[]) {
      scripts = next;
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
    intervalCount() {
      return intervals.size;
    },
    dispatch(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
  };
}

function makeMediasiteDetector(env: ReturnType<typeof makeMediasiteEnvironment>) {
  const reports: MediasiteReport[] = [];
  const detector = new MediasiteDetector(
    (report) => reports.push(report),
    env.doc as unknown as Document,
    env.win as unknown as Window,
  );
  return { detector, reports };
}

describe('RECON-B-2: MediasiteDetector re-arm', () => {
  it('does not observe unrelated pages but re-arms when an SPA route enters a Mediasite player', () => {
    const env = makeMediasiteEnvironment('https://unrelated.example.com/page');
    env.setScripts([]);
    const { detector, reports } = makeMediasiteDetector(env);

    detector.start();

    // No interference cost on ordinary pages: no rescan interval, but route listeners stay attached
    // so a later SPA navigation can still arm detection.
    expect(env.intervalCount()).toBe(0);
    expect(env.listenerCount('popstate')).toBe(1);

    env.win.location.href = 'https://university.edu/Mediasite/Play/aaaaaaaa';
    env.dispatch('popstate');

    expect(env.intervalCount()).toBeGreaterThan(0);
    expect(reports).toHaveLength(0);
  });

  it('keeps route listeners after a definitive report and reset() re-arms the rescan interval', () => {
    const env = makeMediasiteEnvironment();
    env.setScripts([{ textContent: SCRIPT_A_DUAL }]);
    const { detector, reports } = makeMediasiteDetector(env);

    detector.start();
    expect(reports).toHaveLength(1);
    expect(detector.isReported()).toBe(true);
    // Mutation/interval observation stops once >= 2 video streams are found, while SPA route
    // listeners stay attached for re-arming.
    expect(env.intervalCount()).toBe(0);
    expect(env.listenerCount('hashchange')).toBe(1);

    // Popup Refresh -> initMediasiteDetector -> reset(); player JSON arrives afterwards.
    env.setScripts([]);
    detector.reset();
    expect(detector.isReported()).toBe(false);
    expect(env.intervalCount()).toBe(1);

    env.setScripts([{ textContent: SCRIPT_B }]);
    vi.advanceTimersByTime(2000);
    expect(reports).toHaveLength(2);
    expect((reports[1]!.payload as { Presentation: { Title: string } }).Presentation.Title).toBe('Second presentation');
  });

  it('an SPA route change after a definitive report re-arms observation and reports the new JSON', () => {
    const env = makeMediasiteEnvironment();
    env.setScripts([{ textContent: SCRIPT_A }]);
    const { detector, reports } = makeMediasiteDetector(env);

    detector.start();
    expect(reports).toHaveLength(1);

    env.setScripts([]);
    env.win.location.href = 'https://university.edu/Mediasite/Play/bbbbbbbb';
    env.setScripts([{ textContent: SCRIPT_B }]);
    env.dispatch('hashchange');
    vi.advanceTimersByTime(400);

    expect(reports).toHaveLength(2);
    expect((reports[1]!.payload as { Presentation: { Title: string } }).Presentation.Title).toBe('Second presentation');
  });
});

/* ------------------------------------------------------------------------------------------------
 * RECON-B-3 — tab-aware item identity.
 * ---------------------------------------------------------------------------------------------- */

function directItem(tabId: number, token: string, title: string) {
  const url = `https://cdn.example.com/video.mp4?token=${token}&expires=1999999999`;
  return {
    id: '',
    tabId,
    kind: 'direct' as const,
    url,
    title,
    pageUrl: `https://portal.example.com/watch?lecture=${tabId}`,
    durationSec: 90,
    qualities: [{ id: 'orig', label: 'Original', ref: url }],
    audioTracks: [],
    subtitles: [],
    source: 'network' as const,
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now(),
  };
}

describe('RECON-B-3: tab-aware item ids', () => {
  it('gives the same URL in two tabs distinct ids and resolves the requesting tab item', async () => {
    await mediaStore.addMediaItem(directItem(21, 'OLD_GENERATION', 'Lecture - old tab'));
    await mediaStore.addMediaItem(directItem(22, 'NEW_GENERATION', 'Lecture - new tab'));

    const tab21 = (await mediaStore.getTabMedia(21))[0]!;
    const tab22 = (await mediaStore.getTabMedia(22))[0]!;
    expect(tab21.id).not.toBe(tab22.id);

    const resolved = await mediaStore.getItemById(tab22.id);
    expect(resolved?.tabId).toBe(22);
    expect(resolved?.url).toContain('NEW_GENERATION');
    expect(resolved?.pageUrl).toBe('https://portal.example.com/watch?lecture=22');
  });

  it('migrates persisted tab-agnostic ids to the tab-scoped id', async () => {
    const url = 'https://cdn.example.com/legacy.mp4?token=abc';
    await chromeMock.sessionStorage.set({
      media_tab_22: [
        {
          ...directItem(22, 'abc', 'Legacy'),
          id: `media_${(await import('../src/background/media_store.ts')).deterministicHash(dedupeKey(url))}`,
        },
      ],
    });
    const migrated = await mediaStore.getTabMedia(22);
    expect(migrated).toHaveLength(1);
    expect(migrated[0]!.id).not.toContain(dedupeKey(url));
    // Lookup by the migrated id still resolves the right tab.
    expect((await mediaStore.getItemById(migrated[0]!.id))?.tabId).toBe(22);
  });
});

/* ------------------------------------------------------------------------------------------------
 * RECON-B-4 / RECON-B-5 — route fragments and dedupe semantics.
 * ---------------------------------------------------------------------------------------------- */

describe('RECON-B-4: hash-only navigation must not prune', () => {
  it('keeps media when only the fragment changes and prunes on a real route change', async () => {
    await mediaStore.addMediaItem({
      ...directItem(5, 'tok', 'Lecture'),
      pageUrl: 'https://docs.example.com/course/lecture#part-1',
    });
    expect(await mediaStore.getTabMedia(5)).toHaveLength(1);

    await mediaStore.pruneStaleRouteMedia(5, 'https://docs.example.com/course/lecture#part-2');
    expect(await mediaStore.getTabMedia(5)).toHaveLength(1);

    await mediaStore.pruneStaleRouteMedia(5, 'https://docs.example.com/course/other-lecture');
    expect(await mediaStore.getTabMedia(5)).toHaveLength(0);
  });
});

describe('RECON-B-5: dedupeKey keeps human-readable long values', () => {
  it('preserves long semantic t parameter values while normalising opaque tokens', () => {
    expect(dedupeKey('https://cdn.example.com/video.mp4?t=lecture-03-recording')).not.toBe(
      dedupeKey('https://cdn.example.com/video.mp4?t=lecture-04-recording'),
    );
    expect(dedupeKey('https://cdn.example.com/video.mp4?t=lecture-03-recording')).toContain('t=lecture-03-recording');
    // Opaque rotating signatures (hex / base64url / JWT-like) still collapse.
    expect(dedupeKey('https://cdn.example.com/video.mp4?t=a1b2c3d4e5f60718293a4b5c6d7e8f90')).toBe(
      dedupeKey('https://cdn.example.com/video.mp4?t=f0e1d2c3b4a5968778695a4b3c2d1e0f'),
    );
    expect(dedupeKey('https://cdn.example.com/video.mp4?t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig')).toBe(
      dedupeKey('https://cdn.example.com/video.mp4?t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIyIn0.sig'),
    );
    // Short semantic values and epoch expiries keep their existing behavior.
    expect(dedupeKey('https://cdn.example.com/video.mp4?t=120')).not.toBe(
      dedupeKey('https://cdn.example.com/video.mp4?t=240'),
    );
    expect(dedupeKey('https://cdn.example.com/video.mp4?t=1999999999')).toBe(
      dedupeKey('https://cdn.example.com/video.mp4?t=2000000500'),
    );
  });
});

/* ------------------------------------------------------------------------------------------------
 * RECON-B-6 / RECON-B-7 — direct media filtering.
 * ---------------------------------------------------------------------------------------------- */

function headers(url: string, entries: { name: string; value: string }[]) {
  return { tabId: 5, url, responseHeaders: entries } as unknown as chrome.webRequest.WebResponseHeadersDetails;
}

describe('RECON-B-6: chunked direct media honors minDirectBytes', () => {
  it('probes size when Content-Length is absent and filters small / keeps large media', async () => {
    await taskCoordinator.setSettings({ minDirectBytes: 262144 });
    const sizes = new Map<string, number>([
      ['https://cdn.example.com/chunked-small.mp4', 4096],
      ['https://cdn.example.com/chunked-large.mp4', 5_000_000],
    ]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const size = sizes.get(url) ?? 0;
      return new Response(null, { status: 200, headers: { 'content-length': String(size) } });
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as typeof fetch;
    try {
      snifferModule.sniffer.onHeadersReceived(
        headers('https://cdn.example.com/chunked-small.mp4', [{ name: 'Content-Type', value: 'video/mp4' }]),
      );
      snifferModule.sniffer.onHeadersReceived(
        headers('https://cdn.example.com/chunked-large.mp4', [{ name: 'Content-Type', value: 'video/mp4' }]),
      );
      await vi.advanceTimersByTimeAsync(50);

      const items = await mediaStore.getTabMedia(5);
      expect(items.some((item) => item.url.includes('chunked-small'))).toBe(false);
      expect(items.some((item) => item.url.includes('chunked-large'))).toBe(true);
      expect(fetchMock).toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects recognised segment/init URLs before any credentialed size probe', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('probe must not run for structurally-rejected media URLs');
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      snifferModule.sniffer.onHeadersReceived(
        headers('https://cdn.example.com/media/seg-00001.m4s', [{ name: 'Content-Type', value: 'video/mp4' }]),
      );
      snifferModule.sniffer.onHeadersReceived(
        headers('https://cdn.example.com/media/init.mp4', [{ name: 'Content-Type', value: 'video/mp4' }]),
      );
      await vi.advanceTimersByTimeAsync(50);

      expect(fetchMock).not.toHaveBeenCalled();
      const items = await mediaStore.getTabMedia(5);
      expect(items.some((item) => item.url.includes('seg-00001') || item.url.includes('init.mp4'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('RECON-B-7: numbered filenames with direct-media evidence', () => {
  it('accepts a large video/mp4 numbered filename but still rejects real fragments', async () => {
    snifferModule.sniffer.onHeadersReceived(
      headers('https://cdn.example.com/lectures/12345678.mp4', [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '10485760' },
      ]),
    );
    snifferModule.sniffer.onHeadersReceived(
      headers('https://cdn.example.com/hls/12345678.m4s', [
        { name: 'Content-Type', value: 'video/iso.segment' },
        { name: 'Content-Length', value: '10485760' },
      ]),
    );
    snifferModule.sniffer.onHeadersReceived(
      headers('https://cdn.example.com/hls/seg-001.mp4', [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '10485760' },
      ]),
    );
    await vi.advanceTimersByTimeAsync(50);

    const items = await mediaStore.getTabMedia(5);
    expect(items.some((item) => item.url.includes('/lectures/12345678.mp4'))).toBe(true);
    expect(items.some((item) => item.url.includes('12345678.m4s'))).toBe(false);
    expect(items.some((item) => item.url.includes('seg-001.mp4'))).toBe(false);
  });

  it('accepts a numbered URL reported by an explicit <video> element', async () => {
    await snifferModule.sniffer.handleContentReport(5, {
      type: 'domMedia',
      pageTitle: 'Numeric lecture',
      pageUrl: 'https://site.example/watch',
      media: [{ url: 'https://cdn.example.com/lectures/12345678.mp4', kind: 'video', title: 'Numeric lecture' }],
    });
    const items = await mediaStore.getTabMedia(5);
    expect(items.some((item) => item.url.includes('/lectures/12345678.mp4'))).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * SEC-D1 — page-controlled poster gate.
 * ---------------------------------------------------------------------------------------------- */

function makeVideoElement(poster: string | undefined) {
  return {
    nodeType: 1,
    tagName: 'VIDEO',
    poster,
    duration: 42,
    videoWidth: 1280,
    videoHeight: 720,
    clientWidth: 1280,
    clientHeight: 720,
    currentSrc: 'https://cdn.example.com/video.mp4',
    src: '',
    style: {},
    childNodes: [],
    shadowRoot: undefined,
    getAttribute: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
}

describe('SEC-D1: hostile poster URLs never enter media items (first-party only)', () => {
  it('content detector keeps only first-party https posters and drops private/cross-origin schemes', () => {
    const win = {
      location: { href: 'https://site.example/watch' },
      self: {},
      top: {},
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const root = (poster: string | undefined) => {
      const video = makeVideoElement(poster);
      return {
        nodeType: 1,
        tagName: 'DIV',
        childNodes: [video],
        querySelector: () => video,
        querySelectorAll: () => [],
      };
    };
    const doc = {
      title: 'Poster page',
      baseURI: 'https://site.example/watch',
      documentElement: {},
      querySelector: () => null,
      querySelectorAll: () => [],
    } as unknown as Document;

    const scanPoster = (poster: string | undefined): string | undefined => {
      const reports: { media: { poster?: string }[] }[] = [];
      const detector = new VideoDetector(
        (report) => reports.push(report as unknown as { media: { poster?: string }[] }),
        doc,
        win as unknown as Window,
      );
      detector.scan(root(poster) as unknown as Element);
      return reports[0]?.media[0]?.poster;
    };

    // Private / loopback / localhost: never requested (even over https).
    expect(scanPoster('http://127.0.0.1:9100/admin.png')).toBeUndefined();
    expect(scanPoster('https://127.0.0.1:9100/admin.png')).toBeUndefined();
    expect(scanPoster('https://localhost/pixel.png')).toBeUndefined();
    expect(scanPoster('https://[::1]/pixel.png')).toBeUndefined();
    // Non-http(s) schemes and garbage.
    expect(scanPoster('data:image/png;base64,AAAA')).toBeUndefined();
    expect(scanPoster('javascript:alert(1)')).toBeUndefined();
    expect(scanPoster('file:///etc/passwd')).toBeUndefined();
    expect(scanPoster('http://[invalid-url')).toBeUndefined();
    // Cross-origin third-party hosts are dropped (no extension-origin request leak).
    expect(scanPoster('https://tracker.example/pixel.png')).toBeUndefined();
    expect(scanPoster('https://sub.site.example/p.png')).toBeUndefined();
    // Mixed content is dropped when the page is https.
    expect(scanPoster('http://site.example/poster.jpg')).toBeUndefined();
    // First-party https (page host or media host) is kept; credentials are stripped.
    expect(scanPoster('https://site.example/poster.jpg')).toBe('https://site.example/poster.jpg');
    expect(scanPoster('poster.jpg')).toBe('https://site.example/poster.jpg');
    expect(scanPoster('https://cdn.example.com/poster.jpg')).toBe('https://cdn.example.com/poster.jpg');
    expect(scanPoster('https://user:pass@site.example/pixel.png')).toBe('https://site.example/pixel.png');
  });

  it('sniffer boundary sanitizes reported thumbnails before storing them', async () => {
    await snifferModule.sniffer.handleContentReport(5, {
      type: 'domMedia',
      pageTitle: 'Hostile poster page',
      pageUrl: 'https://site.example/watch',
      media: [
        {
          url: 'https://cdn.example.com/video.mp4',
          kind: 'video',
          title: 'Hostile poster page',
          poster: 'https://tracker.example/pixel.png',
        },
      ],
    });
    let items = await mediaStore.getTabMedia(5);
    expect(items).toHaveLength(1);
    expect(items[0]!.thumbnail).toBeUndefined();

    // A first-party poster (media host) is preserved.
    await snifferModule.sniffer.handleContentReport(5, {
      type: 'domMedia',
      pageTitle: 'First-party poster page',
      pageUrl: 'https://site.example/watch',
      media: [
        {
          url: 'https://cdn.example.com/second.mp4',
          kind: 'video',
          title: 'First-party poster page',
          poster: 'https://cdn.example.com/first-party.png',
        },
      ],
    });
    items = await mediaStore.getTabMedia(5);
    const firstParty = items.find((item) => item.url.includes('second.mp4'));
    expect(firstParty?.thumbnail).toBe('https://cdn.example.com/first-party.png');

    // And `sanitizeThumbnailUrl` itself covers the explicit invariants.
    const page = { base: 'https://site.example/', pageUrl: 'https://site.example/watch' };
    expect(sanitizeThumbnailUrl('http://127.0.0.1:9100/x.png', page)).toBeUndefined();
    expect(sanitizeThumbnailUrl('https://tracker.example/x.png', page)).toBeUndefined();
    expect(sanitizeThumbnailUrl('https://site.example/x.png', page)).toBe('https://site.example/x.png');
    expect(sanitizeThumbnailUrl('http://site.example/x.png', page)).toBeUndefined();
    expect(sanitizeThumbnailUrl('x'.repeat(5000), page)).toBeUndefined();
    // http posters are accepted only when the page itself is http (first-party).
    expect(sanitizeThumbnailUrl('http://site.example/x.png', { pageUrl: 'http://site.example/watch' })).toBe(
      'http://site.example/x.png',
    );
  });
});
