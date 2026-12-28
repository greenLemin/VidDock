import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '@viddock/shared';
import { TabMediaStore } from '../src/background/media_store.ts';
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

  it('MS-06: promotes network-first HLS item to mediasite on merge and broadcasts updated item', async () => {
    const broadcastSpy = vi.spyOn(taskCoordinator, 'broadcastMediaUpdate');
    try {
      const networkItem: MediaItem = {
        id: 'media_net_1',
        tabId: 10,
        kind: 'hls',
        url: 'https://cdn.mediasite.edu/pres30/cam.m3u8?token=aaa',
        title: 'Unknown Video',
        pageUrl: 'https://university.edu/Mediasite/Play/pres30',
        qualities: [
          { id: 'q1080', label: '1080p', ref: 'https://cdn.mediasite.edu/pres30/1080.m3u8' },
          { id: 'q720', label: '720p', ref: 'https://cdn.mediasite.edu/pres30/720.m3u8' },
        ],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      const mediasiteItem: MediaItem = {
        id: 'ms_10_pres30_0',
        tabId: 10,
        kind: 'hls',
        url: 'https://cdn.mediasite.edu/pres30/cam.m3u8?token=bbb',
        title: 'Lecture 30 - Primary video',
        pageUrl: 'https://university.edu/Mediasite/Play/pres30',
        qualities: [{ id: 'best', label: 'Best Quality', ref: 'https://cdn.mediasite.edu/pres30/cam.m3u8?token=bbb' }],
        audioTracks: [],
        subtitles: [
          { id: 'c_0', label: 'English', language: 'en', url: 'https://cdn.mediasite.edu/en.vtt', format: 'vtt' },
        ],
        source: 'mediasite',
        groupId: 'pres30',
        trackLabel: 'Primary video',
        layout: 'side-by-side',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 2000,
      };

      expect(await store.addMediaItem(networkItem)).toBe(true);
      broadcastSpy.mockClear();

      expect(await store.addMediaItem(mediasiteItem)).toBe(false);

      const items = await store.getTabMedia(10);
      expect(items).toHaveLength(1);
      expect(items[0]?.id).toBe('media_net_1');
      expect(items[0]?.source).toBe('mediasite');
      expect(items[0]?.groupId).toBe('pres30');
      expect(items[0]?.trackLabel).toBe('Primary video');
      expect(items[0]?.layout).toBe('side-by-side');
      expect(items[0]?.url).toBe('https://cdn.mediasite.edu/pres30/cam.m3u8?token=bbb');
      expect(items[0]?.subtitles).toHaveLength(1);
      expect(items[0]?.qualities.some((q) => q.id === 'q1080')).toBe(true);
      expect(broadcastSpy).toHaveBeenCalledWith(
        10,
        expect.objectContaining({
          id: 'media_net_1',
          source: 'mediasite',
          groupId: 'pres30',
          trackLabel: 'Primary video',
          layout: 'side-by-side',
        }),
      );
    } finally {
      broadcastSpy.mockRestore();
    }
  });

  it('never downgrades a mediasite item when merged with a later network or dom item and refreshes signed URL', async () => {
    const mediasiteItem: MediaItem = {
      id: 'ms_11_pres30_0',
      tabId: 11,
      kind: 'hls',
      url: 'https://cdn.mediasite.edu/pres30/cam.m3u8?token=old',
      title: 'Lecture 30 - Primary video',
      pageUrl: 'https://university.edu/Mediasite/Play/pres30',
      qualities: [{ id: 'best', label: 'Best Quality', ref: 'https://cdn.mediasite.edu/pres30/cam.m3u8?token=old' }],
      audioTracks: [],
      subtitles: [],
      source: 'mediasite',
      groupId: 'pres30',
      trackLabel: 'Primary video',
      layout: 'pip',
      hasVideo: true,
      hasAudio: true,
      detectedAt: 1000,
    };

    const laterNetworkItem: MediaItem = {
      id: 'media_11_net',
      tabId: 11,
      kind: 'hls',
      url: 'https://cdn.mediasite.edu/pres30/cam.m3u8?token=fresh',
      title: 'Unknown Video',
      pageUrl: 'https://university.edu/Mediasite/Play/pres30',
      qualities: [{ id: 'best', label: 'Best Quality', ref: 'https://cdn.mediasite.edu/pres30/cam.m3u8?token=fresh' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: 2000,
    };

    const laterDomItem: MediaItem = {
      ...laterNetworkItem,
      id: 'dom_11_1',
      url: 'https://cdn.mediasite.edu/pres30/cam.m3u8?token=dom',
      source: 'dom',
      detectedAt: 3000,
    };

    await store.addMediaItem(mediasiteItem);
    await store.addMediaItem(laterNetworkItem);

    let items = await store.getTabMedia(11);
    expect(items).toHaveLength(1);
    expect(items[0]?.source).toBe('mediasite');
    expect(items[0]?.groupId).toBe('pres30');
    expect(items[0]?.trackLabel).toBe('Primary video');
    expect(items[0]?.layout).toBe('pip');
    expect(items[0]?.url).toBe('https://cdn.mediasite.edu/pres30/cam.m3u8?token=fresh');

    await store.addMediaItem(laterDomItem);
    items = await store.getTabMedia(11);
    expect(items).toHaveLength(1);
    expect(items[0]?.source).toBe('mediasite');
    expect(items[0]?.layout).toBe('pip');
  });

  it('preserves existing layout while updating trackLabel when a 2-stream mediasite report refines a 1-stream item', async () => {
    const singleStreamItem: MediaItem = {
      id: 'ms_12_pres30_0',
      tabId: 12,
      kind: 'hls',
      url: 'https://cdn.mediasite.edu/pres30/cam.m3u8',
      title: 'Lecture 30 - Presentation video',
      pageUrl: 'https://university.edu/Mediasite/Play/pres30',
      qualities: [{ id: 'q1080', label: '1080p', ref: 'https://cdn.mediasite.edu/pres30/1080.m3u8' }],
      audioTracks: [],
      subtitles: [
        { id: 'c_0', label: 'English', language: 'en', url: 'https://cdn.mediasite.edu/en.vtt', format: 'vtt' },
      ],
      source: 'mediasite',
      groupId: 'pres30',
      trackLabel: 'Presentation video',
      layout: 'pip',
      hasVideo: true,
      hasAudio: true,
      detectedAt: 1000,
    };

    const dualStreamPrimary: MediaItem = {
      ...singleStreamItem,
      title: 'Lecture 30 - Primary video',
      trackLabel: 'Primary video',
      layout: 'side-by-side',
      detectedAt: 2000,
    };

    await store.addMediaItem(singleStreamItem);
    await store.addMediaItem(dualStreamPrimary);

    const items = await store.getTabMedia(12);
    expect(items).toHaveLength(1);
    expect(items[0]?.layout).toBe('pip');
    expect(items[0]?.trackLabel).toBe('Primary video');
    expect(items[0]?.subtitles).toHaveLength(1);
    expect(items[0]?.qualities[0]?.id).toBe('q1080');
  });
});
