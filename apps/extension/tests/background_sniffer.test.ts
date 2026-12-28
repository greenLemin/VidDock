import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mediaStore } from '../src/background/media_store.ts';
import type { NativeClient } from '../src/background/native_client.ts';
import {
  CHUNK_OR_IGNORABLE,
  IS_AAC_SEGMENT,
  IS_DASH,
  IS_DIRECT,
  IS_HLS,
  IS_MEDIASITE_OPTIONS,
  IS_SMOOTH,
  MediaSniffer,
} from '../src/background/sniffer.ts';
import { TaskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

describe('MediaSniffer Network & URL Filter Tests', () => {
  beforeEach(() => {
    setupChromeMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('matches HLS master and media playlists with or without query strings', () => {
    expect(IS_HLS.test('https://cdn.example.com/live/master.m3u8')).toBe(true);
    expect(IS_HLS.test('https://cdn.example.com/video/playlist.m3u8?token=xyz123')).toBe(true);
    expect(IS_HLS.test('https://cdn.example.com/video/index.M3U8#track1')).toBe(true);
    expect(IS_HLS.test('https://cdn.example.com/video/stream.mp4')).toBe(false);
  });

  it('matches MPEG-DASH manifest URLs with query strings', () => {
    expect(IS_DASH.test('https://dash.example.com/manifest.mpd')).toBe(true);
    expect(IS_DASH.test('https://dash.example.com/stream.mpd?auth=abc')).toBe(true);
    expect(IS_DASH.test('https://dash.example.com/stream.m4s')).toBe(false);
  });

  it('matches Smooth Streaming manifest URLs and derives HLS', () => {
    expect(IS_SMOOTH.test('https://mediasite.edu/video.ism/manifest')).toBe(true);
    expect(IS_SMOOTH.test('https://mediasite.edu/video.ism/Manifest(format=m3u8-aapl)')).toBe(true);
  });

  it('discards media chunks, segments, and webpage static assets', () => {
    expect(CHUNK_OR_IGNORABLE.test('https://cdn.example.com/seg-105.ts')).toBe(true);
    expect(CHUNK_OR_IGNORABLE.test('https://cdn.example.com/chunk_video_1.m4s')).toBe(true);
    expect(CHUNK_OR_IGNORABLE.test('https://cdn.example.com/styles/app.css')).toBe(true);
    expect(CHUNK_OR_IGNORABLE.test('https://cdn.example.com/bundle.js?v=2')).toBe(true);

    expect(CHUNK_OR_IGNORABLE.test('https://cdn.example.com/video.m3u8')).toBe(false);
    expect(CHUNK_OR_IGNORABLE.test('https://cdn.example.com/stream.mpd')).toBe(false);
    expect(CHUNK_OR_IGNORABLE.test('https://cdn.example.com/movie.mp4')).toBe(false);
  });

  it('detects Mediasite options API endpoints', () => {
    expect(IS_MEDIASITE_OPTIONS.test('https://mediasite.org/Mediasite/PlayerService.svc/json/GetPlayerOptions')).toBe(
      true,
    );
    expect(IS_MEDIASITE_OPTIONS.test('https://lecture.edu/api/v1/player/options?id=9928')).toBe(true);
    expect(IS_MEDIASITE_OPTIONS.test('https://lecture.edu/playeroptions.json')).toBe(true);
  });

  it('filters out direct media under 256KB via onHeadersReceived', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    // Small beacon: 45KB (should be ignored)
    sniffer.onHeadersReceived({
      tabId: 1,
      url: 'https://example.com/sound_blip.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '45000' },
      ],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    // Large video: 15MB (should be accepted)
    sniffer.onHeadersReceived({
      tabId: 1,
      url: 'https://example.com/full_video.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '15728640' },
      ],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    // Allow async processMediaUrl microtask to complete
    await new Promise((r) => setTimeout(r, 50));

    const items = await mediaStore.getTabMedia(1);
    expect(items.some((i) => i.url.includes('sound_blip.mp4'))).toBe(false);
    expect(items.some((i) => i.url.includes('full_video.mp4'))).toBe(true);
  });

  it('detects standalone .aac audio files while distinguishing them from ignorable chunks', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const aacUrl = 'https://example.com/audio/podcast_episode_12.aac?token=xyz';
    expect(CHUNK_OR_IGNORABLE.test(aacUrl)).toBe(false);
    expect(IS_AAC_SEGMENT.test(aacUrl)).toBe(false);
    expect(IS_DIRECT.test(aacUrl)).toBe(true);

    // Direct media is only added after headers, so the real MIME/size can be enforced.
    sniffer.onHeadersReceived({
      tabId: 1,
      url: aacUrl,
      responseHeaders: [
        { name: 'Content-Type', value: 'audio/aac' },
        { name: 'Content-Length', value: '1048576' },
      ],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    await new Promise((r) => setTimeout(r, 50));

    const items = await mediaStore.getTabMedia(1);
    expect(items.some((i) => i.url === aacUrl)).toBe(true);
    const item = items.find((i) => i.url === aacUrl);
    expect(item?.kind).toBe('direct');
  });

  it('filters out HLS and DASH AAC stream chunks and segments via IS_AAC_SEGMENT', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const segmentUrls = [
      'https://cdn.example.com/stream/audio-seg-001.aac',
      'https://cdn.example.com/stream/audio_segment_42.aac?auth=1',
      'https://cdn.example.com/stream/chunk-12.aac#t=10',
      'https://cdn.example.com/stream/frag-5.aac',
      'https://cdn.example.com/stream/track_part_008.aac',
    ];

    for (const segUrl of segmentUrls) {
      expect(IS_AAC_SEGMENT.test(segUrl)).toBe(true);
      sniffer.onBeforeRequest({
        tabId: 1,
        url: segUrl,
      } as unknown as chrome.webRequest.WebRequestBodyDetails);
    }

    await new Promise((r) => setTimeout(r, 50));

    const items = await mediaStore.getTabMedia(1);
    expect(items.length).toBe(0);
  });

  it('disambiguates mixed batch of audio URLs with case insensitivity and query parameters', () => {
    expect(IS_DIRECT.test('https://example.com/AUDIO_SAMPLE.AAC')).toBe(true);
    expect(IS_AAC_SEGMENT.test('https://example.com/AUDIO_SAMPLE.AAC')).toBe(false);
    expect(CHUNK_OR_IGNORABLE.test('https://example.com/AUDIO_SAMPLE.AAC')).toBe(false);

    expect(IS_AAC_SEGMENT.test('https://example.com/STREAM_SEG-99.AAC?query=1')).toBe(true);
    expect(IS_AAC_SEGMENT.test('https://example.com/CHUNK-001.aac')).toBe(true);
  });
});

describe('MediaSniffer Public HTTP Guards & Deferred Smooth Streaming Verification', () => {
  beforeEach(() => {
    setupChromeMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const blockedHosts = [
    'http://127.0.0.1:8080',
    'http://localhost:3000',
    'http://[::1]:8080',
    'http://[::ffff:127.0.0.1]',
    'http://169.254.169.254',
    'http://192.168.1.1',
    'http://10.0.0.1',
    'http://172.16.0.1',
    'https://user:pass@cdn.example.com',
  ];

  const nonHttpUrls = ['file:///etc/passwd.m3u8', 'chrome-extension://abcdefghijklmnop/master.m3u8'];

  it('skips probeDirectMediaSize network calls for private, loopback, link-local, non-HTTP, and credentialed URLs', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const targets = [
      ...blockedHosts.map((base) => `${base}/stream.mp4`),
      'file:///tmp/video.mp4',
      'chrome-extension://abcdefghijklmnop/video.mp4',
    ];

    for (const url of targets) {
      await sniffer.onHeadersReceived({
        tabId: 1,
        url,
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
      } as unknown as chrome.webRequest.WebResponseHeadersDetails);
    }

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await mediaStore.getTabMedia(1)).toHaveLength(0);
  });

  it('skips processMediaUrl manifest fetches for private, loopback, link-local, non-HTTP, and credentialed URLs', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const targets = [
      ...blockedHosts.map((base) => `${base}/live/master.m3u8`),
      ...blockedHosts.map((base) => `${base}/dash/manifest.mpd`),
      ...blockedHosts.map((base) => `${base}/smooth/lecture.ism/manifest`),
      ...nonHttpUrls,
    ];

    for (const url of targets) {
      sniffer.onBeforeRequest({
        tabId: 1,
        url,
        method: 'GET',
      } as unknown as chrome.webRequest.WebRequestBodyDetails);
    }

    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await mediaStore.getTabMedia(1)).toHaveLength(0);
  });

  it('skips fetchAndProcessMediasite replays for private, loopback, link-local, non-HTTP, and credentialed URLs', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const targets = [
      ...blockedHosts.map((base) => `${base}/Mediasite/PlayerService.svc/json/GetPlayerOptions`),
      'file:///PlayerService.svc/json/GetPlayerOptions',
      'chrome-extension://abcdefghijklmnop/PlayerService.svc/json/GetPlayerOptions',
    ];

    for (const url of targets) {
      sniffer.onBeforeRequest({
        tabId: 1,
        url,
        method: 'GET',
      } as unknown as chrome.webRequest.WebRequestBodyDetails);
    }

    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await mediaStore.getTabMedia(1)).toHaveLength(0);
  });

  it('issues zero fetch calls when handleMediasiteReport receives a Smooth Streaming report', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/abc123',
      payload: {
        Presentation: {
          Id: 'pres_smooth_deferred',
          Title: 'Distributed Systems',
          Streams: [
            {
              StreamType: 0,
              VideoUrls: [
                {
                  Location: 'https://lecture.example.edu/video.ism/manifest',
                  MimeType: 'application/vnd.ms-sstr+xml',
                },
              ],
            },
          ],
        },
      },
    });

    expect(fetchMock).not.toHaveBeenCalled();
    const items = await mediaStore.getTabMedia(1);
    const item = items.find((candidate) => candidate.groupId === 'pres_smooth_deferred');
    expect(item).toBeDefined();
    expect(item?.url).toBe('https://lecture.example.edu/video.ism/manifest(format=m3u8-aapl)');
    expect(item?.kind).toBe('hls');
    expect(item?.unsupportedReason).toBeUndefined();
    expect(item?.derivedFromSmooth).toBe(true);
  });

  it('verifies derived Smooth Streaming HLS reachability on explicit startDownload and surfaces errors on failure', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/abc123',
      payload: {
        Presentation: {
          Id: 'pres_smooth_dl',
          Title: 'Algorithms Lecture',
          Streams: [
            {
              StreamType: 0,
              VideoUrls: [
                {
                  Location: 'https://lecture.example.edu/alg.ism/manifest',
                  MimeType: 'application/vnd.ms-sstr+xml',
                },
              ],
            },
          ],
        },
      },
    });

    const items = await mediaStore.getTabMedia(1);
    const item = items.find((candidate) => candidate.groupId === 'pres_smooth_dl');
    expect(item).toBeDefined();

    const sendRequest = vi.fn(async () => ({ ok: true }));
    const mockClient: NativeClient = {
      getStatus: () => ({ connected: true }),
      sendRequest,
      onTaskUpdate: () => () => {},
      onStatusChange: () => () => {},
    } as unknown as NativeClient;

    const coordinator = new TaskCoordinator(mockClient);

    // 1. Unreachable derived HLS endpoint -> rejects with actionable error and never queues native download
    const failingFetch = vi.fn(async () => new Response('Not Found', { status: 404 }));
    vi.stubGlobal('fetch', failingFetch);

    await expect(coordinator.startDownload({ itemId: item!.id })).rejects.toThrow(
      /Derived Smooth Streaming HLS endpoint could not be reached/i,
    );
    expect(failingFetch).toHaveBeenCalled();
    expect(sendRequest).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'download.start' }));

    // 2. Reachable public derived HLS endpoint -> succeeds and queues download
    const okFetch = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', okFetch);

    const result = await coordinator.startDownload({ itemId: item!.id });
    expect(result.taskId).toBeTruthy();
    expect(okFetch).toHaveBeenCalledWith(
      'https://lecture.example.edu/alg.ism/manifest(format=m3u8-aapl)',
      expect.objectContaining({ method: 'HEAD', credentials: 'include' }),
    );
    expect(sendRequest).toHaveBeenCalledWith(expect.objectContaining({ type: 'download.start' }));
  });

  it('continues to probe public chunked direct media with credentials: include', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('', {
          status: 200,
          headers: { 'content-length': '2097152' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    await sniffer.onHeadersReceived({
      tabId: 1,
      url: 'https://cdn.example.com/public-video.mp4',
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.example.com/public-video.mp4',
      expect.objectContaining({ method: 'HEAD', credentials: 'include' }),
    );
    const items = await mediaStore.getTabMedia(1);
    expect(items.some((i) => i.url === 'https://cdn.example.com/public-video.mp4')).toBe(true);
  });
});
