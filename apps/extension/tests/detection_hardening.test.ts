import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaDetectedReport, MediaItem } from '@viddock/shared';
import { DEFAULT_SETTINGS, dedupeKey } from '@viddock/shared';
import {
  deterministicHash,
  isSafeMediaId,
  legacyDedupeKey,
  mediaStore,
  normalizeRouteUrl,
  TabMediaStore,
  type StoredMediaItem,
} from '../src/background/media_store.ts';
import {
  ManifestTooLargeError,
  MAX_MANIFEST_BYTES,
  MediaSniffer,
  readManifestText,
} from '../src/background/sniffer.ts';
import { taskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

function makeItem(overrides: Partial<StoredMediaItem> & Pick<MediaItem, 'tabId' | 'url'>): StoredMediaItem {
  return {
    id: '',
    kind: 'direct',
    title: 'Test Video',
    pageUrl: 'https://site.example/watch',
    qualities: [],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: 1000,
    ...overrides,
  };
}

function waitForAsync(ms = 40): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function oversizedStream(bytes = MAX_MANIFEST_BYTES + 4096): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes) {
        controller.close();
        return;
      }
      const chunk = new Uint8Array(Math.min(512 * 1024, bytes - sent));
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
}

function oversizedResponse(bytes = MAX_MANIFEST_BYTES + 4096): Response {
  return new Response(oversizedStream(bytes), { status: 200 });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await waitForAsync(10);
  }
}

