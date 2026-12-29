import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DomMediaReport, MediaDetectedReport, MediaItem, MediasiteReport } from '@viddock/shared';
import { dedupeKey } from '@viddock/shared';
import { deterministicHash, mediaStore, TabMediaStore, type StoredMediaItem } from '../src/background/media_store.ts';
import { MediaSniffer, sniffer } from '../src/background/sniffer.ts';
import { taskCoordinator } from '../src/background/task_coordinator.ts';

describe('Multiframe Deduplication & TabMediaStore', () => {
  let store: TabMediaStore;
  let mockSessionData: Record<string, unknown>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockSessionData = {};

    (globalThis as Record<string, unknown>).chrome = {
      storage: {
        session: {
          get: vi.fn(async (key: string | null) => {
            if (key === null) return mockSessionData;
            return { [key]: mockSessionData[key] };
          }),
          set: vi.fn(async (data: Record<string, unknown>) => {
            Object.assign(mockSessionData, data);
          }),
          remove: vi.fn(async (key: string) => {
            delete mockSessionData[key];
          }),
        },
      },
      action: {
        setBadgeText: vi.fn().mockResolvedValue(undefined),
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
      },
      tabs: {
        get: vi.fn(),
        sendMessage: vi.fn().mockResolvedValue(undefined),
      },
    };

    store = new TabMediaStore();
  });

  describe('deterministicHash', () => {
    it('produces identical output for identical strings', () => {
      const h1 = deterministicHash('https://example.com/video.mp4');
      const h2 = deterministicHash('https://example.com/video.mp4');
      expect(h1).toBe(h2);
      expect(h1.length).toBeGreaterThanOrEqual(12);
    });

    it('produces different hashes for distinct URLs', () => {
      const h1 = deterministicHash('https://example.com/video1.mp4');
      const h2 = deterministicHash('https://example.com/video2.mp4');
      expect(h1).not.toBe(h2);
    });
  });

  describe('Deduplication & Deterministic IDs across URLs', () => {
    it('deduplicates URLs that differ only by volatile tokens / timestamps', async () => {
      const tokenA = '0123456789abcdef'.repeat(4);
      const tokenB = 'fedcba9876543210'.repeat(4);
      const url1 = `https://cdn.example.com/stream.m3u8?token=${tokenA}&expires=9999999999`;
      const url2 = `https://cdn.example.com/stream.m3u8?token=${tokenB}&expires=1111111111`;

      expect(dedupeKey(url1)).toBe(dedupeKey(url2));

      const item1: MediaItem = {
        id: '',
        tabId: 10,
        kind: 'hls',
        url: url1,
        title: 'Class Lecture',
        pageUrl: 'https://site.com/watch',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      const addedFirst = await store.addMediaItem(item1);
      expect(addedFirst).toBe(true);

      const itemsAfterFirst = await store.getTabMedia(10);
      expect(itemsAfterFirst.length).toBe(1);
      const generatedId = itemsAfterFirst[0]?.id;
      expect(generatedId).toMatch(/^media_[0-9a-f]{12,14}$/);

      // Add second item with volatile token differences
      const item2: MediaItem = {
        id: '',
        tabId: 10,
        kind: 'hls',
        url: url2,
        title: 'Class Lecture',
        pageUrl: 'https://site.com/watch',
        qualities: [{ id: 'q1', label: '1080p', ref: url2 }],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 2000,
      };

      const addedSecond = await store.addMediaItem(item2);
      // Returns false because it updated the existing item
      expect(addedSecond).toBe(false);

      const itemsAfterSecond = await store.getTabMedia(10);
      expect(itemsAfterSecond.length).toBe(1);
      expect(itemsAfterSecond[0]?.id).toBe(generatedId);
      expect(itemsAfterSecond[0]?.qualities.length).toBe(1);
    });
  });

  describe('Metadata Merging', () => {
    it('merges DOM thumbnail, duration, and title into existing network item', async () => {
      const canonicalUrl = 'https://cdn.example.com/asset.mp4';
      const netItem: MediaItem = {
        id: 'media_test1',
        tabId: 5,
        kind: 'direct',
        url: canonicalUrl,
        title: 'Web Video', // Generic title
        pageUrl: 'https://mysite.com',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      await store.addMediaItem(netItem);

      // DOM item arrives with poster thumbnail, duration, and real page title
      const domItem: MediaItem = {
        id: 'dom_test1',
        tabId: 5,
        kind: 'direct',
        url: canonicalUrl,
        title: 'Intro to Quantum Computing',
        pageUrl: 'https://mysite.com',
        thumbnail: 'https://mysite.com/posters/quantum.jpg',
        durationSec: 3600,
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1050,
      };

      await store.addMediaItem(domItem);

      const items = await store.getTabMedia(5);
      expect(items.length).toBe(1);
      const merged = items[0]!;
      expect(merged.title).toBe('Intro to Quantum Computing');
      expect(merged.thumbnail).toBe('https://mysite.com/posters/quantum.jpg');
      expect(merged.durationSec).toBe(3600);
    });

    it('merges Content-Length and Content-Type into existing DOM item', async () => {
      const canonicalUrl = 'https://cdn.example.com/lecture.mp4';
      const domItem: MediaItem = {
        id: 'dom_test2',
        tabId: 5,
        kind: 'direct',
        url: canonicalUrl,
        title: 'Lecture Video',
        pageUrl: 'https://mysite.com',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      await store.addMediaItem(domItem);

      // Network sniffer headers arrive with sizeBytes and mimeType
      const netItem: MediaItem = {
        id: 'media_test2',
        tabId: 5,
        kind: 'direct',
        url: canonicalUrl,
        title: 'Lecture Video',
        pageUrl: 'https://mysite.com',
        sizeBytes: 52428800,
        mimeType: 'video/mp4',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1050,
      };

      await store.addMediaItem(netItem);

      const items = await store.getTabMedia(5);
      expect(items.length).toBe(1);
      expect(items[0]?.sizeBytes).toBe(52428800);
      expect(items[0]?.mimeType).toBe('video/mp4');
    });

    it('upgrades stream kind from direct to hls/dash and propagates DRM unsupportedReason', async () => {
      const canonicalUrl = 'https://cdn.example.com/manifest';
      const initItem: MediaItem = {
        id: 'media_test3',
        tabId: 5,
        kind: 'direct',
        url: canonicalUrl,
        title: 'Stream',
        pageUrl: 'https://site.com',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      await store.addMediaItem(initItem);

      const manifestItem: MediaItem = {
        id: 'media_test3',
        tabId: 5,
        kind: 'hls',
        url: canonicalUrl,
        title: 'Stream',
        pageUrl: 'https://site.com',
        unsupportedReason: 'DRM-protected stream (EME / Widevine / PlayReady)',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1050,
      };

      await store.addMediaItem(manifestItem);

      const items = await store.getTabMedia(5);
      expect(items[0]?.kind).toBe('hls');
      expect(items[0]?.unsupportedReason).toContain('DRM-protected stream');
    });
  });

  describe('Phantom Blob Suppression', () => {
    it('deletes phantom blob streams when an HLS or DASH manifest is added', async () => {
      const blobItem: MediaItem = {
        id: 'dom_blob_1',
        tabId: 15,
        kind: 'direct',
        url: 'blob:https://player.site.com/0000-1111-2222',
        title: 'Blob Player',
        pageUrl: 'https://site.com/watch',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      await store.addMediaItem(blobItem);
      let items = await store.getTabMedia(15);
      expect(items.length).toBe(1);
      expect(items[0]?.url).toContain('blob:');

      // Now manifest arrives from network sniffer
      const manifestItem: MediaItem = {
        id: 'media_hls_1',
        tabId: 15,
        kind: 'hls',
        url: 'https://cdn.site.com/master.m3u8',
        title: 'Full Movie',
        pageUrl: 'https://site.com/watch',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1100,
      };

      await store.addMediaItem(manifestItem);

      items = await store.getTabMedia(15);
      expect(items.length).toBe(1);
      expect(items[0]?.url).toBe('https://cdn.site.com/master.m3u8');
      expect(items[0]?.kind).toBe('hls');
    });

    it('suppresses new blob items if a manifest stream already exists on the tab', async () => {
      const manifestItem: MediaItem = {
        id: 'media_dash_1',
        tabId: 15,
        kind: 'dash',
        url: 'https://cdn.site.com/manifest.mpd',
        title: 'Sports Event',
        pageUrl: 'https://site.com/watch',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      await store.addMediaItem(manifestItem);

      // Redundant blob report from DOM
      const blobItem: MediaItem = {
        id: 'dom_blob_2',
        tabId: 15,
        kind: 'direct',
        url: 'blob:https://player.site.com/3333-4444-5555',
        title: 'Web Video',
        pageUrl: 'https://site.com/watch',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1200,
      };

      const result = await store.addMediaItem(blobItem);
      expect(result).toBe(false);

      const items = await store.getTabMedia(15);
      expect(items.length).toBe(1);
      expect(items[0]?.kind).toBe('dash');
    });
  });

  describe('Multiframe Title Resolution via Sniffer', () => {
    it('falls back to sender.tab.title when iframe reports generic or player title', async () => {
      const addMediaSpy = vi.spyOn(mediaStore, 'addMediaItem').mockResolvedValue(true);

      const report: DomMediaReport = {
        type: 'domMedia',
        pageUrl: 'https://embed.player.net/embed/1234',
        pageTitle: 'Player', // Generic title inside iframe
        isIframe: true,
        media: [
          {
            url: 'https://cdn.player.net/stream.m3u8',
            kind: 'video',
            title: '',
          },
        ],
      };

      const sender = {
        frameId: 3, // Subframe
        tab: {
          id: 99,
          title: 'Advanced Machine Learning - Stanford Online',
          url: 'https://online.stanford.edu/course/aml',
        },
      } as chrome.runtime.MessageSender;

      await sniffer.handleContentReport(99, report, sender);

      expect(addMediaSpy).toHaveBeenCalled();
      const addedItem = addMediaSpy.mock.calls[0]?.[0] as MediaItem;
      expect(addedItem.title).toBe('Advanced Machine Learning - Stanford Online');
    });

    it('handles MEDIA_DETECTED reports across subframes', async () => {
      const addMediaSpy = vi.spyOn(mediaStore, 'addMediaItem').mockResolvedValue(true);

      const report: MediaDetectedReport = {
        type: 'MEDIA_DETECTED',
        pageUrl: 'https://nested.frame.com',
        media: {
          url: 'https://nested.frame.com/video.mp4',
          title: '',
          source: 'video_tag',
          protocol: 'direct',
          drmDetected: false,
          width: 1920,
          height: 1080,
        },
      };

      const sender = {
        frameId: 12,
        tab: {
          id: 200,
          title: 'Conference Keynote 2026',
        },
      } as chrome.runtime.MessageSender;

      await sniffer.handleContentReport(200, report, sender);

      expect(addMediaSpy).toHaveBeenCalled();
      const addedItem = addMediaSpy.mock.calls[0]?.[0] as MediaItem;
      expect(addedItem.title).toBe('Conference Keynote 2026');
      expect(addedItem.qualities[0]?.width).toBe(1920);
      expect(addedItem.qualities[0]?.height).toBe(1080);
    });
  });

  describe('SPA Route Pruning', () => {
    it('prunes media items from previous pathnames on the same origin', async () => {
      const broadcastClearSpy = vi.spyOn(taskCoordinator, 'broadcastMediaClear').mockImplementation(() => {});
      const broadcastUpdateSpy = vi.spyOn(taskCoordinator, 'broadcastMediaUpdate').mockImplementation(() => {});

      // Add item from route 1
      const itemRoute1: MediaItem = {
        id: 'item-1',
        tabId: 30,
        kind: 'direct',
        url: 'https://spa.test/media/v1.mp4',
        title: 'Video 1',
        pageUrl: 'https://spa.test/watch/video-1',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      // Add item from route 2
      const itemRoute2: MediaItem = {
        id: 'item-2',
        tabId: 30,
        kind: 'direct',
        url: 'https://spa.test/media/v2.mp4',
        title: 'Video 2',
        pageUrl: 'https://spa.test/watch/video-2',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1100,
      };

      await store.addMediaItem(itemRoute1);
      await store.addMediaItem(itemRoute2);

      let items = await store.getTabMedia(30);
      expect(items.length).toBe(2);

      // User navigates to video-2 route
      await store.pruneStaleRouteMedia(30, 'https://spa.test/watch/video-2');

      items = await store.getTabMedia(30);
      expect(items.length).toBe(1);
      expect(items[0]?.title).toBe('Video 2');

      expect(broadcastClearSpy).toHaveBeenCalledWith(30);
      expect(broadcastUpdateSpy).toHaveBeenCalledWith(30, items[0]);
    });

    it('preserves two-stream Mediasite subframe items on parent LMS hash/tracking updates and prunes on course route change', async () => {
      const tabId = 77;
      await mediaStore.clearTabMedia(tabId);
      const localSniffer = new MediaSniffer();
      const sendMessageMock = chrome.tabs.sendMessage as ReturnType<typeof vi.fn>;
      sendMessageMock.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'));

      const canvasUrl = 'https://canvas.university.edu/courses/101/modules/items/501';
      const iframeUrl = 'https://mediasite.university.edu/Mediasite/Play/11112222333344445555666677778888';
      const report: MediasiteReport = {
        type: 'mediasiteOptions',
        pageUrl: iframeUrl,
        payload: {
          Presentation: {
            Id: '11112222333344445555666677778888',
            Title: 'Embedded Biology Lecture',
            Duration: 1800000,
            Streams: [
              {
                StreamType: 0,
                VideoUrls: [{ Location: 'https://cdn.mediasite.university.edu/bio/camera.m3u8' }],
              },
              {
                StreamType: 1,
                VideoUrls: [{ Location: 'https://cdn.mediasite.university.edu/bio/slides.m3u8' }],
              },
            ],
          },
        },
      };

      const sender = {
        frameId: 5,
        tab: {
          id: tabId,
          url: canvasUrl,
          title: 'BIO 101 - Week 5',
        },
      } as chrome.runtime.MessageSender;

      await localSniffer.handleContentReport(tabId, report, sender);

      const stored = (await mediaStore.getTabMedia(tabId)) as StoredMediaItem[];
      expect(stored).toHaveLength(2);
      for (const item of stored) {
        expect(item.pageUrl).toBe(iframeUrl);
        expect(item.tabUrl).toBe(canvasUrl);
        expect(item.frameId).toBe(5);
      }

      // Parent LMS page updates hash fragment and tracking query on the same route: both items survive.
      await localSniffer.onTabUpdated(tabId, { url: `${canvasUrl}#transcript` }, {
        url: `${canvasUrl}#transcript`,
      } as chrome.tabs.Tab);
      expect(await mediaStore.getTabMedia(tabId)).toHaveLength(2);
      expect(sendMessageMock).not.toHaveBeenCalled();

      await localSniffer.onTabUpdated(tabId, { url: `${canvasUrl}?utm_source=canvas_nav#transcript` }, {
        url: `${canvasUrl}?utm_source=canvas_nav#transcript`,
      } as chrome.tabs.Tab);
      expect(await mediaStore.getTabMedia(tabId)).toHaveLength(2);
      expect(sendMessageMock).not.toHaveBeenCalled();

      // Navigating the parent LMS tab to a different course page prunes old embedded items and notifies content scripts.
      const nextCanvasUrl = 'https://canvas.university.edu/courses/101/modules/items/502';
      await localSniffer.onTabUpdated(tabId, { url: nextCanvasUrl }, { url: nextCanvasUrl } as chrome.tabs.Tab);
      expect(await mediaStore.getTabMedia(tabId)).toHaveLength(0);
      expect(sendMessageMock).toHaveBeenCalledWith(tabId, {
        type: 'mediasiteRouteChanged',
        url: nextCanvasUrl,
      });

      await mediaStore.clearTabMedia(tabId);
    });

    it('falls back to chrome.tabs.get(tabId) to populate tabUrl when sender.tab.url is absent', async () => {
      const tabId = 78;
      await mediaStore.clearTabMedia(tabId);
      const localSniffer = new MediaSniffer();
      const canvasUrl = 'https://canvas.university.edu/courses/202/pages/week-1';
      const iframeUrl = 'https://mediasite.university.edu/Mediasite/Play/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

      (chrome.tabs.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: tabId,
        url: canvasUrl,
        title: 'CS 202',
      });

      await localSniffer.handleContentReport(
        tabId,
        {
          type: 'mediasiteOptions',
          pageUrl: iframeUrl,
          payload: {
            Presentation: {
              Id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              Title: 'CS 202 Lecture 1',
              Streams: [
                { StreamType: 0, VideoUrls: [{ Location: 'https://cdn.mediasite.university.edu/cs202/cam.m3u8' }] },
              ],
            },
          },
        },
        { frameId: 3 } as chrome.runtime.MessageSender,
      );

      const stored = (await mediaStore.getTabMedia(tabId)) as StoredMediaItem[];
      expect(stored).toHaveLength(1);
      expect(stored[0]?.pageUrl).toBe(iframeUrl);
      expect(stored[0]?.tabUrl).toBe(canvasUrl);

      await localSniffer.onTabUpdated(tabId, { url: `${canvasUrl}#notes` }, {
        url: `${canvasUrl}#notes`,
      } as chrome.tabs.Tab);
      expect(await mediaStore.getTabMedia(tabId)).toHaveLength(1);

      await mediaStore.clearTabMedia(tabId);
    });
  });

  describe('Reactive Streaming and Tab Guards', () => {
    it('broadcasts media update on add and clear on tab clear', async () => {
      const broadcastUpdateSpy = vi.spyOn(taskCoordinator, 'broadcastMediaUpdate').mockImplementation(() => {});
      const broadcastClearSpy = vi.spyOn(taskCoordinator, 'broadcastMediaClear').mockImplementation(() => {});

      const item: MediaItem = {
        id: 'm1',
        tabId: 44,
        kind: 'direct',
        url: 'https://site.com/video.mp4',
        title: 'Video',
        pageUrl: 'https://site.com',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      await store.addMediaItem(item);
      expect(broadcastUpdateSpy).toHaveBeenCalledWith(44, item);

      await store.clearTabMedia(44);
      expect(broadcastClearSpy).toHaveBeenCalledWith(44);
    });

    it('guards against invalid tabId <= 0', async () => {
      expect(await store.getTabMedia(-1)).toEqual([]);
      expect(await store.getTabMedia(0)).toEqual([]);

      const item: MediaItem = {
        id: 'inv',
        tabId: -5,
        kind: 'direct',
        url: 'https://site.com/video.mp4',
        title: 'Invalid',
        pageUrl: 'https://site.com',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      const result = await store.addMediaItem(item);
      expect(result).toBe(false);

      await store.clearTabMedia(-1);
      await store.pruneStaleRouteMedia(-1, 'https://site.com/path');
    });

    it('finds items across tabs using getItemById', async () => {
      const item: MediaItem = {
        id: 'target-item-uuid',
        tabId: 50,
        kind: 'direct',
        url: 'https://site.com/found.mp4',
        title: 'Found Video',
        pageUrl: 'https://site.com',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: 1000,
      };

      await store.addMediaItem(item);

      const found = await store.getItemById('target-item-uuid');
      expect(found).toBeDefined();
      expect(found?.title).toBe('Found Video');

      const notFound = await store.getItemById('non-existent');
      expect(notFound).toBeUndefined();
    });
  });
});
