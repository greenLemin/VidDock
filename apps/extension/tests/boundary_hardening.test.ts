import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DomMediaReport, MediaDetectedReport, MediaItem, MediasiteReport } from '@viddock/shared';
import { dedupeKey } from '@viddock/shared';
import {
  buildCookieHeader,
  collectCookiesForRequest,
  collectHlsResourceUrls,
  siteKeyForHostname,
} from '../src/background/cookies.ts';
import { mediaStore, TabMediaStore, tabScopedMediaId } from '../src/background/media_store.ts';
import { MediaSniffer } from '../src/background/sniffer.ts';
import { setupChromeMock } from './mocks/chrome.ts';

function cookieFor(url: string, name: string, value: string, path = '/'): chrome.cookies.Cookie {
  const parsed = new URL(url);
  return {
    name,
    value,
    path,
    domain: parsed.hostname,
    hostOnly: true,
    secure: parsed.protocol === 'https:',
    session: false,
    storeId: '0',
    httpOnly: false,
    sameSite: 'unspecified',
  } as chrome.cookies.Cookie;
}

function makeSender(tabId: number, url: string, frameId = 0): chrome.runtime.MessageSender {
  return {
    frameId,
    tab: {
      id: tabId,
      title: 'Verified Tab Title',
      url,
    } as chrome.tabs.Tab,
  } as chrome.runtime.MessageSender;
}

