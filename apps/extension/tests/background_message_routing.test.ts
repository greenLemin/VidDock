import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BgRequest, ContentReport, MediaItem, Settings } from '@viddock/shared';
import { DEFAULT_SETTINGS } from '@viddock/shared';
import { mediaStore } from '../src/background/media_store.ts';
import { nativeClient } from '../src/background/native_client.ts';
import { sniffer } from '../src/background/sniffer.ts';
import { taskCoordinator } from '../src/background/task_coordinator.ts';
import {
  handleNotificationClick,
  handlePermissionsAdded,
  handlePermissionsRemoved,
  handleRuntimeMessage,
  handleUiPortConnection,
  registerWebRequestListeners,
} from '../src/background/index.ts';

interface MockChrome {
  runtime: {
    id: string;
    getURL: ReturnType<typeof vi.fn>;
    onInstalled: { addListener: ReturnType<typeof vi.fn> };
    onStartup: { addListener: ReturnType<typeof vi.fn> };
    onConnect: { addListener: ReturnType<typeof vi.fn> };
    onMessage: { addListener: ReturnType<typeof vi.fn> };
  };
  alarms: {
    onAlarm: { addListener: ReturnType<typeof vi.fn> };
  };
  tabs: {
    query: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    onUpdated: { addListener: ReturnType<typeof vi.fn> };
    onRemoved: { addListener: ReturnType<typeof vi.fn> };
    onActivated: { addListener: ReturnType<typeof vi.fn> };
  };
  windows: {
    update: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  webRequest: {
    onBeforeRequest: { addListener: ReturnType<typeof vi.fn> };
    onHeadersReceived: { addListener: ReturnType<typeof vi.fn> };
  };
  notifications: {
    onClicked: { addListener: ReturnType<typeof vi.fn> };
    onButtonClicked: { addListener: ReturnType<typeof vi.fn> };
  };
  scripting: {
    executeScript: ReturnType<typeof vi.fn>;
  };
  permissions: {
    contains: ReturnType<typeof vi.fn>;
    request: ReturnType<typeof vi.fn>;
    onAdded: { addListener: ReturnType<typeof vi.fn> };
    onRemoved: { addListener: ReturnType<typeof vi.fn> };
  };
}

interface TestResponse<T = Record<string, unknown>> {
  ok: boolean;
  data: T;
  error?: string;
}

interface StateData {
  tabId: number;
  tabTitle: string;
  items: MediaItem[];
  native: { connected: boolean; version?: string };
}

const extensionSender = {
  id: 'viddock-id',
  url: 'chrome-extension://viddock-id/popup/index.html',
} as chrome.runtime.MessageSender;

describe('Background Message Routing & Handlers', () => {
  let mockChrome: MockChrome;

  beforeEach(() => {
    vi.restoreAllMocks();

    mockChrome = {
      runtime: {
        id: 'viddock-id',
        getURL: vi.fn((path: string) => `chrome-extension://viddock-id/${path}`),
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onConnect: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
      },
      alarms: {
        onAlarm: { addListener: vi.fn() },
      },
      tabs: {
        query: vi.fn(),
        get: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        sendMessage: vi.fn().mockResolvedValue({ ok: true }),
        onUpdated: { addListener: vi.fn() },
        onRemoved: { addListener: vi.fn() },
        onActivated: { addListener: vi.fn() },
      },
      windows: {
        update: vi.fn(),
        create: vi.fn(),
      },
      webRequest: {
        onBeforeRequest: { addListener: vi.fn() },
        onHeadersReceived: { addListener: vi.fn() },
      },
      notifications: {
        onClicked: { addListener: vi.fn() },
        onButtonClicked: { addListener: vi.fn() },
      },
      scripting: {
        executeScript: vi.fn().mockResolvedValue([]),
      },
      permissions: {
        contains: vi.fn().mockResolvedValue(false),
        request: vi.fn().mockResolvedValue(true),
        onAdded: { addListener: vi.fn() },
        onRemoved: { addListener: vi.fn() },
      },
    };

    (globalThis as Record<string, unknown>).chrome = mockChrome;
  });

  describe('handleRuntimeMessage - Content Reports', () => {
    it('routes MEDIA_DETECTED reports to sniffer when tabId is valid', async () => {
      const snifferSpy = vi.spyOn(sniffer, 'handleContentReport').mockResolvedValue();
      const message: ContentReport = {
        type: 'MEDIA_DETECTED',
        media: {
          url: 'https://example.com/video.mp4',
          title: 'Video Title',
          source: 'video_tag',
          protocol: 'direct',
          drmDetected: false,
        },
      };
      const sender = { tab: { id: 42, url: 'https://example.com', title: 'Example' } } as chrome.runtime.MessageSender;

      const responsePromise = new Promise<unknown>((resolve) => {
        const keepsChannelOpen = handleRuntimeMessage(message, sender, (res) => resolve(res));
        expect(keepsChannelOpen).toBe(true);
      });

      const res = await responsePromise;
      expect(res).toEqual({ ok: true });
      expect(snifferSpy).toHaveBeenCalledWith(42, message, sender);
    });

    it('routes domMedia reports to sniffer', async () => {
      const snifferSpy = vi.spyOn(sniffer, 'handleContentReport').mockResolvedValue();
      const message: ContentReport = {
        type: 'domMedia',
        pageTitle: 'Test Page',
        pageUrl: 'https://example.com',
        media: [
          {
            url: 'https://example.com/stream.m3u8',
            kind: 'video',
            poster: 'https://example.com/poster.jpg',
            duration: 120,
          },
        ],
      };
      const sender = { tab: { id: 7, url: 'https://example.com' } } as chrome.runtime.MessageSender;

      const responsePromise = new Promise<unknown>((resolve) => {
        handleRuntimeMessage(message, sender, (res) => resolve(res));
      });

      const res = await responsePromise;
      expect(res).toEqual({ ok: true });
      expect(snifferSpy).toHaveBeenCalledWith(7, message, sender);
    });

    it('rejects content reports when tabId is <= 0 or missing', () => {
      const snifferSpy = vi.spyOn(sniffer, 'handleContentReport');
      const message: ContentReport = {
        type: 'MEDIA_DETECTED',
        media: {
          url: 'https://example.com/video.mp4',
          title: 'Video',
          source: 'video_tag',
          protocol: 'direct',
          drmDetected: false,
        },
      };
      const sender = { tab: { id: 0 } } as chrome.runtime.MessageSender;

      let response: unknown = null;
      const keepsChannelOpen = handleRuntimeMessage(message, sender, (res) => {
        response = res;
      });

      expect(keepsChannelOpen).toBe(false);
      expect(response).toEqual({ ok: false, error: 'Invalid tab ID' });
      expect(snifferSpy).not.toHaveBeenCalled();
    });

    it('rejects content reports when sender has no tab info', () => {
      const message: ContentReport = {
        type: 'domMedia',
        pageTitle: 'Test',
        pageUrl: 'https://example.com',
        media: [],
      };
      const sender = {} as chrome.runtime.MessageSender;

      let response: unknown = null;
      handleRuntimeMessage(message, sender, (res) => {
        response = res;
      });

      expect(response).toEqual({ ok: false, error: 'Invalid tab ID' });
    });
  });

  describe('handleRuntimeMessage - Background Requests', () => {
    it('handles getState with specified tabId', async () => {
      const dummyItem = { id: 'media-1', url: 'https://example.com/1.mp4', title: 'Video 1' } as unknown as MediaItem;
      vi.spyOn(mediaStore, 'getTabMedia').mockResolvedValue([dummyItem]);
      vi.spyOn(taskCoordinator, 'getTasks').mockReturnValue([]);
      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue({
        ...DEFAULT_SETTINGS,
        outputDir: 'C:/Downloads',
        maxSimultaneous: 3,
        theme: 'dark',
      });
      vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: true, version: '1.0.0' });

      mockChrome.tabs.get.mockResolvedValue({ id: 10, title: 'My Tab', url: 'https://tab.test' });

      const req: BgRequest = { type: 'getState', tabId: 10 };
      const res = await new Promise<TestResponse<StateData>>((resolve) => {
        handleRuntimeMessage(req, extensionSender, (response) => resolve(response as TestResponse<StateData>));
      });

      expect(res.ok).toBe(true);
      expect(res.data.tabId).toBe(10);
      expect(res.data.tabTitle).toBe('My Tab');
      expect(res.data.items).toEqual([dummyItem]);
      expect(res.data.native.connected).toBe(true);
    });

    it('handles getState when tabId is omitted by querying active tab', async () => {
      mockChrome.tabs.query.mockResolvedValue([{ id: 88, title: 'Active Window Tab', url: 'https://active.test' }]);
      vi.spyOn(mediaStore, 'getTabMedia').mockResolvedValue([]);
      vi.spyOn(taskCoordinator, 'getTasks').mockReturnValue([]);
      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
      vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: false, error: 'Disconnected' });

      const req: BgRequest = { type: 'getState' };
      const res = await new Promise<TestResponse<StateData>>((resolve) => {
        handleRuntimeMessage(req, extensionSender, (response) => resolve(response as TestResponse<StateData>));
      });

      expect(res.ok).toBe(true);
      expect(res.data.tabId).toBe(88);
      expect(res.data.tabTitle).toBe('Active Window Tab');
    });

