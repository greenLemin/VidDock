import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as shared from '@viddock/shared';
import type { MediaItem } from '@viddock/shared';
import { handleRuntimeMessage } from '../src/background/index.ts';
import { mediaStore } from '../src/background/media_store.ts';
import {
  CHUNK_OR_IGNORABLE,
  IS_AAC_SEGMENT,
  IS_DASH,
  IS_DIRECT,
  IS_HLS,
  IS_MEDIASITE_OPTIONS,
  IS_SMOOTH,
  MediaSniffer,
  parseContentRangeTotal,
  sniffer as singletonSniffer,
} from '../src/background/sniffer.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const SAMPLE_HLS_MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p.m3u8`;

const SAMPLE_DASH_MPD = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2M0S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v1080" bandwidth="4500000" width="1920" height="1080">
        <BaseURL>video_1080.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

const SAMPLE_MEDIASITE_OPTIONS = {
  d: {
    Presentation: {
      Id: 'pres_dedup_1',
      Title: 'Systems Engineering Lecture',
      Duration: 3600000,
      Streams: [
        {
          StreamType: 0,
          VideoUrls: [
            {
              MimeType: 'application/x-mpegURL',
              Location: 'https://mediasite.edu/streams/camera.m3u8',
            },
          ],
        },
      ],
    },
  },
};

