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

describe('MediaSniffer HLS Multi-Stream & Child Rendition Matching Tests', () => {
  const CAMERA_MASTER_URL = 'https://cdn.example.com/lecture/camera/master.m3u8';
  const CAMERA_VIDEO_720_URL = 'https://cdn.example.com/lecture/camera/video_720p.m3u8';
  const CAMERA_AUDIO_EN_URL = 'https://cdn.example.com/lecture/camera/audio_en.m3u8';
  const SLIDES_MEDIA_URL = 'https://cdn.example.com/lecture/slides/playlist.m3u8';
  const DECOUPLED_AUDIO_URL = 'https://cdn.example.com/lecture/audio/stream.m3u8';

  const CAMERA_MASTER_MANIFEST = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio_en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"',
    'video_720p.m3u8',
  ].join('\n');

  const VIDEO_MEDIA_MANIFEST = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXTINF:6.0,',
    'seg_000.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const AUDIO_MEDIA_MANIFEST = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:6',
    '#EXTINF:6.0,',
    'seg_000.aac',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const sendHlsHeaders = (sniffer: MediaSniffer, url: string, tabId = 1) =>
    sniffer.onHeadersReceived({
      tabId,
      statusCode: 200,
      url,
      responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

  beforeEach(() => {
    setupChromeMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('suppresses child video and audio renditions while retaining independent slide and audio media playlists', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const manifests = new Map<string, string>([
      [CAMERA_MASTER_URL, CAMERA_MASTER_MANIFEST],
      [CAMERA_VIDEO_720_URL, VIDEO_MEDIA_MANIFEST],
      [CAMERA_AUDIO_EN_URL, AUDIO_MEDIA_MANIFEST],
      [SLIDES_MEDIA_URL, VIDEO_MEDIA_MANIFEST],
      [DECOUPLED_AUDIO_URL, AUDIO_MEDIA_MANIFEST],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = manifests.get(url);
        if (!body) return new Response('Not Found', { status: 404 });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      }),
    );

    await sendHlsHeaders(sniffer, CAMERA_MASTER_URL);
    await sendHlsHeaders(sniffer, CAMERA_VIDEO_720_URL);
    await sendHlsHeaders(sniffer, CAMERA_AUDIO_EN_URL);
    await sendHlsHeaders(sniffer, SLIDES_MEDIA_URL);
    await sendHlsHeaders(sniffer, DECOUPLED_AUDIO_URL);

    const items = await mediaStore.getTabMedia(1);
    const urls = items.map((i) => i.url);
    expect(urls).toEqual(expect.arrayContaining([CAMERA_MASTER_URL, SLIDES_MEDIA_URL, DECOUPLED_AUDIO_URL]));
    expect(urls).toHaveLength(3);
    expect(urls).not.toContain(CAMERA_VIDEO_720_URL);
    expect(urls).not.toContain(CAMERA_AUDIO_EN_URL);
  });

  it('matches child renditions using token-normalized dedupeKey across signed query parameters', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const masterUrl = 'https://cdn.example.com/lecture/camera/master.m3u8?token=master1&exp=1700000000';
    const childVideoIncoming = 'https://cdn.example.com/lecture/camera/video_720p.m3u8?token=fresh_vid&exp=1700009999';
    const childAudioIncoming = 'https://cdn.example.com/lecture/camera/audio_en.m3u8?token=fresh_aud&exp=1700009999';
    const independentStream = 'https://cdn.example.com/lecture/camera/video_720p.m3u8?stream=slides&token=fresh_slides';

    const signedMasterManifest = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio_en.m3u8?token=old_aud&exp=1700000001"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"',
      'video_720p.m3u8?token=old_vid&exp=1700000001',
    ].join('\n');

    const manifests = new Map<string, string>([
      [masterUrl, signedMasterManifest],
      [childVideoIncoming, VIDEO_MEDIA_MANIFEST],
      [childAudioIncoming, AUDIO_MEDIA_MANIFEST],
      [independentStream, VIDEO_MEDIA_MANIFEST],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = manifests.get(url);
        if (!body) return new Response('Not Found', { status: 404 });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      }),
    );

    await sendHlsHeaders(sniffer, masterUrl);
    await sendHlsHeaders(sniffer, childVideoIncoming);
    await sendHlsHeaders(sniffer, childAudioIncoming);
    await sendHlsHeaders(sniffer, independentStream);

    const items = await mediaStore.getTabMedia(1);
    const urls = items.map((i) => i.url);
    expect(urls).toEqual(expect.arrayContaining([masterUrl, independentStream]));
    expect(urls).toHaveLength(2);
    expect(urls).not.toContain(childVideoIncoming);
    expect(urls).not.toContain(childAudioIncoming);
  });

  it('cleans up only owned child renditions and preserves independent streams in reverse arrival order', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    const manifests = new Map<string, string>([
      [CAMERA_MASTER_URL, CAMERA_MASTER_MANIFEST],
      [CAMERA_VIDEO_720_URL, VIDEO_MEDIA_MANIFEST],
      [CAMERA_AUDIO_EN_URL, AUDIO_MEDIA_MANIFEST],
      [SLIDES_MEDIA_URL, VIDEO_MEDIA_MANIFEST],
      [DECOUPLED_AUDIO_URL, AUDIO_MEDIA_MANIFEST],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = manifests.get(url);
        if (!body) return new Response('Not Found', { status: 404 });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      }),
    );

    // Media playlists arrive before the camera master
    await sendHlsHeaders(sniffer, CAMERA_VIDEO_720_URL);
    await sendHlsHeaders(sniffer, CAMERA_AUDIO_EN_URL);
    await sendHlsHeaders(sniffer, SLIDES_MEDIA_URL);
    await sendHlsHeaders(sniffer, DECOUPLED_AUDIO_URL);

    expect((await mediaStore.getTabMedia(1)).map((i) => i.url)).toHaveLength(4);

    // Camera master arrives last and removes only its own child renditions
    await sendHlsHeaders(sniffer, CAMERA_MASTER_URL);

    const items = await mediaStore.getTabMedia(1);
    const urls = items.map((i) => i.url);
    expect(urls).toEqual(expect.arrayContaining([CAMERA_MASTER_URL, SLIDES_MEDIA_URL, DECOUPLED_AUDIO_URL]));
    expect(urls).toHaveLength(3);
    expect(urls).not.toContain(CAMERA_VIDEO_720_URL);
    expect(urls).not.toContain(CAMERA_AUDIO_EN_URL);
  });

  it('does not suppress incoming media playlists when an earlier master fetch failed and stored only a fallback item', async () => {
    const sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);

    let masterShouldFail = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === CAMERA_MASTER_URL) {
          if (masterShouldFail) throw new Error('network timeout');
          return new Response(CAMERA_MASTER_MANIFEST, {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          });
        }
        if (url === CAMERA_VIDEO_720_URL || url === SLIDES_MEDIA_URL) {
          return new Response(VIDEO_MEDIA_MANIFEST, {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }),
    );

    // Master fetch fails -> fallback item stored with only self ref
    await sendHlsHeaders(sniffer, CAMERA_MASTER_URL);
    await sendHlsHeaders(sniffer, CAMERA_VIDEO_720_URL);
    await sendHlsHeaders(sniffer, SLIDES_MEDIA_URL);

    let urls = (await mediaStore.getTabMedia(1)).map((i) => i.url);
    expect(urls).toEqual(expect.arrayContaining([CAMERA_MASTER_URL, CAMERA_VIDEO_720_URL, SLIDES_MEDIA_URL]));
    expect(urls).toHaveLength(3);

    // Later successful master fetch cleans up the child rendition while keeping slides
    masterShouldFail = false;
    await sendHlsHeaders(sniffer, CAMERA_MASTER_URL);

    urls = (await mediaStore.getTabMedia(1)).map((i) => i.url);
    expect(urls).toEqual(expect.arrayContaining([CAMERA_MASTER_URL, SLIDES_MEDIA_URL]));
    expect(urls).toHaveLength(2);
    expect(urls).not.toContain(CAMERA_VIDEO_720_URL);
  });
});
