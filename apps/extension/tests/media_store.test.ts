import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '@viddock/shared';
import { TabMediaStore } from '../src/background/media_store.ts';
import { setupChromeMock } from './mocks/chrome.ts';

describe('TabMediaStore Deduplication & Badge Sync Tests', () => {
  let store: TabMediaStore;
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    mockEnv = setupChromeMock();
    store = new TabMediaStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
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

  it('skips chrome.storage.session.set across 50 identical duplicate addMediaItem calls', async () => {
    const setSpy = vi.spyOn(mockEnv.sessionStorage, 'set');
    const baseItem: MediaItem = {
      id: 'm_dedup',
      tabId: 1,
      kind: 'hls',
      url: 'https://cdn.example.com/live/master.m3u8',
      title: 'Live Lecture',
      pageUrl: 'https://university.edu/course/1',
      durationSec: 1800,
      qualities: [
        { id: 'q1', label: '1080p', height: 1080, ref: 'https://cdn.example.com/live/1080.m3u8' },
        { id: 'q2', label: '720p', height: 720, ref: 'https://cdn.example.com/live/720.m3u8' },
      ],
      audioTracks: [{ id: 'a0', label: 'English', language: 'en', ref: 'https://cdn.example.com/live/en.m3u8' }],
      subtitles: [
        { id: 's0', label: 'English', language: 'en', url: 'https://cdn.example.com/live/en.vtt', format: 'vtt' },
      ],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: 1000,
    };

    expect(await store.addMediaItem({ ...baseItem })).toBe(true);
    expect(setSpy).toHaveBeenCalledTimes(1);

    for (let i = 1; i < 50; i++) {
      const added = await store.addMediaItem({
        ...baseItem,
        qualities: baseItem.qualities.map((q) => ({ ...q })),
        audioTracks: baseItem.audioTracks.map((a) => ({ ...a })),
        subtitles: baseItem.subtitles.map((s) => ({ ...s })),
        detectedAt: 1000 + i * 1000,
      });
      expect(added).toBe(false);
    }

    // 50 calls -> only 1 session storage write when metadata does not change
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(await store.getTabMedia(1)).toHaveLength(1);
  });

  it('persists once when upgrading Unknown Video / fallback qualities and skips subsequent unchanged merges', async () => {
    const setSpy = vi.spyOn(mockEnv.sessionStorage, 'set');
    const initial: MediaItem = {
      id: 'm_upgrade',
      tabId: 1,
      kind: 'hls',
      url: 'https://cdn.example.com/upgrade.m3u8',
      title: 'Unknown Video',
      pageUrl: 'https://university.edu/course/1',
      qualities: [{ id: 'q0', label: 'Default', ref: 'https://cdn.example.com/upgrade.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'dom',
      hasVideo: true,
      hasAudio: true,
      detectedAt: 1000,
    };

    expect(await store.addMediaItem(initial)).toBe(true);
    expect(setSpy).toHaveBeenCalledTimes(1);

    const upgraded: MediaItem = {
      ...initial,
      title: 'Physics 101',
      durationSec: 2400,
      qualities: [
        { id: 'q1', label: '1080p', height: 1080, ref: 'https://cdn.example.com/1080.m3u8' },
        { id: 'q2', label: '720p', height: 720, ref: 'https://cdn.example.com/720.m3u8' },
      ],
      source: 'network',
      detectedAt: 2000,
    };

    // Upgrade changes title, durationSec, qualities, and source -> persists once
    expect(await store.addMediaItem(upgraded)).toBe(false);
    expect(setSpy).toHaveBeenCalledTimes(2);

    // Re-applying identical upgraded metadata -> 0 additional writes
    for (let i = 0; i < 10; i++) {
      expect(
        await store.addMediaItem({
          ...upgraded,
          qualities: upgraded.qualities.map((q) => ({ ...q })),
          detectedAt: 3000 + i * 500,
        }),
      ).toBe(false);
    }
    expect(setSpy).toHaveBeenCalledTimes(2);
  });
});