    it('handles refresh with valid tabId by messaging content scripts without calling scripting', async () => {
      const clearSpy = vi.spyOn(mediaStore, 'clearTabMedia').mockResolvedValue();
      const req: BgRequest = { type: 'refresh', tabId: 12 };

      const res = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage(req, extensionSender, (response) => resolve(response as TestResponse));
      });

      expect(res.ok).toBe(true);
      expect(clearSpy).toHaveBeenCalledWith(12);
      expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(12, { type: 'rescan' });
      expect(mockChrome.scripting.executeScript).not.toHaveBeenCalled();
    });

    it('falls back to chrome.scripting.executeScript on refresh only when messaging fails and scripting is granted', async () => {
      const clearSpy = vi.spyOn(mediaStore, 'clearTabMedia').mockResolvedValue();
      mockChrome.tabs.sendMessage.mockRejectedValueOnce(new Error('Receiving end does not exist'));
      mockChrome.permissions.contains.mockResolvedValueOnce(true);

      const req: BgRequest = { type: 'refresh', tabId: 12 };
      const res = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage(req, extensionSender, (response) => resolve(response as TestResponse));
      });

      expect(res.ok).toBe(true);
      expect(clearSpy).toHaveBeenCalledWith(12);
      expect(mockChrome.permissions.contains).toHaveBeenCalledWith({ permissions: ['scripting'] });
      expect(mockChrome.scripting.executeScript).toHaveBeenCalledWith({
        target: { tabId: 12, allFrames: true },
        files: ['content_video.js', 'content_mediasite.js'],
      });
    });

    it('skips chrome.scripting.executeScript on refresh when messaging fails and scripting is not granted', async () => {
      vi.spyOn(mediaStore, 'clearTabMedia').mockResolvedValue();
      mockChrome.tabs.sendMessage.mockRejectedValueOnce(new Error('Receiving end does not exist'));
      mockChrome.permissions.contains.mockResolvedValueOnce(false);

      const req: BgRequest = { type: 'refresh', tabId: 12 };
      const res = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage(req, extensionSender, (response) => resolve(response as TestResponse));
      });

      expect(res.ok).toBe(true);
      expect(mockChrome.permissions.contains).toHaveBeenCalledWith({ permissions: ['scripting'] });
      expect(mockChrome.scripting.executeScript).not.toHaveBeenCalled();
    });

    it('rejects refresh when tabId <= 0', async () => {
      const req: BgRequest = { type: 'refresh', tabId: 0 };
      const res = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage(req, extensionSender, (response) => resolve(response as TestResponse));
      });

      expect(res.ok).toBe(false);
      expect(res.error).toBe('Invalid tab ID');
    });

    it('handles startDownload', async () => {
      const startDownloadSpy = vi.spyOn(taskCoordinator, 'startDownload').mockResolvedValue({ taskId: 'task-123' });
      const req: BgRequest = {
        type: 'startDownload',
        params: {
          itemId: 'item-123',
        },
      };

      const res = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage(req, extensionSender, (response) => resolve(response as TestResponse));
      });

      expect(res.ok).toBe(true);
      expect(res.data).toEqual({ taskId: 'task-123' });
      expect(startDownloadSpy).toHaveBeenCalledWith(req.params);
    });

    it('handles taskAction and clearCompleted', async () => {
      const actionSpy = vi.spyOn(taskCoordinator, 'handleTaskAction').mockResolvedValue();
      const clearSpy = vi.spyOn(taskCoordinator, 'clearCompleted').mockResolvedValue();

      const actionRes = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage({ type: 'taskAction', taskId: 'task-1', action: 'pause' }, extensionSender, (r) =>
          resolve(r as TestResponse),
        );
      });
      expect(actionRes.ok).toBe(true);
      expect(actionSpy).toHaveBeenCalledWith('task-1', 'pause');

      const clearRes = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage({ type: 'clearCompleted' }, extensionSender, (r) => resolve(r as TestResponse));
      });
      expect(clearRes.ok).toBe(true);
      expect(clearSpy).toHaveBeenCalled();
    });

    it('handles getSettings and setSettings', async () => {
      const currentSettings: Settings = { ...DEFAULT_SETTINGS, outputDir: '/downloads', maxSimultaneous: 2 };
      const updatedSettings: Settings = { ...DEFAULT_SETTINGS, outputDir: '/downloads/custom', maxSimultaneous: 5 };

      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(currentSettings);
      const setSpy = vi.spyOn(taskCoordinator, 'setSettings').mockResolvedValue(updatedSettings);

      const getRes = await new Promise<TestResponse<Settings>>((resolve) => {
        handleRuntimeMessage({ type: 'getSettings' }, extensionSender, (r) => resolve(r as TestResponse<Settings>));
      });
      expect(getRes.ok).toBe(true);
      expect(getRes.data).toEqual(currentSettings);

      const setRes = await new Promise<TestResponse<Settings>>((resolve) => {
        handleRuntimeMessage({ type: 'setSettings', settings: { maxSimultaneous: 5 } }, extensionSender, (r) =>
          resolve(r as TestResponse<Settings>),
        );
      });
      expect(setRes.ok).toBe(true);
      expect(setRes.data).toEqual(updatedSettings);
      expect(setSpy).toHaveBeenCalledWith({ maxSimultaneous: 5 });
    });

    it('handles nativeStatus and native RPC calls', async () => {
      vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: true, version: '1.2.3' });
      const sendReqSpy = vi.spyOn(nativeClient, 'sendRequest').mockImplementation(async (req: { type: string }) => {
        if (req.type === 'diagnostics') return { ffmpeg: true };
        if (req.type === 'cache.info') return { size: 1024 };
        if (req.type === 'cache.clear') return { cleared: true };
        return {};
      });

      const statusRes = await new Promise<TestResponse<{ connected: boolean; version?: string }>>((resolve) => {
        handleRuntimeMessage({ type: 'nativeStatus' }, extensionSender, (r) =>
          resolve(r as TestResponse<{ connected: boolean; version?: string }>),
        );
      });
      expect(statusRes.ok).toBe(true);
      expect(statusRes.data.version).toBe('1.2.3');

      const diagRes = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage({ type: 'diagnostics' }, extensionSender, (r) => resolve(r as TestResponse));
      });
      expect(diagRes.ok).toBe(true);
      expect(diagRes.data).toEqual({ ffmpeg: true });

      const infoRes = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage({ type: 'cacheInfo' }, extensionSender, (r) => resolve(r as TestResponse));
      });
      expect(infoRes.ok).toBe(true);
      expect(infoRes.data).toEqual({ size: 1024 });

      const clearRes = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage({ type: 'cacheClear' }, extensionSender, (r) => resolve(r as TestResponse));
      });
      expect(clearRes.ok).toBe(true);
      expect(clearRes.data).toEqual({ cleared: true });
      expect(sendReqSpy).toHaveBeenCalledTimes(3);
    });

    it('returns error on unhandled request type', async () => {
      const res = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage({ type: 'unknown_action' } as unknown as BgRequest, extensionSender, (r) =>
          resolve(r as TestResponse),
        );
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('Unhandled request type: unknown_action');
    });

    it('catches and reports thrown error within async handler', async () => {
      vi.spyOn(taskCoordinator, 'startDownload').mockRejectedValue(new Error('Native client unavailable'));
      const res = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage(
          {
            type: 'startDownload',
            params: { itemId: 'item-error' },
          },
          extensionSender,
          (r) => resolve(r as TestResponse),
        );
      });
      expect(res.ok).toBe(false);
      expect(res.error).toBe('Native client unavailable');
    });
  });

  describe('handleUiPortConnection', () => {
    it('registers port with taskCoordinator when port name is viddock-ui and the sender is an extension page', () => {
      const registerSpy = vi.spyOn(taskCoordinator, 'registerUiPort').mockImplementation(() => {});
      const port = {
        name: 'viddock-ui',
        sender: extensionSender,
        disconnect: vi.fn(),
        onDisconnect: { addListener: vi.fn() },
      } as unknown as chrome.runtime.Port;

      handleUiPortConnection(port);
      expect(registerSpy).toHaveBeenCalledWith(port);
    });

    it('rejects and disconnects a viddock-ui port opened by a content-script-shaped sender', () => {
      const registerSpy = vi.spyOn(taskCoordinator, 'registerUiPort');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const disconnect = vi.fn();
      const port = {
        name: 'viddock-ui',
        sender: { id: 'viddock-id', tab: { id: 5 }, url: 'https://example.com/page' },
        disconnect,
        onDisconnect: { addListener: vi.fn() },
      } as unknown as chrome.runtime.Port;

      handleUiPortConnection(port);
      expect(registerSpy).not.toHaveBeenCalled();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalled();
    });

    it('ignores ports with other names', () => {
      const registerSpy = vi.spyOn(taskCoordinator, 'registerUiPort');
      const port = { name: 'other-channel' } as unknown as chrome.runtime.Port;

      handleUiPortConnection(port);
      expect(registerSpy).not.toHaveBeenCalled();
    });
  });

  describe('WebRequest listener registration', () => {
    it('limits webRequest listeners to media-relevant request types without requestBody', () => {
      registerWebRequestListeners();

      expect(mockChrome.webRequest.onBeforeRequest.addListener).toHaveBeenCalledWith(sniffer.onBeforeRequest, {
        urls: ['<all_urls>'],
        types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media'],
      });
      expect(mockChrome.webRequest.onHeadersReceived.addListener).toHaveBeenCalledWith(
        expect.any(Function),
        { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media'] },
        ['responseHeaders'],
      );
    });
  });

  describe('Optional notifications permission listener registration', () => {
    it('attaches notification click listeners when notifications permission is added', () => {
      handlePermissionsRemoved({ permissions: ['notifications'] });
      handlePermissionsAdded({ permissions: ['notifications'] });

      expect(mockChrome.notifications.onClicked.addListener).toHaveBeenCalledWith(handleNotificationClick);
      expect(mockChrome.notifications.onButtonClicked.addListener).toHaveBeenCalledWith(expect.any(Function));
    });
  });

  describe('handleNotificationClick', () => {
    it('focuses existing dashboard tab if one is open', async () => {
      mockChrome.tabs.query.mockResolvedValue([
        { id: 456, windowId: 789, url: 'chrome-extension://viddock-id/dashboard/index.html' },
      ]);
      mockChrome.tabs.update.mockResolvedValue({});
      mockChrome.windows.update.mockResolvedValue({});

      await handleNotificationClick();

      expect(mockChrome.tabs.update).toHaveBeenCalledWith(456, { active: true });
      expect(mockChrome.windows.update).toHaveBeenCalledWith(789, { focused: true });
      expect(mockChrome.tabs.create).not.toHaveBeenCalled();
    });

    it('creates a new tab if no dashboard tab is currently open', async () => {
      mockChrome.tabs.query.mockResolvedValue([]);
      mockChrome.tabs.create.mockResolvedValue({});

      await handleNotificationClick();

      expect(mockChrome.tabs.create).toHaveBeenCalledWith({
        url: 'chrome-extension://viddock-id/dashboard/index.html',
      });
    });
  });
});
