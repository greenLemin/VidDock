import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '@viddock/shared';
import { TabMediaStore, type StoredMediaItem } from '../src/background/media_store.ts';
import { taskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

describe('TabMediaStore Deduplication & Badge Sync Tests', () => {
  let store: TabMediaStore;
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    mockEnv = setupChromeMock();
    store = new TabMediaStore();
  });

  it('adds new media items to a tab and updates badge', async () => {
    const item1: MediaItem = {
      id: 'm1',
      tabId: 1,
      kind: 'hls',
      url: 'https://cdn.example.com/master.m3u8',
      title: 'Lecture 1',
      pageUrl: 'https://university.edu/course/1',
      qualities: [{ id: 'q1', label: '1080p', ref: 'https://cdn.example.com/1080.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    const added = await store.addMediaItem(item1);
    expect(added).toBe(true);

    const items = await store.getTabMedia(1);
    expect(items.length).toBe(1);
    expect(items[0]?.id).toBe('m1');

    const badge = mockEnv.mockChrome.action.getBadge(1);
    expect(badge?.text).toBe('1');
    expect(badge?.color).toBe('#0071E3'); // Apple System Blue
  });

  it('deduplicates items with the same URL and merges enriched qualities', async () => {
    const initialItem: MediaItem = {
      id: 'm1',
      tabId: 1,
      kind: 'hls',
      url: 'https://cdn.example.com/video.m3u8',
      title: 'Unknown Video',
      pageUrl: 'https://university.edu/course/1',
      qualities: [{ id: 'q0', label: 'Default', ref: 'https://cdn.example.com/video.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    await store.addMediaItem(initialItem);

    // Second report enriched with real title, duration, and full qualities
    const enrichedItem: MediaItem = {
      id: 'm2',
      tabId: 1,
      kind: 'hls',
      url: 'https://cdn.example.com/video.m3u8',
      title: 'Calculus III Chapter 2',
      pageUrl: 'https://university.edu/course/1',
      durationSec: 3600,
      qualities: [
        { id: 'q1', label: '1080p', ref: 'https://cdn.example.com/1080.m3u8' },
        { id: 'q2', label: '720p', ref: 'https://cdn.example.com/720.m3u8' },
      ],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    const addedSecond = await store.addMediaItem(enrichedItem);
    expect(addedSecond).toBe(false); // Should be merged, not duplicated

    const items = await store.getTabMedia(1);
    expect(items.length).toBe(1);
    expect(items[0]?.title).toBe('Calculus III Chapter 2');
    expect(items[0]?.durationSec).toBe(3600);
    expect(items[0]?.qualities.length).toBe(2);
  });

  it('finds items across tabs using getItemById', async () => {
    const itemA: MediaItem = {
      id: 'item_tab_1',
      tabId: 1,
      kind: 'direct',
      url: 'https://cdn.example.com/vid1.mp4',
      title: 'Video 1',
      pageUrl: 'https://site.com',
      qualities: [],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    const itemB: MediaItem = {
      id: 'item_tab_2',
      tabId: 2,
      kind: 'dash',
      url: 'https://cdn.example.com/dash.mpd',
      title: 'Video 2',
      pageUrl: 'https://site.com',
      qualities: [],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    await store.addMediaItem(itemA);
    await store.addMediaItem(itemB);

    const found1 = await store.getItemById('item_tab_1');
    expect(found1).toBeDefined();
    expect(found1?.url).toBe('https://cdn.example.com/vid1.mp4');

    const found2 = await store.getItemById('item_tab_2');
    expect(found2).toBeDefined();
    expect(found2?.url).toBe('https://cdn.example.com/dash.mpd');

    const notFound = await store.getItemById('non_existent');
    expect(notFound).toBeUndefined();
  });

  it('sets green badge when active download tasks are present', async () => {
    await store.updateTabBadge(1, 3); // 3 active tasks
    const badge = mockEnv.mockChrome.action.getBadge(1);
    expect(badge?.text).toBe('3');
    expect(badge?.color).toBe('#34C759'); // Apple System Green
  });

  it('clears media and badge on tab removal', async () => {
    const item: MediaItem = {
      id: 'm1',
      tabId: 5,
      kind: 'direct',
      url: 'https://example.com/clip.mp4',
      title: 'Clip',
      pageUrl: 'https://example.com',
      qualities: [],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    await store.addMediaItem(item);
    expect((await store.getTabMedia(5)).length).toBe(1);

    await store.clearTabMedia(5);
    expect((await store.getTabMedia(5)).length).toBe(0);

    const badge = mockEnv.mockChrome.action.getBadge(5);
    expect(badge?.text).toBe('');
  });

  it('preserves EME DRM unsupportedReason when a blob DRM item arrives before a manifest in the same frame', async () => {
    const drmReason = 'DRM-protected stream (EME / Widevine / PlayReady)';
    const blobItem: StoredMediaItem = {
      id: 'dom_blob_drm',
      tabId: 7,
      frameId: 0,
      kind: 'direct',
      url: 'blob:https://streaming.example.com/1111-2222',
      title: 'Protected Stream',
      pageUrl: 'https://streaming.example.com/watch',
      qualities: [{ id: 'orig', label: 'Original', ref: 'blob:https://streaming.example.com/1111-2222' }],
      audioTracks: [],
      subtitles: [],
      source: 'dom',
      hasVideo: true,
      hasAudio: true,
      unsupportedReason: drmReason,
      detectedAt: Date.now(),
    };
    const manifestItem: StoredMediaItem = {
      id: 'media_hls_1',
      tabId: 7,
      frameId: 0,
      kind: 'hls',
      url: 'https://cdn.example.com/stream/master.m3u8',
      title: 'Protected Stream',
      pageUrl: 'https://streaming.example.com/watch',
      qualities: [{ id: 'q1', label: '1080p', ref: 'https://cdn.example.com/stream/1080.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now() + 10,
    };

    await store.addMediaItem(blobItem);
    await store.addMediaItem(manifestItem);

    const items = await store.getTabMedia(7);
    expect(items).toHaveLength(1);
    expect(items[0]?.url).toBe('https://cdn.example.com/stream/master.m3u8');
    expect(items[0]?.unsupportedReason).toBe(drmReason);
  });

  it('propagates EME DRM unsupportedReason, persists, and broadcasts when a blob DRM item arrives after a manifest in the same frame', async () => {
    const drmReason = 'DRM-protected stream (EME / Widevine / PlayReady)';
    const broadcastSpy = vi.spyOn(taskCoordinator, 'broadcastMediaUpdate');

    const manifestItem: StoredMediaItem = {
      id: 'media_dash_1',
      tabId: 8,
      frameId: 0,
      kind: 'dash',
      url: 'https://cdn.example.com/stream/manifest.mpd',
      title: 'Protected DASH',
      pageUrl: 'https://streaming.example.com/watch',
      qualities: [{ id: 'q1', label: '1080p', ref: 'v1' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };
    const blobItem: StoredMediaItem = {
      id: 'dom_blob_drm_late',
      tabId: 8,
      frameId: 0,
      kind: 'direct',
      url: 'blob:https://streaming.example.com/3333-4444',
      title: 'Protected DASH',
      pageUrl: 'https://streaming.example.com/watch',
      qualities: [{ id: 'orig', label: 'Original', ref: 'blob:https://streaming.example.com/3333-4444' }],
      audioTracks: [],
      subtitles: [],
      source: 'dom',
      hasVideo: true,
      hasAudio: true,
      unsupportedReason: drmReason,
      detectedAt: Date.now() + 10,
    };

    await store.addMediaItem(manifestItem);
    broadcastSpy.mockClear();

    const added = await store.addMediaItem(blobItem);
    expect(added).toBe(false);

    const items = await store.getTabMedia(8);
    expect(items).toHaveLength(1);
    expect(items[0]?.url).toBe('https://cdn.example.com/stream/manifest.mpd');
    expect(items[0]?.unsupportedReason).toBe(drmReason);
    expect(broadcastSpy).toHaveBeenCalledWith(
      8,
      expect.objectContaining({
        url: 'https://cdn.example.com/stream/manifest.mpd',
        unsupportedReason: drmReason,
      }),
    );

    const persisted = await mockEnv.mockChrome.storage.session.get('media_tab_8');
    const savedItems = persisted['media_tab_8'] as MediaItem[];
    expect(savedItems).toHaveLength(1);
    expect(savedItems[0]?.unsupportedReason).toBe(drmReason);

    broadcastSpy.mockRestore();
  });

  it('scopes EME DRM propagation to matching frameId values when present', async () => {
    const drmReason = 'DRM-protected stream (EME / Widevine / PlayReady)';

    // Case 1: blob DRM in frame 2 arrives before manifest in frame 0
    await store.addMediaItem({
      id: 'dom_blob_frame2',
      tabId: 9,
      frameId: 2,
      kind: 'direct',
      url: 'blob:https://drm-iframe.example.com/aaa',
      title: 'Iframe DRM',
      pageUrl: 'https://drm-iframe.example.com',
      qualities: [],
      audioTracks: [],
      subtitles: [],
      source: 'dom',
      hasVideo: true,
      hasAudio: true,
      unsupportedReason: drmReason,
      detectedAt: Date.now(),
    } as StoredMediaItem);
    await store.addMediaItem({
      id: 'media_hls_frame0',
      tabId: 9,
      frameId: 0,
      kind: 'hls',
      url: 'https://cdn.example.com/clear/master.m3u8',
      title: 'Clear Main Frame Video',
      pageUrl: 'https://site.example.com',
      qualities: [{ id: 'q1', label: '720p', ref: 'https://cdn.example.com/clear/720.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now() + 10,
    } as StoredMediaItem);

    let items = await store.getTabMedia(9);
    expect(items).toHaveLength(1);
    expect(items[0]?.unsupportedReason).toBeUndefined();

    // Case 2: late blob DRM in frame 3 arrives after manifest in frame 0
    await store.addMediaItem({
      id: 'dom_blob_frame3',
      tabId: 9,
      frameId: 3,
      kind: 'direct',
      url: 'blob:https://drm-iframe.example.com/bbb',
      title: 'Iframe DRM Late',
      pageUrl: 'https://drm-iframe.example.com',
      qualities: [],
      audioTracks: [],
      subtitles: [],
      source: 'dom',
      hasVideo: true,
      hasAudio: true,
      unsupportedReason: drmReason,
      detectedAt: Date.now() + 20,
    } as StoredMediaItem);

    items = await store.getTabMedia(9);
    expect(items).toHaveLength(1);
    expect(items[0]?.unsupportedReason).toBeUndefined();
  });

  it('never copies the generic blob hint onto a surviving manifest (before or after manifest arrival)', async () => {
    const genericBlobHint = 'In-memory blob stream (intercepted manifests preferred)';

    // Blob arrives before manifest
    await store.addMediaItem({
      id: 'dom_blob_generic_before',
      tabId: 10,
      frameId: 0,
      kind: 'direct',
      url: 'blob:https://site.example.com/generic-1',
      title: 'MSE Video',
      pageUrl: 'https://site.example.com/watch',
      qualities: [],
      audioTracks: [],
      subtitles: [],
      source: 'dom',
      hasVideo: true,
      hasAudio: true,
      unsupportedReason: genericBlobHint,
      detectedAt: Date.now(),
    } as StoredMediaItem);
    await store.addMediaItem({
      id: 'media_hls_clear',
      tabId: 10,
      frameId: 0,
      kind: 'hls',
      url: 'https://cdn.example.com/open/master.m3u8',
      title: 'MSE Video',
      pageUrl: 'https://site.example.com/watch',
      qualities: [{ id: 'q1', label: '1080p', ref: 'https://cdn.example.com/open/1080.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now() + 10,
    } as StoredMediaItem);

    let items = await store.getTabMedia(10);
    expect(items).toHaveLength(1);
    expect(items[0]?.unsupportedReason).toBeUndefined();

    // Generic blob arrives after manifest
    await store.addMediaItem({
      id: 'dom_blob_generic_after',
      tabId: 10,
      frameId: 0,
      kind: 'direct',
      url: 'blob:https://site.example.com/generic-2',
      title: 'MSE Video',
      pageUrl: 'https://site.example.com/watch',
      qualities: [],
      audioTracks: [],
      subtitles: [],
      source: 'dom',
      hasVideo: true,
      hasAudio: true,
      unsupportedReason: genericBlobHint,
      detectedAt: Date.now() + 20,
    } as StoredMediaItem);

    items = await store.getTabMedia(10);
    expect(items).toHaveLength(1);
    expect(items[0]?.unsupportedReason).toBeUndefined();
  });
});