describe('Media detection hardening - TabMediaStore', () => {
  let store: TabMediaStore;
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    mockEnv = setupChromeMock();
    store = new TabMediaStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('rejects a stale add that was in flight when clearTabMedia ran (no resurrection)', async () => {
    let resolveGet: ((value: Record<string, unknown>) => void) | undefined;
    const getSpy = vi.spyOn(mockEnv.sessionStorage, 'get').mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveGet = resolve;
        }),
    );

    const addPromise = store.addMediaItem(
      makeItem({ tabId: 1, url: 'https://cdn.example.com/stale.mp4', id: 'stale-item' }),
    );
    await waitForAsync(0);
    expect(getSpy).toHaveBeenCalled();

    const clearPromise = store.clearTabMedia(1);
    resolveGet?.({ media_tab_1: [] });

    expect(await addPromise).toBe(false);
    await clearPromise;

    expect(await store.getTabMedia(1)).toEqual([]);
  });

  it('applies an add issued during a clear after the clear deterministically', async () => {
    let resolveRemove: (() => void) | undefined;
    vi.spyOn(mockEnv.sessionStorage, 'remove').mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRemove = resolve;
        }),
    );

    const clearPromise = store.clearTabMedia(2);
    const addPromise = store.addMediaItem(
      makeItem({ tabId: 2, url: 'https://cdn.example.com/after-clear.mp4', id: 'after-item' }),
    );
    await waitForAsync(0);
    resolveRemove?.();

    await clearPromise;
    expect(await addPromise).toBe(true);
    const items = await store.getTabMedia(2);
    expect(items.map((item) => item.id)).toEqual(['after-item']);
  });

  it('refreshes URL, quality/audio refs, detectedAt and rich metadata on merge', async () => {
    const oldToken = 'a'.repeat(64);
    const newToken = 'b'.repeat(64);
    const oldUrl = `https://cdn.example.com/stream.m3u8?token=${oldToken}`;
    const newUrl = `https://cdn.example.com/stream.m3u8?token=${newToken}`;

    const first = makeItem({
      tabId: 3,
      url: oldUrl,
      id: 'merge-item',
      kind: 'hls',
      title: 'Unknown Video',
      qualities: [{ id: 'q0', label: 'Original', ref: oldUrl }],
      audioTracks: [{ id: 'a0', label: 'English', ref: oldUrl }],
      detectedAt: 1000,
    });
    await store.addMediaItem(first);

    const second = makeItem({
      tabId: 3,
      url: newUrl,
      id: 'merge-item-2',
      kind: 'hls',
      title: 'Calculus Lecture',
      durationSec: 3600,
      sizeBytes: 52428800,
      mimeType: 'application/vnd.apple.mpegurl',
      thumbnail: 'https://cdn.example.com/poster.jpg',
      unsupportedReason: 'DRM-protected stream (EME / Widevine / PlayReady)',
      qualities: [{ id: 'q0', label: 'Original', ref: newUrl }],
      audioTracks: [{ id: 'a0', label: 'English', ref: newUrl }],
      detectedAt: 2000,
    });
    expect(await store.addMediaItem(second)).toBe(false);

    const [merged] = await store.getTabMedia(3);
    expect(merged!.url).toBe(newUrl);
    expect(merged!.qualities[0]!.ref).toBe(newUrl);
    expect(merged!.audioTracks[0]!.ref).toBe(newUrl);
    expect(merged!.detectedAt).toBe(2000);
    expect(merged!.title).toBe('Calculus Lecture');
    expect(merged!.durationSec).toBe(3600);
    expect(merged!.sizeBytes).toBe(52428800);
    expect(merged!.mimeType).toBe('application/vnd.apple.mpegurl');
    expect(merged!.thumbnail).toBe('https://cdn.example.com/poster.jpg');
    expect(merged!.unsupportedReason).toContain('DRM-protected');
  });

  it('broadcasts clear + repopulate when a manifest removes a phantom blob card', async () => {
    const clearSpy = vi.spyOn(taskCoordinator, 'broadcastMediaClear').mockImplementation(() => {});
    const updateSpy = vi.spyOn(taskCoordinator, 'broadcastMediaUpdate').mockImplementation(() => {});

    await store.addMediaItem(
      makeItem({
        tabId: 4,
        url: 'blob:https://site.example/1111-2222',
        id: 'blob-item',
        source: 'dom',
        unsupportedReason: 'In-memory blob stream (intercepted manifests preferred)',
      }),
    );
    clearSpy.mockClear();
    updateSpy.mockClear();

    const manifest = makeItem({
      tabId: 4,
      url: 'https://cdn.example.com/master.m3u8',
      id: 'master-item',
      kind: 'hls',
      title: 'Real Stream',
    });
    await store.addMediaItem(manifest);

    expect(clearSpy).toHaveBeenCalledWith(4);
    const updatedUrls = updateSpy.mock.calls.map((call) => (call[1] as MediaItem).url);
    expect(updatedUrls).toContain('https://cdn.example.com/master.m3u8');
    expect(updatedUrls).not.toContain('blob:https://site.example/1111-2222');

    const items = await store.getTabMedia(4);
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('master-item');
  });

  it('persists frameId from reports and prunes items with no pageUrl on navigation', async () => {
    const subframeItem = makeItem({
      tabId: 5,
      url: 'https://cdn.example.com/frame.mp4',
      id: 'frame-item',
      pageUrl: '',
      frameId: 7,
    });
    const topItem = makeItem({
      tabId: 5,
      url: 'https://cdn.example.com/top.mp4',
      id: 'top-item',
      pageUrl: 'https://site.example/watch',
      frameId: 0,
    });
    await store.addMediaItem(subframeItem);
    await store.addMediaItem(topItem);

    const beforePrune = await store.getTabMedia(5);
    expect(beforePrune.map((item) => item.id).sort()).toEqual(['frame-item', 'top-item']);
    expect((beforePrune.find((item) => item.id === 'frame-item') as StoredMediaItem).frameId).toBe(7);

    await store.addMediaItem(
      makeItem({ tabId: 6, url: 'https://cdn.example.com/framed.mp4', id: 'framed-item', frameId: 9 }),
    );
    const framed = await store.getItemById('framed-item');
    expect((framed as StoredMediaItem).frameId).toBe(9);

    await store.pruneStaleRouteMedia(5, 'https://site.example/watch');
    expect((await store.getTabMedia(5)).map((item) => item.id)).toEqual(['top-item']);
  });

  it('treats hash-only SPA mutations as the same route while query changes still prune', async () => {
    await store.addMediaItem(
      makeItem({
        tabId: 8,
        url: 'https://cdn.example.com/a.mp4',
        id: 'route-a',
        pageUrl: 'https://site.example/watch?id=1#chapter-1',
      }),
    );
    await store.addMediaItem(
      makeItem({
        tabId: 8,
        url: 'https://cdn.example.com/b.mp4',
        id: 'route-b',
        pageUrl: 'https://site.example/watch?id=1#chapter-2',
      }),
    );

    expect(normalizeRouteUrl('https://site.example/watch?id=1&utm_source=x#chapter-2')).toBe(
      normalizeRouteUrl('https://site.example/watch?utm_medium=y&id=1#chapter-2'),
    );

    // RECON-B-4: anchor navigation inside the same document is not a route change.
    await store.pruneStaleRouteMedia(8, 'https://site.example/watch?id=1#chapter-2');
    expect((await store.getTabMedia(8)).map((item) => item.id)).toEqual(['route-a', 'route-b']);

    // A real query change is still a route change and prunes the old items.
    await store.pruneStaleRouteMedia(8, 'https://site.example/watch?id=2#chapter-2');
    expect(await store.getTabMedia(8)).toHaveLength(0);
  });

  it('keeps same-path query-only SPA navigations while pruning old paths and cross-origin subframes', async () => {
    await store.addMediaItem(
      makeItem({
        tabId: 9,
        url: 'https://cdn.portal.edu/streams/new.m3u8',
        id: 'spa-new-route',
        kind: 'hls',
        pageUrl: 'https://portal.edu/watch/video-new?t=10',
      }),
    );
    await store.addMediaItem(
      makeItem({
        tabId: 9,
        url: 'https://cdn.portal.edu/streams/old.m3u8',
        id: 'spa-old-route',
        kind: 'hls',
        pageUrl: 'https://portal.edu/watch/video-old',
      }),
    );
    await store.addMediaItem(
      makeItem({
        tabId: 9,
        url: 'https://mediasite.external-university.org/streams/embed.mp4',
        id: 'spa-cross-origin-frame',
        pageUrl: 'https://mediasite.external-university.org/Mediasite/Play/abc123',
        frameId: 42,
      }),
    );

    await store.pruneStaleRouteMedia(9, 'https://portal.edu/watch/video-new?t=30');

    const remaining = await store.getTabMedia(9);
    expect(remaining.map((item) => item.id)).toEqual(['spa-new-route']);
  });

  it('migrates legacy deterministic ids without duplicating persisted items', async () => {
    const oldUrl = 'https://cdn.example.com/video.mp4?t=120&utm_source=old';
    const oldItem = makeItem({
      tabId: 7,
      url: oldUrl,
      id: `media_${deterministicHash(legacyDedupeKey(oldUrl))}`,
      title: 'Web Video',
    });
    await mockEnv.sessionStorage.set({ media_tab_7: [oldItem] });

    const migrated = await store.getTabMedia(7);
    // RECON-B-3: ids are tab-scoped now, so persisted tab-agnostic ids are re-keyed with the tab id.
    const expectedId = `media_${deterministicHash(`7:${dedupeKey(oldUrl)}`)}`;
    expect(migrated).toHaveLength(1);
    expect(migrated[0]!.id).toBe(expectedId);

    const fresh = makeItem({
      tabId: 7,
      url: 'https://cdn.example.com/video.mp4?t=120&utm_source=new',
      id: `media_${deterministicHash(`7:${dedupeKey('https://cdn.example.com/video.mp4?t=120')}`)}`,
      title: 'Fresh Detection',
      detectedAt: 2000,
    });
    expect(await store.addMediaItem(fresh)).toBe(false);

    const items = await store.getTabMedia(7);
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe(expectedId);
    expect(items[0]!.title).toBe('Fresh Detection');
  });
});

