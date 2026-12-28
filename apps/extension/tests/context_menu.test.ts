import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem, Settings } from '@viddock/shared';
import { DEFAULT_SETTINGS } from '@viddock/shared';
import { handleContextMenuClick } from '../src/background/index.ts';
import {
  CONTEXT_MENU_MEDIA_ID,
  CONTEXT_MENU_PAGE_ID,
  lifecycle,
  registerContextMenus,
} from '../src/background/lifecycle.ts';
import { mediaStore } from '../src/background/media_store.ts';
import { isSupportedMediaUrl, sniffer } from '../src/background/sniffer.ts';
import { HostNotInstalledError, taskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

function makeMediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'media_test_1',
    tabId: 1,
    kind: 'direct',
    url: 'https://cdn.example.com/videos/sample.mp4',
    title: 'Sample Video',
    pageUrl: 'https://example.com/watch',
    qualities: [{ id: 'direct0', label: 'Original', ref: 'https://cdn.example.com/videos/sample.mp4' }],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now(),
    ...overrides,
  };
}

describe('Context Menu Download Actions', () => {
  let createdMenus: Map<string, chrome.contextMenus.CreateProperties>;
  let removeAllSpy: ReturnType<typeof vi.fn>;
  let createMenuSpy: ReturnType<typeof vi.fn>;
  let onClickedAddListenerSpy: ReturnType<typeof vi.fn>;
  let notificationCreateSpy: ReturnType<typeof vi.fn>;
  let tabsCreateSpy: ReturnType<typeof vi.fn>;
  let tabsQuerySpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    const { mockChrome } = setupChromeMock();

    createdMenus = new Map();
    removeAllSpy = vi.fn((cb?: () => void) => {
      createdMenus.clear();
      cb?.();
    });
    createMenuSpy = vi.fn((props: chrome.contextMenus.CreateProperties, cb?: () => void) => {
      if (props.id) {
        createdMenus.set(String(props.id), props);
      }
      cb?.();
      return props.id ?? '';
    });
    onClickedAddListenerSpy = vi.fn();
    notificationCreateSpy = vi.fn().mockResolvedValue('viddock_ctx_1');
    tabsCreateSpy = vi.fn().mockResolvedValue({ id: 99 });
    tabsQuerySpy = vi.fn().mockImplementation(async (q?: chrome.tabs.QueryInfo) => {
      if (q?.url) return [];
      return [{ id: 1, active: true, url: 'https://example.com/watch', title: 'Watch Page' }];
    });

    (mockChrome as Record<string, unknown>).contextMenus = {
      removeAll: removeAllSpy,
      create: createMenuSpy,
      onClicked: {
        addListener: onClickedAddListenerSpy,
      },
    };
    mockChrome.notifications.create = notificationCreateSpy as unknown as typeof mockChrome.notifications.create;
    mockChrome.tabs.create = tabsCreateSpy as unknown as typeof mockChrome.tabs.create;
    mockChrome.tabs.query = tabsQuerySpy as unknown as typeof mockChrome.tabs.query;
    (mockChrome as Record<string, unknown>).windows = {
      create: vi.fn().mockResolvedValue({ id: 1 }),
      update: vi.fn().mockResolvedValue({ id: 1 }),
    };

    await mediaStore.clearTabMedia(1);
    await mediaStore.clearTabMedia(2);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('Menu registration (lifecycle.ts)', () => {
    it('registers media and page context menu items idempotently on install and startup', async () => {
      vi.spyOn(taskCoordinator, 'init').mockResolvedValue();

      await lifecycle.onInstalled({ reason: 'install' as chrome.runtime.OnInstalledReason });
      expect(removeAllSpy).toHaveBeenCalledTimes(1);
      expect(createMenuSpy).toHaveBeenCalledTimes(2);
      expect(Array.from(createdMenus.keys())).toEqual([CONTEXT_MENU_MEDIA_ID, CONTEXT_MENU_PAGE_ID]);
      expect(createdMenus.get(CONTEXT_MENU_MEDIA_ID)).toMatchObject({
        id: 'viddock-download-media',
        contexts: ['video', 'audio', 'link'],
      });
      expect(createdMenus.get(CONTEXT_MENU_PAGE_ID)).toMatchObject({
        id: 'viddock-download-page',
        contexts: ['page'],
      });

      // Calling onStartup clears and re-creates without duplicates
      await lifecycle.onStartup();
      expect(removeAllSpy).toHaveBeenCalledTimes(2);
      expect(createMenuSpy).toHaveBeenCalledTimes(4);
      expect(createdMenus.size).toBe(2);
    });

    it('supports promise-based removeAll implementations', async () => {
      (chrome.contextMenus as unknown as { removeAll: ReturnType<typeof vi.fn> }).removeAll = vi
        .fn()
        .mockImplementation(async () => {
          createdMenus.clear();
        });

      await registerContextMenus();
      expect(createdMenus.size).toBe(2);
    });
  });

  describe('MV3 top-level listener wiring (background/index.ts)', () => {
    it('registers chrome.contextMenus.onClicked synchronously at module load', async () => {
      vi.resetModules();
      await import('../src/background/index.ts');
      expect(onClickedAddListenerSpy).toHaveBeenCalledTimes(1);
      expect(typeof onClickedAddListenerSpy.mock.calls[0]?.[0]).toBe('function');
    });
  });

  describe('viddock-download-media click handling', () => {
    it('matches cached tab media via dedupeKey and starts download with saved user defaults', async () => {
      const item = makeMediaItem({
        id: 'media_hls_1',
        kind: 'hls',
        url: 'https://cdn.example.com/hls/master.m3u8?token=old_token',
        qualities: [
          { id: 'q1080', label: '1080p', height: 1080, ref: 'https://cdn.example.com/hls/1080.m3u8' },
          { id: 'q720', label: '720p', height: 720, ref: 'https://cdn.example.com/hls/720.m3u8' },
        ],
      });
      await mediaStore.addMediaItem(item);

      const savedSettings: Settings = {
        ...DEFAULT_SETTINGS,
        preferredQuality: 720,
        container: 'mkv',
        subtitleMode: 'none',
      };
      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(savedSettings);
      const startSpy = vi.spyOn(taskCoordinator, 'startDownload').mockResolvedValue({ taskId: 'task_1' });

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_MEDIA_ID,
          editable: false,
          pageUrl: 'https://example.com/watch',
          linkUrl: 'https://cdn.example.com/hls/master.m3u8?token=fresh_token',
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).toHaveBeenCalledWith({
        itemId: 'media_hls_1',
        qualityId: 'q720',
        container: 'mkv',
        subtitleIds: [],
      });
    });

    it('ingests an uncached direct media URL and starts downloading it', async () => {
      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
      const startSpy = vi.spyOn(taskCoordinator, 'startDownload').mockResolvedValue({ taskId: 'task_direct_1' });

      const directUrl = 'https://cdn.example.com/files/lecture-01.mp4';
      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_MEDIA_ID,
          editable: false,
          pageUrl: 'https://example.com/course',
          srcUrl: directUrl,
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(startSpy).toHaveBeenCalledTimes(1);
      const stored = await mediaStore.getTabMedia(1);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.url).toBe(directUrl);
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: stored[0]?.id,
          qualityId: 'direct0',
          container: DEFAULT_SETTINGS.container,
        }),
      );
    });

    it('ingests an uncached HLS manifest URL and starts downloading it', async () => {
      const playlist = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720',
        '720p.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=854x480',
        '480p.m3u8',
      ].join('\n');
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(playlist, {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          }),
        ),
      );
      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
      const startSpy = vi.spyOn(taskCoordinator, 'startDownload').mockResolvedValue({ taskId: 'task_hls_1' });

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_MEDIA_ID,
          editable: false,
          pageUrl: 'https://example.com/watch',
          linkUrl: 'https://cdn.example.com/streams/master.m3u8',
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(startSpy).toHaveBeenCalledTimes(1);
      const stored = await mediaStore.getTabMedia(1);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.kind).toBe('hls');
    });

    it('rejects non-HTTP(S) URLs (blob:, data:, javascript:, file:, chrome:) without starting a task', async () => {
      const ingestSpy = vi.spyOn(sniffer, 'ingestMediaUrl');
      const startSpy = vi.spyOn(taskCoordinator, 'startDownload');

      const blockedUrls = [
        'blob:https://example.com/1234-5678',
        'javascript:void(0)',
        'data:video/mp4;base64,AAAA',
        'file:///Users/test/video.mp4',
        'chrome://settings',
      ];

      for (const badUrl of blockedUrls) {
        expect(isSupportedMediaUrl(badUrl)).toBe(false);
        await handleContextMenuClick(
          {
            menuItemId: CONTEXT_MENU_MEDIA_ID,
            editable: false,
            pageUrl: 'https://example.com/watch',
            srcUrl: badUrl,
          },
          { id: 1 } as chrome.tabs.Tab,
        );
      }

      expect(ingestSpy).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
      expect(notificationCreateSpy).toHaveBeenCalledTimes(blockedUrls.length);
    });

    it('rejects unsupported/DRM cached items without starting a task', async () => {
      const drmItem = makeMediaItem({
        id: 'media_drm_1',
        kind: 'hls',
        url: 'https://cdn.example.com/protected/master.m3u8',
        unsupportedReason: 'DRM-protected stream (Widevine) cannot be downloaded.',
      });
      await mediaStore.addMediaItem(drmItem);

      const startSpy = vi.spyOn(taskCoordinator, 'startDownload');

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_MEDIA_ID,
          editable: false,
          pageUrl: 'https://example.com/watch',
          linkUrl: drmItem.url,
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(startSpy).not.toHaveBeenCalled();
      expect(notificationCreateSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^viddock_ctx_/),
        expect.objectContaining({
          message: drmItem.unsupportedReason,
        }),
      );
    });

    it('notifies and skips non-media HTTP links', async () => {
      const startSpy = vi.spyOn(taskCoordinator, 'startDownload');

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_MEDIA_ID,
          editable: false,
          pageUrl: 'https://example.com/',
          linkUrl: 'https://example.com/about',
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(startSpy).not.toHaveBeenCalled();
      expect(notificationCreateSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('viddock-download-page click handling', () => {
    it('starts download directly when a single downloadable stream exists on the tab', async () => {
      const item = makeMediaItem({ id: 'media_single_1' });
      await mediaStore.addMediaItem(item);

      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
      const startSpy = vi.spyOn(taskCoordinator, 'startDownload').mockResolvedValue({ taskId: 'task_page_1' });

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_PAGE_ID,
          editable: false,
          pageUrl: 'https://example.com/watch',
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: 'media_single_1',
        }),
      );
      expect(tabsCreateSpy).not.toHaveBeenCalled();
    });

    it('starts download directly when a single Mediasite presentation group exists on the tab', async () => {
      const camera = makeMediaItem({
        id: 'ms_cam_1',
        kind: 'hls',
        url: 'https://mediasite.edu/stream/camera.m3u8',
        source: 'mediasite',
        groupId: 'pres_cs101',
        trackLabel: 'Camera',
        hasVideo: true,
      });
      const slides = makeMediaItem({
        id: 'ms_slides_1',
        kind: 'hls',
        url: 'https://mediasite.edu/stream/slides.m3u8',
        source: 'mediasite',
        groupId: 'pres_cs101',
        trackLabel: 'Slides',
        hasVideo: true,
      });
      await mediaStore.addMediaItem(camera);
      await mediaStore.addMediaItem(slides);

      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue({
        ...DEFAULT_SETTINGS,
        dualStreamLayout: 'pip',
      });
      const startSpy = vi.spyOn(taskCoordinator, 'startDownload').mockResolvedValue({ taskId: 'task_ms_1' });

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_PAGE_ID,
          editable: false,
          pageUrl: 'https://mediasite.edu/Play/cs101',
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: 'ms_cam_1',
          layout: 'pip',
        }),
      );
    });

    it('falls back to notification and dashboard when multiple distinct streams exist', async () => {
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'media_a', url: 'https://cdn.example.com/a.mp4', title: 'Video A' }),
      );
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'media_b', url: 'https://cdn.example.com/b.mp4', title: 'Video B' }),
      );

      const startSpy = vi.spyOn(taskCoordinator, 'startDownload');

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_PAGE_ID,
          editable: false,
          pageUrl: 'https://example.com/gallery',
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(startSpy).not.toHaveBeenCalled();
      expect(notificationCreateSpy).toHaveBeenCalledTimes(1);
      expect(tabsCreateSpy).toHaveBeenCalledWith({
        url: 'chrome-extension://viddock-extension/dashboard/index.html',
      });
    });

    it('notifies and skips download when page has zero streams or only DRM streams', async () => {
      const startSpy = vi.spyOn(taskCoordinator, 'startDownload');

      // Zero streams
      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_PAGE_ID,
          editable: false,
          pageUrl: 'https://example.com/empty',
        },
        { id: 1 } as chrome.tabs.Tab,
      );
      expect(startSpy).not.toHaveBeenCalled();
      expect(notificationCreateSpy).toHaveBeenCalledTimes(1);

      // Only DRM stream
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'media_drm_only',
          url: 'https://cdn.example.com/drm.mpd',
          kind: 'dash',
          unsupportedReason: 'DRM-protected DASH stream',
        }),
      );

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_PAGE_ID,
          editable: false,
          pageUrl: 'https://example.com/drm',
        },
        { id: 1 } as chrome.tabs.Tab,
      );
      expect(startSpy).not.toHaveBeenCalled();
      expect(notificationCreateSpy).toHaveBeenLastCalledWith(
        expect.stringMatching(/^viddock_ctx_/),
        expect.objectContaining({
          message: 'DRM-protected DASH stream',
        }),
      );
    });

    it('surfaces notification and opens dashboard when startDownload throws HostNotInstalledError', async () => {
      const hlsItem = makeMediaItem({
        id: 'media_hls_host_missing',
        kind: 'hls',
        url: 'https://cdn.example.com/live/master.m3u8',
      });
      await mediaStore.addMediaItem(hlsItem);

      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
      vi.spyOn(taskCoordinator, 'startDownload').mockRejectedValue(new HostNotInstalledError());

      await handleContextMenuClick(
        {
          menuItemId: CONTEXT_MENU_PAGE_ID,
          editable: false,
          pageUrl: 'https://example.com/watch',
        },
        { id: 1 } as chrome.tabs.Tab,
      );

      expect(notificationCreateSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^viddock_ctx_/),
        expect.objectContaining({
          title: 'VidDock Companion Required',
        }),
      );
      expect(tabsCreateSpy).toHaveBeenCalledWith({
        url: 'chrome-extension://viddock-extension/dashboard/index.html',
      });
    });
  });
});
