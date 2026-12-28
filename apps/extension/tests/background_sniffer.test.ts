import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
} from '../src/background/sniffer.ts';
import { setupChromeMock } from './mocks/chrome.ts';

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

  it('keeps an unrelated standalone HLS media playlist when another HLS master exists on the tab', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(12);

    const heroMaster = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720', '720p.m3u8'].join('\n');
    const standaloneMedia = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6.0,',
      'seg-001.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('hero-master.m3u8')) return new Response(heroMaster, { status: 200 });
        if (url.includes('lecture-standalone.m3u8')) return new Response(standaloneMedia, { status: 200 });
        return new Response('', { status: 404 });
      }),
    );

    sniffer.onBeforeRequest({
      tabId: 12,
      url: 'https://hero.cdn.example.com/hero-master.m3u8',
    } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await new Promise((r) => setTimeout(r, 50));

    sniffer.onBeforeRequest({
      tabId: 12,
      url: 'https://lectures.uni.edu/lecture-standalone.m3u8',
    } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await new Promise((r) => setTimeout(r, 50));

    const items = await mediaStore.getTabMedia(12);
    expect(items).toHaveLength(2);
    expect(items.map((item) => item.url)).toEqual(
      expect.arrayContaining([
        'https://hero.cdn.example.com/hero-master.m3u8',
        'https://lectures.uni.edu/lecture-standalone.m3u8',
      ]),
    );
  });

  it('suppresses referenced variant, audio, and subtitle playlists even with rotated volatile query params', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(13);

    const masterPlaylist = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio-en.m3u8?token=old-audio&expires=1700000000"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English CC",LANGUAGE="en",URI="subs-en.m3u8?sig=old-sub"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="audio",SUBTITLES="subs"',
      '720p.m3u8?token=old-video&expires=1700000000',
    ].join('\n');
    const mediaPlaylist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6.0,',
      'seg-001.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('hero-master.m3u8')) return new Response(masterPlaylist, { status: 200 });
        return new Response(mediaPlaylist, { status: 200 });
      }),
    );

    sniffer.onBeforeRequest({
      tabId: 13,
      url: 'https://hero.cdn.example.com/hero-master.m3u8?token=master-1',
    } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await new Promise((r) => setTimeout(r, 50));

    // Variant, audio rendition, and subtitle playlist arrive with rotated volatile query params.
    for (const childUrl of [
      'https://hero.cdn.example.com/720p.m3u8?token=new-video&expires=1800000000',
      'https://hero.cdn.example.com/audio-en.m3u8?token=new-audio&expires=1800000000',
      'https://hero.cdn.example.com/subs-en.m3u8?sig=new-sub',
    ]) {
      sniffer.onBeforeRequest({
        tabId: 13,
        url: childUrl,
      } as unknown as chrome.webRequest.WebRequestBodyDetails);
      await new Promise((r) => setTimeout(r, 50));
    }

    const items = await mediaStore.getTabMedia(13);
    expect(items).toHaveLength(1);
    expect(items[0]?.url).toBe('https://hero.cdn.example.com/hero-master.m3u8?token=master-1');
  });

  it('evicts only referenced variant, audio, and subtitle children when the master arrives later', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(14);

    const masterPlaylist = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio-en.m3u8?token=master-audio"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English CC",LANGUAGE="en",URI="subs-en.m3u8?sig=master-sub"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="audio",SUBTITLES="subs"',
      '720p.m3u8?token=master-video',
    ].join('\n');
    const mediaPlaylist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6.0,',
      'seg-001.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('hero-master.m3u8')) return new Response(masterPlaylist, { status: 200 });
        return new Response(mediaPlaylist, { status: 200 });
      }),
    );

    // Child playlists + unrelated standalone playlist arrive before the master.
    for (const url of [
      'https://hero.cdn.example.com/720p.m3u8?token=early-video',
      'https://hero.cdn.example.com/audio-en.m3u8?token=early-audio',
      'https://hero.cdn.example.com/subs-en.m3u8?sig=early-sub',
      'https://lectures.uni.edu/lecture-standalone.m3u8',
    ]) {
      sniffer.onBeforeRequest({
        tabId: 14,
        url,
      } as unknown as chrome.webRequest.WebRequestBodyDetails);
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(await mediaStore.getTabMedia(14)).toHaveLength(4);

    sniffer.onBeforeRequest({
      tabId: 14,
      url: 'https://hero.cdn.example.com/hero-master.m3u8',
    } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await new Promise((r) => setTimeout(r, 50));

    const items = await mediaStore.getTabMedia(14);
    expect(items).toHaveLength(2);
    expect(items.map((item) => item.url)).toEqual(
      expect.arrayContaining([
        'https://hero.cdn.example.com/hero-master.m3u8',
        'https://lectures.uni.edu/lecture-standalone.m3u8',
      ]),
    );
  });

  it('does not suppress unrelated media playlists when a master fetch fails and falls back to Default', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(15);

    const standaloneMedia = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:6.0,',
      'seg-001.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('hero-master.m3u8')) throw new Error('network timeout');
        return new Response(standaloneMedia, { status: 200 });
      }),
    );

    sniffer.onBeforeRequest({
      tabId: 15,
      url: 'https://hero.cdn.example.com/hero-master.m3u8',
    } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await new Promise((r) => setTimeout(r, 50));

    sniffer.onBeforeRequest({
      tabId: 15,
      url: 'https://lectures.uni.edu/lecture-standalone.m3u8',
    } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await new Promise((r) => setTimeout(r, 50));

    const items = await mediaStore.getTabMedia(15);
    expect(items).toHaveLength(2);
    expect(items.map((item) => item.url)).toEqual(
      expect.arrayContaining([
        'https://hero.cdn.example.com/hero-master.m3u8',
        'https://lectures.uni.edu/lecture-standalone.m3u8',
      ]),
    );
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