describe('Media detection hardening - MediaSniffer', () => {
  let sniffer: MediaSniffer;

  const hlsMaster = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p.m3u8`;
  const hlsMedia = `#EXTM3U
#EXT-X-TARGETDURATION:5
#EXTINF:5,
segment1.ts
#EXT-X-ENDLIST`;

  beforeEach(async () => {
    setupChromeMock();
    sniffer = new MediaSniffer();
    await mediaStore.clearTabMedia(1);
    await mediaStore.clearTabMedia(2);
    await mediaStore.clearTabMedia(5);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('never adds direct media from onBeforeRequest', async () => {
    const addSpy = vi.spyOn(mediaStore, 'addMediaItem');

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/premature.mp4',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync(20);

    expect(addSpy).not.toHaveBeenCalled();
    expect(await mediaStore.getTabMedia(1)).toEqual([]);
  });

  it('suppresses a media playlist when a master HLS item already exists', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        return new Response(url.includes('master.m3u8') ? hlsMaster : hlsMedia, { status: 200 });
      }),
    );

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/master.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync();

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/720p.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync();

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect(items[0]!.url).toBe('https://cdn.example.com/master.m3u8');
  });

  it('evicts an existing child playlist when its master arrives', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        return new Response(url.includes('master.m3u8') ? hlsMaster : hlsMedia, { status: 200 });
      }),
    );

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/720p.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync();
    expect((await mediaStore.getTabMedia(1)).map((item) => item.url)).toEqual(['https://cdn.example.com/720p.m3u8']);

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/master.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync();

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect(items[0]!.url).toBe('https://cdn.example.com/master.m3u8');
  });

  it('rejects init/chunk fragments with direct evidence but allows a legitimate numbered mp4', async () => {
    const rejectedUrls = [
      'https://cdn.example.com/init.mp4',
      'https://cdn.example.com/chunk-1.mp4',
      'https://cdn.example.com/seg-2.mp4',
      'https://cdn.example.com/stream.m4s',
    ];

    for (const url of rejectedUrls) {
      await sniffer.onHeadersReceived({
        tabId: 1,
        url,
        responseHeaders: [
          { name: 'Content-Type', value: 'video/mp4' },
          { name: 'Content-Length', value: '10485760' },
        ],
      } as chrome.webRequest.WebResponseHeadersDetails);
    }
    // RECON-B-7: a large video/mp4 response at a numbered filename is standalone media, not a fragment.
    await sniffer.onHeadersReceived({
      tabId: 1,
      url: 'https://cdn.example.com/123.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '10485760' },
      ],
    } as chrome.webRequest.WebResponseHeadersDetails);
    await waitForAsync();

    expect((await mediaStore.getTabMedia(1)).map((item) => item.url)).toEqual(['https://cdn.example.com/123.mp4']);
  });

  it('uses settings.minDirectBytes for direct media discovered via headers', async () => {
    vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue({ ...DEFAULT_SETTINGS, minDirectBytes: 1024 });

    await sniffer.onHeadersReceived({
      tabId: 1,
      url: 'https://cdn.example.com/small.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '500' },
      ],
    } as chrome.webRequest.WebResponseHeadersDetails);
    await sniffer.onHeadersReceived({
      tabId: 1,
      url: 'https://cdn.example.com/large.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '4096' },
      ],
    } as chrome.webRequest.WebResponseHeadersDetails);
    await waitForAsync();

    const items = await mediaStore.getTabMedia(1);
    expect(items.some((item) => item.url.includes('small.mp4'))).toBe(false);
    expect(items.some((item) => item.url.includes('large.mp4'))).toBe(true);
  });

  it('keeps in-flight detection per tab so the same stream is detected in both tabs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(hlsMaster, { status: 200 })),
    );

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/shared-master.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    sniffer.onBeforeRequest({
      tabId: 2,
      url: 'https://cdn.example.com/shared-master.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync();

    expect((await mediaStore.getTabMedia(1)).some((item) => item.url.includes('shared-master.m3u8'))).toBe(true);
    expect((await mediaStore.getTabMedia(2)).some((item) => item.url.includes('shared-master.m3u8'))).toBe(true);
  });

  it('skips non-ok manifests instead of creating a normal-looking Default quality item', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Forbidden', { status: 403 })),
    );

    await sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/forbidden.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync();

    expect(await mediaStore.getTabMedia(1)).toEqual([]);
  });

  it('keeps timed-out manifests downloadable and always clears the in-flight entry', async () => {
    vi.useFakeTimers();
    const addSpy = vi.spyOn(mediaStore, 'addMediaItem').mockResolvedValue(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          }),
      ),
    );

    sniffer.onBeforeRequest({
      tabId: 5,
      url: 'https://cdn.example.com/slow.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await vi.advanceTimersByTimeAsync(10000);

    expect(addSpy).toHaveBeenCalledTimes(1);
    const item = addSpy.mock.calls[0]![0] as MediaItem;
    expect(item.kind).toBe('hls');
    expect(item.qualities[0]!.label).toBe('Default');
    expect(item.unsupportedReason).toBeUndefined();

    // A second detection proves the in-flight key was removed in the finally block.
    sniffer.onBeforeRequest({
      tabId: 5,
      url: 'https://cdn.example.com/slow.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await vi.advanceTimersByTimeAsync(10000);
    expect(addSpy).toHaveBeenCalledTimes(2);
  });

  it('replays GetPlayerOptions as a credentialed GET without page-controlled body data', async () => {
    const payload = {
      Presentation: {
        Id: 'pres_post',
        Title: 'POST Player Options',
        Duration: 60000,
        Streams: [
          {
            StreamType: 0,
            VideoUrls: [{ Location: 'https://cdn.example.com/direct/video.mp4', MimeType: 'video/mp4' }],
          },
        ],
      },
    };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      expect(init?.body).toBeUndefined();
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://lecture.example.edu/PlayerService.svc/json/GetPlayerOptions',
      method: 'GET',
    } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const items = await mediaStore.getTabMedia(1);
    expect(items.some((item) => item.source === 'mediasite' && item.groupId === 'pres_post')).toBe(true);
  });

  it('marks an unverified derived HLS URL instead of claiming it is available', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not found', { status: 404 })),
    );

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/abc',
      payload: {
        Presentation: {
          Id: 'pres_smooth',
          Title: 'Smooth Presentation',
          Streams: [
            {
              StreamType: 0,
              VideoUrls: [
                { Location: 'https://lecture.example.edu/video.ism/manifest', MimeType: 'application/vnd.ms-sstr+xml' },
              ],
            },
          ],
        },
      },
    });

    const items = await mediaStore.getTabMedia(1);
    const item = items.find((candidate) => candidate.groupId === 'pres_smooth');
    expect(item).toBeDefined();
    expect(item!.url).toContain('format=m3u8-aapl');
    expect(item!.unsupportedReason).toContain('could not be verified');
  });

  it('falls back from Smooth Streaming at urls[0] to native HLS at urls[1] and extracts real qualities and subtitles', async () => {
    const msHlsMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Manifest CC",LANGUAGE="en",URI="subs.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,AUDIO="aud"
360p.m3u8`;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://lecture.example.edu/native/master.m3u8') {
        return new Response(msHlsMaster, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/ms05',
      payload: {
        Presentation: {
          Id: 'pres_ms05_hls',
          Title: 'MS-05 Fallback Lecture',
          Duration: 1800000,
          Transcripts: [{ Url: 'https://lecture.example.edu/captions.vtt', Language: 'en', Name: 'Lecture CC' }],
          Streams: [
            {
              StreamType: 0,
              HasAudio: true,
              VideoUrls: [
                { Location: 'https://lecture.example.edu/video.ism/manifest', MimeType: 'application/vnd.ms-sstr+xml' },
                {
                  Location: 'https://lecture.example.edu/native/master.m3u8',
                  MimeType: 'application/vnd.apple.mpegurl',
                },
              ],
            },
          ],
        },
      },
    });

    const items = await mediaStore.getTabMedia(1);
    const item = items.find((candidate) => candidate.groupId === 'pres_ms05_hls');
    expect(item).toBeDefined();
    expect(item!.kind).toBe('hls');
    expect(item!.url).toBe('https://lecture.example.edu/native/master.m3u8');
    expect(item!.unsupportedReason).toBeUndefined();
    expect(item!.qualities.map((q) => q.height)).toEqual([720, 360]);
    expect(item!.audioTracks).toHaveLength(1);
    expect(item!.audioTracks[0]!.ref).toBe('https://lecture.example.edu/native/audio.m3u8');
    expect(item!.subtitles.map((s) => s.url)).toEqual([
      'https://lecture.example.edu/captions.vtt',
      'https://lecture.example.edu/native/subs.m3u8',
    ]);
    expect(item!.durationSec).toBe(1800);
    expect(item!.hasAudio).toBe(true);
  });

  it('falls back from Smooth Streaming at urls[0] to direct MP4 at urls[1]', async () => {
    const fetchMock = vi.fn(async () => new Response('Not found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/ms05mp4',
      payload: {
        Presentation: {
          Id: 'pres_ms05_mp4',
          Title: 'MS-05 MP4 Fallback',
          Streams: [
            {
              StreamType: 0,
              VideoUrls: [
                { Location: 'https://lecture.example.edu/video.ism/manifest', MimeType: 'application/vnd.ms-sstr+xml' },
                { Location: 'https://lecture.example.edu/fallback/video.mp4', MimeType: 'video/mp4' },
              ],
            },
          ],
        },
      },
    });

    const items = await mediaStore.getTabMedia(1);
    const item = items.find((candidate) => candidate.groupId === 'pres_ms05_mp4');
    expect(item).toBeDefined();
    expect(item!.kind).toBe('direct');
    expect(item!.url).toBe('https://lecture.example.edu/fallback/video.mp4');
    expect(item!.unsupportedReason).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sets unsupportedReason only when every candidate in VideoUrls fails verification or manifest checks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Forbidden', { status: 403 })),
    );

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/allfail',
      payload: {
        Presentation: {
          Id: 'pres_all_fail',
          Title: 'All Candidates Failed',
          Streams: [
            {
              StreamType: 0,
              VideoUrls: [
                { Location: 'https://lecture.example.edu/video.ism/manifest', MimeType: 'application/vnd.ms-sstr+xml' },
                {
                  Location: 'https://lecture.example.edu/broken/master.m3u8',
                  MimeType: 'application/vnd.apple.mpegurl',
                },
              ],
            },
          ],
        },
      },
    });

    const items = await mediaStore.getTabMedia(1);
    const item = items.find((candidate) => candidate.groupId === 'pres_all_fail');
    expect(item).toBeDefined();
    expect(item!.unsupportedReason).toBeDefined();
  });

  it('tries remaining VideoUrls when native HLS returns DRM error and extracts DASH qualities and fallback duration', async () => {
    const drmHls = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:10
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key"
#EXTINF:10.0,
seg0.ts
#EXT-X-ENDLIST`;

    const dashMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD type="static" mediaPresentationDuration="PT45M30S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.m4s" media="seg-$RepresentationID$-$Number$.m4s" startNumber="1">
        <SegmentTimeline><S t="0" d="4000" r="1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v1080" width="1920" height="1080" bandwidth="4500000" codecs="avc1.640028"/>
      <Representation id="v480" width="854" height="480" bandwidth="1200000" codecs="avc1.4d401e"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.m4s" media="seg-$RepresentationID$-$Number$.m4s" startNumber="1">
        <SegmentTimeline><S t="0" d="4000" r="1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('.m3u8')) return new Response(drmHls, { status: 200 });
        if (url.endsWith('.mpd')) return new Response(dashMpd, { status: 200 });
        return new Response('Not found', { status: 404 });
      }),
    );

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/dashfallback',
      payload: {
        Presentation: {
          Id: 'pres_dash_fallback',
          Title: 'DASH Fallback Lecture',
          Transcripts: [{ Url: 'https://lecture.example.edu/pres-cc.vtt', Language: 'en', Name: 'Pres CC' }],
          Streams: [
            {
              StreamType: 0,
              VideoUrls: [
                { Location: 'https://lecture.example.edu/drm/index.m3u8', MimeType: 'application/vnd.apple.mpegurl' },
                { Location: 'https://lecture.example.edu/clear/manifest.mpd', MimeType: 'application/dash+xml' },
              ],
            },
          ],
        },
      },
    });

    const items = await mediaStore.getTabMedia(1);
    const item = items.find((candidate) => candidate.groupId === 'pres_dash_fallback');
    expect(item).toBeDefined();
    expect(item!.kind).toBe('dash');
    expect(item!.url).toBe('https://lecture.example.edu/clear/manifest.mpd');
    expect(item!.unsupportedReason).toBeUndefined();
    expect(item!.qualities.map((q) => q.height)).toEqual([1080, 480]);
    expect(item!.audioTracks).toHaveLength(1);
    expect(item!.durationSec).toBe(2730);
    expect(item!.subtitles).toHaveLength(1);
    expect(item!.subtitles[0]!.url).toBe('https://lecture.example.edu/pres-cc.vtt');
  });

  it('keeps a native Mediasite manifest downloadable with a default quality on transient timeout when no later candidate succeeds', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('native.m3u8')) {
          throw new DOMException('Request timed out', 'AbortError');
        }
        return new Response('Not found', { status: 404 });
      }),
    );

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/timeout',
      payload: {
        Presentation: {
          Id: 'pres_timeout',
          Title: 'Timeout Fallback',
          Streams: [
            {
              StreamType: 0,
              VideoUrls: [
                { Location: 'https://lecture.example.edu/native.m3u8', MimeType: 'application/vnd.apple.mpegurl' },
                { Location: 'https://lecture.example.edu/video.ism/manifest', MimeType: 'application/vnd.ms-sstr+xml' },
              ],
            },
          ],
        },
      },
    });

    const items = await mediaStore.getTabMedia(1);
    const item = items.find((candidate) => candidate.groupId === 'pres_timeout');
    expect(item).toBeDefined();
    expect(item!.kind).toBe('hls');
    expect(item!.url).toBe('https://lecture.example.edu/native.m3u8');
    expect(item!.unsupportedReason).toBeUndefined();
    expect(item!.qualities).toEqual([{ id: 'q0', label: 'Default', ref: 'https://lecture.example.edu/native.m3u8' }]);
  });

  it('reports hasAudio: false for video-only Mediasite slide streams', async () => {
    const slideHls = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1920x1080
slides-1080p.m3u8`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(slideHls, { status: 200 })),
    );

    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/dual',
      payload: {
        Presentation: {
          Id: 'pres_dual_audio',
          Title: 'Dual Stream Lecture',
          Streams: [
            {
              StreamType: 0,
              HasAudio: true,
              VideoUrls: [{ Location: 'https://lecture.example.edu/cam.mp4', MimeType: 'video/mp4' }],
            },
            {
              StreamType: 1,
              HasAudio: false,
              VideoUrls: [
                { Location: 'https://lecture.example.edu/slides.m3u8', MimeType: 'application/vnd.apple.mpegurl' },
              ],
            },
          ],
        },
      },
    });

    const items = await mediaStore.getTabMedia(1);
    const cam = items.find((candidate) => candidate.url === 'https://lecture.example.edu/cam.mp4');
    const slides = items.find((candidate) => candidate.url === 'https://lecture.example.edu/slides.m3u8');
    expect(cam).toBeDefined();
    expect(cam!.hasAudio).toBe(true);
    expect(cam!.hasVideo).toBe(true);
    expect(slides).toBeDefined();
    expect(slides!.hasAudio).toBe(false);
    expect(slides!.hasVideo).toBe(true);
    expect(slides!.qualities.map((q) => q.height)).toEqual([1080]);
  });

  it('persists sender.frameId for MEDIA_DETECTED reports (STORE-2)', async () => {
    const report: MediaDetectedReport = {
      type: 'MEDIA_DETECTED',
      pageUrl: 'https://embed.example.com/player',
      media: {
        url: 'https://cdn.example.com/frame-tagged.mp4',
        title: 'Player',
        source: 'video_tag',
        protocol: 'direct',
        drmDetected: false,
        width: 1280,
        height: 720,
      },
    };
    const sender = {
      frameId: 7,
      tab: {
        id: 1,
        title: 'Frame Tagged Lecture',
        url: 'https://portal.example.edu/watch',
      } as chrome.tabs.Tab,
    } as chrome.runtime.MessageSender;

    await sniffer.handleContentReport(1, report, sender);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect((items[0] as StoredMediaItem).frameId).toBe(7);
  });

  it('replaces page-controlled media ids that are unsafe for CSS selectors', async () => {
    const makeReport = (id: string): MediaDetectedReport => ({
      type: 'MEDIA_DETECTED',
      pageUrl: 'https://portal.example.edu/watch',
      media: {
        id,
        url: 'https://cdn.example.com/asset.mp4',
        title: 'Selector Safety',
        source: 'video_tag',
        protocol: 'direct',
        drmDetected: false,
      },
    });

    await sniffer.handleContentReport(1, makeReport('bad"][data-item-id="owned'), {
      frameId: 0,
      tab: { id: 1, title: 'Selector Safety', url: 'https://portal.example.edu/watch' } as chrome.tabs.Tab,
    } as chrome.runtime.MessageSender);

    const [first] = await mediaStore.getTabMedia(1);
    expect(first).toBeDefined();
    expect(isSafeMediaId(first!.id)).toBe(true);
    expect(first!.id).not.toContain('"');
    expect(first!.id).not.toContain(']');
    expect(first!.id).not.toContain('[');

    // The derived id is deterministic and does not depend on the page-supplied value.
    await mediaStore.clearTabMedia(1);
    await sniffer.handleContentReport(1, makeReport('another malicious ] id'), {
      frameId: 0,
      tab: { id: 1, title: 'Selector Safety', url: 'https://portal.example.edu/watch' } as chrome.tabs.Tab,
    } as chrome.runtime.MessageSender);
    const [second] = await mediaStore.getTabMedia(1);
    expect(second!.id).toBe(first!.id);
  });

  it('preserves safe page-provided media ids', async () => {
    const report: MediaDetectedReport = {
      type: 'MEDIA_DETECTED',
      pageUrl: 'https://portal.example.edu/watch',
      media: {
        id: 'asset_42:main-1',
        url: 'https://cdn.example.com/safe-id.mp4',
        title: 'Safe Id',
        source: 'video_tag',
        protocol: 'direct',
        drmDetected: false,
      },
    };

    await sniffer.handleContentReport(1, report, {
      frameId: 0,
      tab: { id: 1, title: 'Safe Id', url: 'https://portal.example.edu/watch' } as chrome.tabs.Tab,
    } as chrome.runtime.MessageSender);

    const [item] = await mediaStore.getTabMedia(1);
    expect(item!.id).toBe('asset_42:main-1');
  });

  it('sanitizes page-controlled Mediasite presentation ids used as group ids', async () => {
    await sniffer.handleContentReport(1, {
      type: 'mediasiteOptions',
      pageUrl: 'https://lecture.example.edu/Mediasite/Play/abc',
      payload: {
        Presentation: {
          Id: 'bad"][data-item-id="injected',
          Title: 'Injected Presentation',
          Streams: [
            {
              StreamType: 0,
              VideoUrls: [{ Location: 'https://cdn.example.com/mediasite/video.mp4', MimeType: 'video/mp4' }],
            },
          ],
        },
      },
    });

    const [item] = await mediaStore.getTabMedia(1);
    expect(item).toBeDefined();
    expect(item!.groupId).toBeDefined();
    expect(isSafeMediaId(item!.groupId)).toBe(true);
    expect(item!.groupId).not.toContain('"');
    expect(isSafeMediaId(item!.id)).toBe(true);
    expect(item!.id).not.toContain('"');
    expect(item!.id).not.toContain(']');
  });

  it('rejects oversized HLS bodies, clears in-flight state, and then detects normally', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(oversizedResponse())
      .mockResolvedValueOnce(new Response(hlsMaster, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const inFlight = (sniffer as unknown as { processingUrls: Set<string> }).processingUrls;
    const processKey = '1:https://cdn.example.com/oversized.m3u8';

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/oversized.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    expect(inFlight.has(processKey)).toBe(true);
    await waitFor(() => !inFlight.has(processKey));
    expect(await mediaStore.getTabMedia(1)).toEqual([]);

    // A second request proves the per-tab in-flight entry was released after the rejection.
    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/oversized.m3u8',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitFor(async () => (await mediaStore.getTabMedia(1)).length === 1);

    const items = await mediaStore.getTabMedia(1);
    expect(items).toHaveLength(1);
    expect(items[0]!.url).toBe('https://cdn.example.com/oversized.m3u8');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects DASH Content-Length over the cap without buffering the body', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('', {
        status: 200,
        headers: { 'content-length': String(MAX_MANIFEST_BYTES + 1) },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://cdn.example.com/oversized.mpd',
    } as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync(100);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await mediaStore.getTabMedia(1)).toEqual([]);
  });

  it('rejects oversized Mediasite options JSON bodies', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(oversizedResponse());
    vi.stubGlobal('fetch', fetchMock);

    sniffer.onBeforeRequest({
      tabId: 1,
      url: 'https://lecture.example.edu/PlayerService.svc/json/GetPlayerOptions',
      method: 'GET',
    } as unknown as chrome.webRequest.WebRequestBodyDetails);
    await waitForAsync(250);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await mediaStore.getTabMedia(1)).toEqual([]);
  });

  it('readManifestText enforces the cap for header-declared and streamed bodies', async () => {
    await expect(
      readManifestText(new Response('ok', { headers: { 'content-length': '10' } }), 5),
    ).rejects.toBeInstanceOf(ManifestTooLargeError);
    await expect(readManifestText(oversizedResponse(), MAX_MANIFEST_BYTES)).rejects.toBeInstanceOf(
      ManifestTooLargeError,
    );
    await expect(readManifestText(new Response('small'))).resolves.toBe('small');
  });
});