describe('Report ingestion, media ID, and cookie boundary hardening', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;
  let sniffer: MediaSniffer;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mockEnv = setupChromeMock();
    sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);
    await mediaStore.clearTabMedia(10);
    await mediaStore.clearTabMedia(11);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('Content report ingestion boundaries (sniffer.ts)', () => {
    it('ignores spoofed report.pageUrl, drops non-HTTP(S) and private URLs, and ignores caller media.id in handleMediaDetectedReport', async () => {
      const mediaList: MediaDetectedReport['media'][] = [
        {
          id: 'attacker-controlled-id',
          url: 'https://cdn.university.edu/lecture.mp4',
          title: 'Legit Lecture',
          source: 'video_tag',
          protocol: 'direct',
          drmDetected: false,
        },
        {
          id: 'evil-js',
          url: 'javascript:alert(1)',
          title: 'JS',
          source: 'video_tag',
          protocol: 'direct',
          drmDetected: false,
        },
        {
          id: 'evil-file',
          url: 'file:///etc/passwd',
          title: 'File',
          source: 'video_tag',
          protocol: 'direct',
          drmDetected: false,
        },
        {
          id: 'evil-blob',
          url: 'blob:https://portal.university.edu/1234',
          title: 'Blob in MEDIA_DETECTED',
          source: 'video_tag',
          protocol: 'direct',
          drmDetected: false,
        },
        {
          id: 'evil-loopback',
          url: 'http://127.0.0.1:8080/internal.mp4',
          title: 'Loopback',
          source: 'video_tag',
          protocol: 'direct',
          drmDetected: false,
        },
        {
          id: 'evil-private',
          url: 'http://192.168.1.50/camera.m3u8',
          title: 'Private LAN',
          source: 'video_tag',
          protocol: 'hls',
          drmDetected: false,
        },
      ];

      for (const media of mediaList) {
        const report: MediaDetectedReport = {
          type: 'MEDIA_DETECTED',
          pageUrl: 'chrome://settings/passwords',
          media,
        };
        await sniffer.handleContentReport(10, report, makeSender(10, 'https://portal.university.edu/watch/101'));
      }

      const items = await mediaStore.getTabMedia(10);
      expect(items).toHaveLength(1);
      expect(items[0]!.url).toBe('https://cdn.university.edu/lecture.mp4');
      expect(items[0]!.pageUrl).toBe('https://portal.university.edu/watch/101');
      expect(items[0]!.id).toBe(tabScopedMediaId('dom', 10, dedupeKey('https://cdn.university.edu/lecture.mp4')));
      expect(items[0]!.id).not.toBe('attacker-controlled-id');
    });

    it('rejects reports when the authoritative tab URL is non-HTTP(S) or unavailable', async () => {
      const report: DomMediaReport = {
        type: 'domMedia',
        pageUrl: 'https://spoofed.example.com/watch',
        pageTitle: 'Spoofed',
        media: [{ url: 'https://cdn.example.com/video.mp4', kind: 'video' }],
      };

      await sniffer.handleContentReport(10, report, makeSender(10, 'chrome://extensions'));
      expect(await mediaStore.getTabMedia(10)).toEqual([]);

      await sniffer.handleContentReport(10, report, makeSender(10, 'file:///Users/alice/video.html'));
      expect(await mediaStore.getTabMedia(10)).toEqual([]);

      // Tab 999 does not exist in chrome.tabs.get and sender.tab.url is absent.
      await sniffer.handleContentReport(999, report, { frameId: 0 });
      expect(await mediaStore.getTabMedia(999)).toEqual([]);
    });

    it('ignores spoofed report.pageUrl, blocks private/non-HTTP(S) URLs, and allows blob: only as unsupported DOM entries in handleDomReport', async () => {
      const report: DomMediaReport = {
        type: 'domMedia',
        pageUrl: 'javascript:alert(1)',
        pageTitle: 'Page',
        media: [
          { url: 'https://cdn.university.edu/good.mp4', kind: 'video' },
          { url: 'blob:https://portal.university.edu/abcd-1234', kind: 'video' },
          { url: 'file:///etc/shadow', kind: 'video' },
          { url: 'http://localhost:9000/secret.mp4', kind: 'video' },
          { url: 'http://[::1]:8080/internal.mp4', kind: 'video' },
        ],
      };

      await sniffer.handleContentReport(10, report, makeSender(10, 'https://portal.university.edu/lecture'));

      const items = await mediaStore.getTabMedia(10);
      expect(items).toHaveLength(2);

      const good = items.find((i) => i.url === 'https://cdn.university.edu/good.mp4');
      expect(good).toBeDefined();
      expect(good!.pageUrl).toBe('https://portal.university.edu/lecture');
      expect(good!.unsupportedReason).toBeUndefined();

      const blob = items.find((i) => i.url.startsWith('blob:'));
      expect(blob).toBeDefined();
      expect(blob!.pageUrl).toBe('https://portal.university.edu/lecture');
      expect(blob!.unsupportedReason).toBeTruthy();
    });

    it('ignores spoofed report.pageUrl and blocks private/non-HTTP(S) stream and caption URLs in handleMediasiteReport', async () => {
      const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
      vi.stubGlobal('fetch', fetchSpy);

      const report: MediasiteReport = {
        type: 'mediasiteOptions',
        pageUrl: 'chrome-extension://evil/page.html',
        payload: {
          Presentation: {
            Id: 'pres_hardened',
            Title: 'Security Lecture',
            Streams: [
              {
                StreamType: 0,
                VideoUrls: [{ Location: 'https://cdn.university.edu/cam.m3u8', MimeType: 'application/x-mpegURL' }],
              },
              {
                StreamType: 1,
                VideoUrls: [
                  { Location: 'http://127.0.0.1:8080/private.ism/manifest', MimeType: 'application/vnd.ms-sstr+xml' },
                ],
              },
              {
                StreamType: 2,
                VideoUrls: [{ Location: 'file:///etc/passwd', MimeType: 'audio/mp4' }],
              },
            ],
            Transcripts: [
              { Language: 'en', Url: 'https://cdn.university.edu/captions.vtt' },
              { Language: 'de', Url: 'http://127.0.0.1:8080/private.vtt' },
              { Language: 'fr', Url: 'javascript:alert(1)' },
            ],
          },
        },
      };

      await sniffer.handleContentReport(
        10,
        report,
        makeSender(10, 'https://portal.university.edu/Mediasite/Play/1', 3),
      );

      const items = await mediaStore.getTabMedia(10);
      expect(items).toHaveLength(1);
      expect(items[0]!.url).toBe('https://cdn.university.edu/cam.m3u8');
      expect(items[0]!.pageUrl).toBe('https://portal.university.edu/Mediasite/Play/1');
      expect(items[0]!.subtitles).toHaveLength(1);
      expect(items[0]!.subtitles[0]!.url).toBe('https://cdn.university.edu/captions.vtt');
      // Private Smooth Streaming URL was rejected before verifyUrlReachable could probe it.
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('allows private/loopback media URLs when the authoritative tab origin itself is private', async () => {
      const report: DomMediaReport = {
        type: 'domMedia',
        pageUrl: 'https://spoofed.example.com',
        pageTitle: 'Local Dev Player',
        media: [{ url: 'http://127.0.0.1:8080/dev-stream.mp4', kind: 'video' }],
      };

      await sniffer.handleContentReport(11, report, makeSender(11, 'http://localhost:3000/player'));

      const items = await mediaStore.getTabMedia(11);
      expect(items).toHaveLength(1);
      expect(items[0]!.url).toBe('http://127.0.0.1:8080/dev-stream.mp4');
      expect(items[0]!.pageUrl).toBe('http://localhost:3000/player');
    });
  });

  describe('Deterministic tab-scoped media IDs (media_store.ts)', () => {
    it('always overwrites caller-supplied media.id values with deterministic tabScopedMediaId', async () => {
      const store = new TabMediaStore();
      const url = 'https://cdn.university.edu/video.mp4?token=abc123';
      const itemA: MediaItem = {
        id: 'caller_custom_id_1',
        tabId: 1,
        kind: 'direct',
        url,
        title: 'Lecture',
        pageUrl: 'https://portal.university.edu/watch',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        detectedAt: Date.now(),
      };
      const itemB: MediaItem = {
        ...itemA,
        id: 'caller_custom_id_2',
        tabId: 2,
      };

      await store.addMediaItem(itemA);
      await store.addMediaItem(itemB);

      const expectedTab1 = tabScopedMediaId('dom', 1, dedupeKey(url));
      const expectedTab2 = tabScopedMediaId('dom', 2, dedupeKey(url));
      expect(itemA.id).toBe(expectedTab1);
      expect(itemB.id).toBe(expectedTab2);
      expect(itemA.id).not.toBe('caller_custom_id_1');
      expect(itemA.id).not.toBe(itemB.id);
      expect((await store.getTabMedia(1))[0]!.id).toBe(expectedTab1);
      expect((await store.getTabMedia(2))[0]!.id).toBe(expectedTab2);
    });
  });

  describe('Extension cookie and HLS manifest boundaries (cookies.ts)', () => {
    it('resolves relative #EXT-X-KEY, #EXT-X-MAP, and #EXT-X-MEDIA URIs against post-redirect response.url', async () => {
      const fetchMock = vi.fn(async () => {
        const body = [
          '#EXTM3U',
          '#EXT-X-KEY:METHOD=AES-128,URI="keys/lecture.key"',
          '#EXT-X-MAP:URI="../init/header.mp4"',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio/en.m3u8"',
        ].join('\n');
        return {
          ok: true,
          url: 'https://cdn-edge.university.edu/streams/v2/master.m3u8',
          headers: new Headers({ 'content-length': String(body.length) }),
          text: async () => body,
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const resources = await collectHlsResourceUrls(['https://portal.university.edu/redirect/master.m3u8']);
      expect(resources).toEqual([
        'https://cdn-edge.university.edu/streams/v2/keys/lecture.key',
        'https://cdn-edge.university.edu/streams/init/header.mp4',
        'https://cdn-edge.university.edu/streams/v2/audio/en.m3u8',
      ]);
    });

    it('excludes private hosts and unrelated cross-origin targets from HLS manifests and cookie collection', async () => {
      const getAllSpy = vi.fn(async (details: chrome.cookies.GetAllDetails) => {
        if (!details.url) return [];
        const origin = new URL(details.url).origin;
        return [cookieFor(details.url, 'sess', `cookie_for_${new URL(origin).hostname}`)];
      });
      mockEnv.mockChrome.cookies.getAll = getAllSpy;

      const fetchMock = vi.fn(async () => {
        const body = [
          '#EXTM3U',
          '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.university.edu/k.bin"',
          '#EXT-X-MAP:URI="http://127.0.0.1:8080/internal-init.mp4"',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Bank",URI="https://bank.example.org/account.m3u8"',
        ].join('\n');
        return {
          ok: true,
          url: 'https://cdn.university.edu/hls/master.m3u8',
          headers: new Headers({ 'content-length': String(body.length) }),
          text: async () => body,
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const cookies = await collectCookiesForRequest(
        ['https://media.university.edu/master.m3u8', 'http://127.0.0.1:9000/injected.vtt'],
        ['https://media.university.edu/master.m3u8'],
        { pageUrl: 'https://portal.university.edu/watch' },
      );

      expect(cookies['https://media.university.edu']).toBe('sess=cookie_for_media.university.edu');
      expect(cookies['https://keys.university.edu']).toBe('sess=cookie_for_keys.university.edu');
      expect(cookies['http://127.0.0.1:8080']).toBeUndefined();
      expect(cookies['http://127.0.0.1:9000']).toBeUndefined();
      expect(cookies['https://bank.example.org']).toBeUndefined();

      const queriedHosts = getAllSpy.mock.calls.map(([arg]) => new URL(arg.url!).hostname);
      expect(queriedHosts).not.toContain('127.0.0.1');
      expect(queriedHosts).not.toContain('bank.example.org');
    });

    it('drops manifest resources when a public manifest redirects to an unrelated cross-origin or private host', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce({
          ok: true,
          url: 'https://bank.example.org/private/master.m3u8',
          headers: new Headers({ 'content-length': '64' }),
          text: async () => '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n',
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          url: 'http://127.0.0.1:8080/internal/master.m3u8',
          headers: new Headers({ 'content-length': '64' }),
          text: async () => '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n',
        } as unknown as Response);
      vi.stubGlobal('fetch', fetchMock);

      const crossOriginRedirect = await collectHlsResourceUrls(['https://media.university.edu/r1.m3u8']);
      expect(crossOriginRedirect).toEqual([]);

      const privateRedirect = await collectHlsResourceUrls(['https://media.university.edu/r2.m3u8']);
      expect(privateRedirect).toEqual([]);
    });

    it('handles multi-label public suffixes correctly when computing site boundaries', () => {
      expect(siteKeyForHostname('cdn.oxford.ac.uk')).toBe('oxford.ac.uk');
      expect(siteKeyForHostname('bank.ac.uk')).toBe('bank.ac.uk');
      expect(siteKeyForHostname('cdn.oxford.ac.uk')).not.toBe(siteKeyForHostname('evil.ac.uk'));
      expect(siteKeyForHostname('keys.example.com')).toBe('example.com');
    });

    it('does not widen path-scoped cookies across unrelated paths on the same origin in buildCookieHeader', () => {
      const cookies = [
        cookieFor('https://media.example.com', 'root_sess', 'shared', '/'),
        cookieFor('https://media.example.com', 'course_sess', 'course101', '/course/101'),
        cookieFor('https://media.example.com', 'admin_secret', 'nope', '/admin'),
      ];

      // Both URLs live under /course/101 -> root_sess and course_sess match every URL, admin_secret does not.
      expect(
        buildCookieHeader(cookies, [
          'https://media.example.com/course/101/master.m3u8',
          'https://media.example.com/course/101/keys/k.bin',
        ]),
      ).toBe('course_sess=course101; root_sess=shared');

      // Mixed paths (/course/101 and /public) -> path-scoped course_sess must NOT leak to /public.
      expect(
        buildCookieHeader(cookies, [
          'https://media.example.com/course/101/master.m3u8',
          'https://media.example.com/public/preview.m3u8',
        ]),
      ).toBe('root_sess=shared');
    });
  });
});