function flushAsync(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('MediaSniffer Network & URL Filter Tests', () => {
  beforeEach(() => {
    setupChromeMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

  it('deduplicates 50 repeated HLS, DASH, and Mediasite polls per tab to 1 fetch and 1 storage write per URL', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const hlsUrl = 'https://cdn.example.com/live/master.m3u8';
    const dashUrl = 'https://cdn.example.com/live/manifest.mpd';
    const mediasiteUrl = 'https://mediasite.edu/Mediasite/PlayerService.svc/json/GetPlayerOptions?id=1';

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === hlsUrl) return new Response(SAMPLE_HLS_MASTER, { status: 200 });
      if (url === dashUrl) return new Response(SAMPLE_DASH_MPD, { status: 200 });
      if (url === mediasiteUrl) {
        return new Response(JSON.stringify(SAMPLE_MEDIASITE_OPTIONS), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const parseOptionsSpy = vi.spyOn(shared, 'parsePlayerOptions');
    const sessionSetSpy = vi.spyOn(chrome.storage.session, 'set');
    const tabsGetSpy = vi.spyOn(chrome.tabs, 'get');

    for (let i = 0; i < 50; i++) {
      sniffer.onBeforeRequest({
        tabId: 1,
        url: hlsUrl,
        method: 'GET',
      } as unknown as chrome.webRequest.WebRequestBodyDetails);
      await sniffer.onHeadersReceived({
        tabId: 1,
        url: hlsUrl,
        responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
      } as unknown as chrome.webRequest.WebResponseHeadersDetails);

      sniffer.onBeforeRequest({
        tabId: 1,
        url: dashUrl,
        method: 'GET',
      } as unknown as chrome.webRequest.WebRequestBodyDetails);
      await sniffer.onHeadersReceived({
        tabId: 1,
        url: dashUrl,
        responseHeaders: [{ name: 'Content-Type', value: 'application/dash+xml' }],
      } as unknown as chrome.webRequest.WebResponseHeadersDetails);

      sniffer.onBeforeRequest({
        tabId: 1,
        url: mediasiteUrl,
        method: 'GET',
      } as unknown as chrome.webRequest.WebRequestBodyDetails);

      if (i === 0) {
        // Let the first batch settle so subsequent 49 polls hit the per-tab seen-URL cache.
        await flushAsync(40);
      }
    }
    await flushAsync(40);

    const hlsFetches = fetchMock.mock.calls.filter((call) => call[0] === hlsUrl);
    const dashFetches = fetchMock.mock.calls.filter((call) => call[0] === dashUrl);
    const mediasiteFetches = fetchMock.mock.calls.filter((call) => call[0] === mediasiteUrl);

    expect(hlsFetches).toHaveLength(1);
    expect(dashFetches).toHaveLength(1);
    expect(mediasiteFetches).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(parseOptionsSpy).toHaveBeenCalledTimes(1);
    // 1 storage write for HLS + 1 for DASH + 1 for Mediasite stream
    expect(sessionSetSpy).toHaveBeenCalledTimes(3);
    // 1 chrome.tabs.get for each unique manifest/options URL
    expect(tabsGetSpy).toHaveBeenCalledTimes(3);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(3);
  });

  it('scopes processingUrls and seen-URL caches per tab so concurrent tabs do not block each other', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);
    await mediaStore.clearTabMedia(2);

    const sharedHlsUrl = 'https://cdn.example.com/shared/master.m3u8';
    const fetchMock = vi.fn(async () => new Response(SAMPLE_HLS_MASTER, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // Fire concurrently in tab 1 and tab 2
    sniffer.onBeforeRequest({ tabId: 1, url: sharedHlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    sniffer.onBeforeRequest({ tabId: 2, url: sharedHlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(40);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await mediaStore.getTabMedia(1)).toHaveLength(1);
    expect(await mediaStore.getTabMedia(2)).toHaveLength(1);
  });

  it('does not mark a URL as seen after a failed manifest fetch so retries succeed on recovery', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const hlsUrl = 'https://cdn.example.com/flaky/master.m3u8';
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt++;
      if (attempt === 1) {
        throw new Error('Network offline');
      }
      return new Response(SAMPLE_HLS_MASTER, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const sessionSetSpy = vi.spyOn(chrome.storage.session, 'set');

    // Attempt 1: network error -> stores fallback Default quality, does NOT mark seen
    sniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(40);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const afterFailure = await mediaStore.getTabMedia(1);
    expect(afterFailure).toHaveLength(1);
    expect(afterFailure[0]?.qualities[0]?.label).toBe('Default');

    // Attempt 2: network recovers -> retries fetch, upgrades qualities, marks seen
    sniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(40);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const afterRecovery = await mediaStore.getTabMedia(1);
    expect(afterRecovery[0]?.qualities).toHaveLength(2);
    const writesAfterRecovery = sessionSetSpy.mock.calls.length;

    // Attempt 3+: already seen -> no fetch and no storage write
    sniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(40);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sessionSetSpy).toHaveBeenCalledTimes(writesAfterRecovery);
  });

  it('allows a single manifest fetch to upgrade DOM, Unknown Video, or fallback-only items then skips duplicates', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const hlsUrl = 'https://cdn.example.com/upgrade/master.m3u8';
    const domItem: MediaItem = {
      id: 'dom_upgrade_1',
      tabId: 1,
      kind: 'hls',
      url: hlsUrl,
      title: 'Unknown Video',
      pageUrl: 'https://university.edu/course/1',
      qualities: [{ id: 'q0', label: 'Default', ref: hlsUrl }],
      audioTracks: [],
      subtitles: [],
      source: 'dom',
      hasVideo: true,
      hasAudio: true,
      detectedAt: 1000,
    };
    await mediaStore.addMediaItem(domItem);

    const fetchMock = vi.fn(async () => new Response(SAMPLE_HLS_MASTER, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const sessionSetSpy = vi.spyOn(chrome.storage.session, 'set');
    sessionSetSpy.mockClear();

    // First network hit upgrades metadata and persists once
    sniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(40);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionSetSpy).toHaveBeenCalledTimes(1);
    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('CS101 Lecture 03');
    expect(items[0]?.qualities).toHaveLength(2);

    // Subsequent polls skip both fetch and storage writes
    for (let i = 0; i < 10; i++) {
      sniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    }
    await flushAsync(40);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionSetSpy).toHaveBeenCalledTimes(1);
  });

  it('does not suppress distinct stream URLs or rotated query tokens on the same tab', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const tokenA = 'a'.repeat(32);
    const tokenB = 'b'.repeat(32);
    const urlA = `https://cdn.example.com/stream/master.m3u8?token=${tokenA}`;
    const urlB = `https://cdn.example.com/stream/master.m3u8?token=${tokenB}`;
    const distinctUrl = 'https://cdn.example.com/other/master.m3u8';

    const fetchMock = vi.fn(async () => new Response(SAMPLE_HLS_MASTER, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    sniffer.onBeforeRequest({ tabId: 1, url: urlA } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    // Repeat exact urlA -> skipped
    sniffer.onBeforeRequest({ tabId: 1, url: urlA } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Rotated query token -> must NOT be suppressed
    sniffer.onBeforeRequest({ tabId: 1, url: urlB } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Distinct stream URL -> must NOT be suppressed
    sniffer.onBeforeRequest({ tabId: 1, url: distinctUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(2);
    expect(items.some((item) => item.url === urlB)).toBe(true);
    expect(items.some((item) => item.url === distinctUrl)).toBe(true);
  });

  it('clears the per-tab seen-URL cache on tab loading navigation, tab removal, and refresh message', async () => {
    await mediaStore.clearTabMedia(1);
    singletonSniffer.clearTabState(1);

    const hlsUrl = 'https://cdn.example.com/reload/master.m3u8';
    const fetchMock = vi.fn(async () => new Response(SAMPLE_HLS_MASTER, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    // Initial detection
    singletonSniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Duplicate before clear -> skipped
    singletonSniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 1. Tab navigation (status: 'loading') clears seen cache
    await singletonSniffer.onTabUpdated(1, { status: 'loading' }, {
      url: 'https://university.edu/page2',
    } as chrome.tabs.Tab);
    singletonSniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 2. Tab removal clears seen cache
    await singletonSniffer.onTabRemoved(1);
    singletonSniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // 3. Background 'refresh' message clears seen cache
    (chrome.runtime as unknown as { id: string }).id = 'viddock-test-id';
    const trustedSender = {
      id: 'viddock-test-id',
      url: chrome.runtime.getURL('popup/index.html'),
    } as chrome.runtime.MessageSender;
    await new Promise<void>((resolve) => {
      handleRuntimeMessage({ type: 'refresh', tabId: 1 }, trustedSender, () => resolve());
    });

    singletonSniffer.onBeforeRequest({ tabId: 1, url: hlsUrl } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await flushAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('parses total byte size from valid Content-Range headers and rejects unknown or invalid totals', () => {
    expect(parseContentRangeTotal('bytes 0-65535/52428800')).toBe(52428800);
    expect(parseContentRangeTotal('bytes */52428800')).toBe(52428800);
    expect(parseContentRangeTotal('  BYTES 0-0/1048576  ')).toBe(1048576);

    expect(parseContentRangeTotal('bytes 0-65535/*')).toBeUndefined();
    expect(parseContentRangeTotal('bytes 0-65535/0')).toBeUndefined();
    expect(parseContentRangeTotal('bytes 0-65535/-100')).toBeUndefined();
    expect(parseContentRangeTotal(`bytes 0-0/${'9'.repeat(400)}`)).toBeUndefined();
    expect(parseContentRangeTotal('items 0-10/100')).toBeUndefined();
    expect(parseContentRangeTotal('')).toBeUndefined();
    expect(parseContentRangeTotal(null)).toBeUndefined();
    expect(parseContentRangeTotal(undefined)).toBeUndefined();
  });

  it('Case A: uses Content-Range total on HTTP 206 responses instead of partial Content-Length', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await sniffer.onHeadersReceived({
      tabId: 1,
      statusCode: 206,
      url: 'https://cdn.example.com/videos/lecture_206.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '65536' },
        { name: 'Content-Range', value: 'bytes 0-65535/52428800' },
      ],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect(items[0]?.url).toBe('https://cdn.example.com/videos/lecture_206.mp4');
    expect(items[0]?.sizeBytes).toBe(52428800);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('Case B: resolves total size from Content-Range on Range: bytes=0-0 probe when HEAD returns 405', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') {
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { 'content-length': '18' },
        });
      }
      return new Response('x', {
        status: 206,
        headers: {
          'content-length': '1',
          'content-range': 'bytes 0-0/52428800',
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await sniffer.onHeadersReceived({
      tabId: 1,
      statusCode: 200,
      url: 'https://cdn.example.com/videos/streamed_no_cl.mp4',
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect(items[0]?.url).toBe('https://cdn.example.com/videos/streamed_no_cl.mp4');
    expect(items[0]?.sizeBytes).toBe(52428800);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('Case C: retains HTTP 206 media best-effort when Content-Range total is unknown (*)', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') {
        return new Response(null, { status: 405, headers: { 'content-length': '64' } });
      }
      return new Response('x', {
        status: 206,
        headers: {
          'content-length': '1',
          'content-range': 'bytes 0-0/*',
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await sniffer.onHeadersReceived({
      tabId: 1,
      statusCode: 206,
      url: 'https://cdn.example.com/videos/unknown_total_206.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '65536' },
        { name: 'Content-Range', value: 'bytes 0-65535/*' },
      ],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect(items[0]?.url).toBe('https://cdn.example.com/videos/unknown_total_206.mp4');
    expect(items[0]?.sizeBytes).toBe(0);
  });

  it('Case D: still filters small complete HTTP 200 direct files below minDirectBytes', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    await sniffer.onHeadersReceived({
      tabId: 1,
      statusCode: 200,
      url: 'https://cdn.example.com/videos/small_complete_200.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '50000' },
      ],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(0);
  });

  it('uses Content-Length on Range: bytes=0-0 probe when server ignores Range and responds with HTTP 200', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') {
        return new Response(null, { status: 405 });
      }
      return new Response(null, {
        status: 200,
        headers: { 'content-length': '10485760' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await sniffer.onHeadersReceived({
      tabId: 1,
      statusCode: 200,
      url: 'https://cdn.example.com/videos/range_ignored_200.mp4',
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect(items[0]?.sizeBytes).toBe(10485760);
  });
});
