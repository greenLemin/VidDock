import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, MediaItem, NativeDownloadRequest, NativeStatus, TaskInfo } from '@viddock/shared';
import { DEFAULT_SETTINGS, emptyProgress } from '@viddock/shared';
import {
  buildCookieHeader,
  collectCookiesForRequest,
  collectHlsResourceUrls,
  hlsManifestUrlsForDownload,
  requestUrlsForDownload,
} from '../src/background/cookies.ts';
import { mediaStore } from '../src/background/media_store.ts';
import { type NativeClient } from '../src/background/native_client.ts';
import { TaskCoordinator } from '../src/background/task_coordinator.ts';
import { createMockPort, setupChromeMock } from './mocks/chrome.ts';

interface SentRequest {
  type: string;
  request?: NativeDownloadRequest;
  taskId?: string;
  maxSimultaneous?: number;
}

class MockNativeClient {
  private taskListeners = new Set<(task: TaskInfo) => void>();
  private statusListeners = new Set<(status: NativeStatus) => void>();
  requests: SentRequest[] = [];
  connected = false;

  onTaskUpdate(listener: (task: TaskInfo) => void): () => void {
    this.taskListeners.add(listener);
    return () => this.taskListeners.delete(listener);
  }

  onStatusChange(listener: (status: NativeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  getStatus(): NativeStatus {
    return { connected: this.connected };
  }

  async sendRequest<T = unknown>(request: SentRequest): Promise<T> {
    this.requests.push(request);
    return {} as T;
  }

  simulateStatusChange(status: NativeStatus): void {
    this.connected = status.connected;
    for (const listener of this.statusListeners) listener(status);
  }

  simulateTaskUpdate(task: TaskInfo): void {
    for (const listener of this.taskListeners) listener(task);
  }

  startRequests(): NativeDownloadRequest[] {
    return this.requests
      .filter((request) => request.type === 'download.start' && request.request)
      .map((request) => request.request!);
  }
}

function cookieFor(url: string, name: string, value: string, path = '/'): chrome.cookies.Cookie {
  const parsed = new URL(url);
  return {
    name,
    value,
    path,
    domain: parsed.hostname,
    hostOnly: true,
    secure: parsed.protocol === 'https:',
    session: false,
    storeId: '0',
    httpOnly: false,
    sameSite: 'unspecified',
  } as chrome.cookies.Cookie;
}

function makeMediaItem(partial: Partial<MediaItem> & { id: string; url: string; kind: MediaItem['kind'] }): MediaItem {
  return {
    tabId: 1,
    title: 'Hardening Test Video',
    pageUrl: 'https://portal.example.com/watch',
    qualities: [{ id: 'q1', label: '1080p', ref: partial.url }],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now(),
    ...partial,
  };
}

function makeChromeDownloadItem(
  partial: Partial<chrome.downloads.DownloadItem> & { id: number },
): chrome.downloads.DownloadItem {
  return {
    bytesReceived: 0,
    totalBytes: 0,
    fileSize: 0,
    paused: false,
    state: 'in_progress',
    filename: 'C:\\Downloads\\video.mp4',
    ...partial,
  } as chrome.downloads.DownloadItem;
}

describe('Background core hardening', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    mockEnv = setupChromeMock();
    await mediaStore.clearTabMedia(1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('Per-origin cookie scoping', () => {
    it('collects distinct cookies for media origins only, scoped by exact origin', async () => {
      const cookiesByOrigin: Record<string, chrome.cookies.Cookie[]> = {
        'https://media.example.com': [
          cookieFor('https://media.example.com', 'session', 'manifest'),
          cookieFor('https://media.example.com', 'theme', 'dark'),
        ],
        'https://cdn2.example.com': [cookieFor('https://cdn2.example.com', 'variant', 'one')],
        'https://cdn3.example.com': [cookieFor('https://cdn3.example.com', 'audio', 'one')],
        'https://subs.example.com': [cookieFor('https://subs.example.com', 'sub', 'one')],
        'https://portal.example.com': [cookieFor('https://portal.example.com', 'page', 'secret')],
      };
      mockEnv.mockChrome.cookies.getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) => {
        if (!details.url) return [];
        return cookiesByOrigin[new URL(details.url).origin] ?? [];
      });

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'cookie_hls',
          kind: 'hls',
          url: 'https://media.example.com/master.m3u8',
          qualities: [{ id: 'q1080', label: '1080p', ref: 'https://cdn2.example.com/1080.m3u8' }],
          audioTracks: [{ id: 'audio_en', label: 'English', ref: 'https://cdn3.example.com/audio.m3u8' }],
          subtitles: [
            { id: 'sub_en', label: 'English', language: 'en', url: 'https://subs.example.com/en.vtt', format: 'vtt' },
          ],
        }),
      );

      await coordinator.startDownload({
        itemId: 'cookie_hls',
        qualityId: 'q1080',
        audioId: 'audio_en',
        subtitleIds: ['sub_en'],
      });

      const request = client.startRequests()[0]!;
      expect(request.headers.cookie).toBeUndefined();
      expect(request.headers.cookies).toEqual({
        'https://media.example.com': 'session=manifest; theme=dark',
        'https://cdn2.example.com': 'variant=one',
        'https://cdn3.example.com': 'audio=one',
        'https://subs.example.com': 'sub=one',
      });
      expect(request.headers.cookies?.['https://portal.example.com']).toBeUndefined();

      const raw = await chrome.storage.local.get('tasks');
      const storedTask = Object.values(raw.tasks as Record<string, DownloadTask>)[0]!;
      expect(storedTask.request?.headers.cookie).toBeUndefined();
      expect(storedTask.request?.headers.cookies).toBeUndefined();
      expect(JSON.stringify(raw.tasks)).not.toContain('session=manifest');
      expect(JSON.stringify(raw.tasks)).not.toContain('page=secret');

      expect(coordinator.getTasks()[0]?.request?.headers.cookies).toBeUndefined();
      expect(coordinator.getTask(storedTask.id)?.request?.headers.cookies).toEqual({
        'https://media.example.com': 'session=manifest; theme=dark',
        'https://cdn2.example.com': 'variant=one',
        'https://cdn3.example.com': 'audio=one',
        'https://subs.example.com': 'sub=one',
      });

      // The request stored in memory still has credentials for this SW lifetime.
      expect(await collectCookiesForRequest(requestUrlsForDownload(request))).toEqual(request.headers.cookies);
    });

    it('never treats DASH representation ids as request URLs and caps to distinct origins', () => {
      const urls = requestUrlsForDownload({
        tracks: [
          {
            type: 'dash',
            url: 'https://media.example.com/manifest.mpd',
            videoRepId: 'video_1080',
            audioRepId: 'audio_en',
          },
        ],
        subtitles: [
          { url: 'https://subs.example.com/en.vtt', language: 'en' },
          { url: 'https://subs.example.com/fr.vtt', language: 'fr' },
        ],
        subtitleMode: 'separate',
      });

      expect(urls).toEqual([
        'https://media.example.com/manifest.mpd',
        'https://subs.example.com/en.vtt',
        'https://subs.example.com/fr.vtt',
      ]);
      expect(urls).not.toContain('video_1080');
      expect(urls.some((url) => url.includes('audio_en'))).toBe(false);
    });

    it('deduplicates cookie names by most specific matching path and sorts stably', () => {
      const cookies = [
        cookieFor('https://media.example.com', 'sid', 'root', '/'),
        cookieFor('https://media.example.com', 'sid', 'specific', '/media'),
        cookieFor('https://media.example.com', 'alpha', 'a', '/'),
      ];

      const header = buildCookieHeader(cookies, ['https://media.example.com/media/segment.m4s']);
      expect(header).toBe('alpha=a; sid=specific');
    });

    it('caps collection at 16 origins', async () => {
      mockEnv.mockChrome.cookies.getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) =>
        details.url ? [cookieFor(details.url, 'c', '1')] : [],
      );
      const urls = Array.from({ length: 18 }, (_, index) => `https://origin${index}.example.com/file.mp4`);
      const collected = await collectCookiesForRequest(urls);
      expect(Object.keys(collected)).toHaveLength(16);
      expect(collected['https://origin17.example.com']).toBeUndefined();
    });

    it('includes the selected HLS audio playlist in manifest discovery', () => {
      const urls = hlsManifestUrlsForDownload({
        tracks: [
          {
            type: 'hls',
            url: 'https://media.example.com/master.m3u8',
            variantUrl: 'https://cdn.example.com/1080.m3u8',
            audioUrl: 'https://audio.example.com/en.m3u8',
          },
          { type: 'dash', url: 'https://dash.example.com/manifest.mpd' },
        ],
      });

      expect(urls).toEqual([
        'https://media.example.com/master.m3u8',
        'https://cdn.example.com/1080.m3u8',
        'https://audio.example.com/en.m3u8',
      ]);
      expect(urls).not.toContain('https://dash.example.com/manifest.mpd');
    });

    it('caps HLS manifest fetches at six', async () => {
      const fetchMock = vi.fn(async () => {
        const body = '#EXTM3U\n';
        return {
          ok: true,
          headers: new Headers({ 'content-length': String(body.length) }),
          text: async () => body,
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const manifests = Array.from({ length: 10 }, (_, index) => `https://m${index}.example.com/master.m3u8`);
      const resources = await collectHlsResourceUrls(manifests);

      expect(fetchMock).toHaveBeenCalledTimes(6);
      expect(resources).toEqual([]);
    });

    it('caps discovered HLS key/init/rendition URLs at 64', async () => {
      const fetchMock = vi.fn(async () => {
        const body = [
          '#EXTM3U',
          ...Array.from(
            { length: 100 },
            (_, index) => `#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/${index}.bin"`,
          ),
        ].join('\n');
        return {
          ok: true,
          headers: new Headers({ 'content-length': String(body.length) }),
          text: async () => body,
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const resources = await collectHlsResourceUrls(['https://media.example.com/master.m3u8']);
      expect(resources).toHaveLength(64);
    });

    it('bounds cookies.getAll calls when a manifest exposes many resource URLs', async () => {
      const getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) =>
        details.url ? [cookieFor(details.url, 'c', '1')] : [],
      );
      mockEnv.mockChrome.cookies.getAll = getAll;

      const fetchMock = vi.fn(async () => {
        const body = [
          '#EXTM3U',
          ...Array.from(
            { length: 100 },
            (_, index) => `#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/${index}.bin"`,
          ),
        ].join('\n');
        return {
          ok: true,
          headers: new Headers({ 'content-length': String(body.length) }),
          text: async () => body,
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const master = 'https://media.example.com/master.m3u8';
      await collectCookiesForRequest([master], [master]);

      // One call for the manifest origin plus at most eight distinct paths per origin.
      expect(getAll.mock.calls.length).toBeLessThanOrEqual(64);
      expect(getAll.mock.calls.length).toBe(9);
    });

    it('scrubs legacy cookies on init and rehydrates fresh credentials before retry', async () => {
      mockEnv.mockChrome.cookies.getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) => {
        if (details.url && new URL(details.url).origin === 'https://media.example.com') {
          return [cookieFor('https://media.example.com', 'fresh', 'value')];
        }
        return [];
      });

      const legacyRequest: NativeDownloadRequest = {
        taskId: 'legacy_cookie_task',
        title: 'Legacy Cookie Task',
        fileName: 'legacy',
        container: 'auto',
        tracks: [{ type: 'hls', url: 'https://media.example.com/master.m3u8' }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {
          cookie: 'legacy=stolen',
          cookies: { 'https://media.example.com': 'legacy=stolen' },
          referer: 'https://portal.example.com/watch',
        },
        options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 1000 },
      };
      const storedTask: DownloadTask = {
        id: 'legacy_cookie_task',
        engine: 'native',
        kind: 'hls',
        title: 'Legacy Cookie Task',
        sourceUrl: 'https://media.example.com/master.m3u8',
        pageUrl: 'https://portal.example.com/watch',
        state: 'queued',
        progress: emptyProgress(),
        request: legacyRequest,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await chrome.storage.local.set({ tasks: { [storedTask.id]: storedTask } });

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      const rawAfterInit = await chrome.storage.local.get('tasks');
      const scrubbed = (rawAfterInit.tasks as Record<string, DownloadTask>)['legacy_cookie_task']!;
      expect(scrubbed.request?.headers.cookie).toBeUndefined();
      expect(scrubbed.request?.headers.cookies).toBeUndefined();
      expect(JSON.stringify(rawAfterInit.tasks)).not.toContain('legacy=stolen');

      await coordinator.handleTaskAction('legacy_cookie_task', 'retry');

      const request = client.startRequests()[0]!;
      expect(request.headers.cookie).toBeUndefined();
      expect(request.headers.cookies).toEqual({ 'https://media.example.com': 'fresh=value' });
      expect(JSON.stringify(client.requests)).not.toContain('legacy=stolen');
    });
  });

  describe('Init/persistence correctness', () => {
    it('shares a cached init promise across concurrent callers and delayed storage', async () => {
      const storedTask: DownloadTask = {
        id: 'init_race_task',
        engine: 'native',
        kind: 'hls',
        title: 'Init Race',
        sourceUrl: 'https://media.example.com/race.m3u8',
        pageUrl: 'https://portal.example.com/watch',
        state: 'queued',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await chrome.storage.local.set({
        tasks: { [storedTask.id]: storedTask },
        settings: { ...DEFAULT_SETTINGS, maxSimultaneous: 7 },
      });

      const originalGet = mockEnv.localStorage.get.bind(mockEnv.localStorage);
      const getSpy = vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return originalGet(keys);
      });
      mockEnv.mockChrome.storage.local.get = getSpy as typeof mockEnv.mockChrome.storage.local.get;

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      const port = createMockPort('viddock-ui');
      coordinator.registerUiPort(port as unknown as chrome.runtime.Port);

      const [, settings] = await Promise.all([coordinator.init(), coordinator.getSettings()]);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(settings.maxSimultaneous).toBe(7);
      expect(coordinator.getTasks().map((task) => task.id)).toEqual(['init_race_task']);

      await vi.waitFor(() => {
        const messages = port.messagesSent as unknown as Array<{
          type: string;
          tasks?: DownloadTask[];
          settings?: typeof DEFAULT_SETTINGS;
        }>;
        const snapshot = messages.find((message) => message.type === 'snapshot');
        expect(snapshot).toBeDefined();
        expect(snapshot?.tasks?.map((task) => task.id)).toEqual(['init_race_task']);
        expect(snapshot?.settings?.maxSimultaneous).toBe(7);
      });
    });

    it('persists host warnings and uses a serialized persistence chain', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'warning_task_item',
          kind: 'hls',
          url: 'https://media.example.com/warn.m3u8',
        }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'warning_task_item' });

      client.simulateTaskUpdate({
        id: taskId,
        title: 'Hardening Test Video',
        state: 'downloading',
        warnings: ['Subtitle could not be downloaded'],
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await coordinator.flushPersistence();

      const raw = await chrome.storage.local.get('tasks');
      expect((raw.tasks as Record<string, DownloadTask>)[taskId]?.warnings).toEqual([
        'Subtitle could not be downloaded',
      ]);
    });
  });

  describe('Chrome download tracking', () => {
    it('maps downloads.search bytesReceived/totalBytes to progress, speed and ETA without fabricating bytes', async () => {
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);

      let item = makeChromeDownloadItem({ id: 101, bytesReceived: 500, totalBytes: 1000, fileSize: 1000 });
      type DownloadsMock = typeof mockEnv.mockChrome.downloads & {
        search: (query: chrome.downloads.DownloadQuery) => Promise<chrome.downloads.DownloadItem[]>;
      };
      (mockEnv.mockChrome.downloads as DownloadsMock).search = vi.fn(async () => [item]);

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'progress_item',
          kind: 'direct',
          url: 'https://media.example.com/video.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'progress_item' });
      expect(coordinator.getTask(taskId)?.engine).toBe('chrome');

      await coordinator.refreshChromeProgress();
      const first = coordinator.getTask(taskId)!;
      expect(first.progress.bytesDownloaded).toBe(500);
      expect(first.progress.totalBytes).toBe(1000);
      expect(first.progress.percent).toBe(50);
      expect(first.progress.bytesPerSec).toBe(0);
      expect(first.progress.etaMs).toBeUndefined();

      now += 1000;
      item = makeChromeDownloadItem({ id: 101, bytesReceived: 750, totalBytes: 1000, fileSize: 1000 });
      await coordinator.refreshChromeProgress();
      const second = coordinator.getTask(taskId)!;
      expect(second.progress.bytesDownloaded).toBe(750);
      expect(second.progress.percent).toBe(75);
      expect(second.progress.bytesPerSec).toBe(250);
      expect(second.progress.etaMs).toBe(1000);

      // A real DownloadDelta has no bytesReceived field; state changes must still apply.
      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'in_progress', previous: 'in_progress' },
      });
      expect(coordinator.getTask(taskId)?.state).toBe('downloading');
      expect(coordinator.getTask(taskId)?.progress.bytesDownloaded).toBe(750);

      coordinator.handleChromeDownloadDelta({
        id: 101,
        totalBytes: { current: 2000, previous: 1000 },
      });
      expect(coordinator.getTask(taskId)?.progress.totalBytes).toBe(2000);
      expect(coordinator.getTask(taskId)?.progress.bytesDownloaded).toBe(750);
      expect(coordinator.getTask(taskId)?.progress.percent).toBe(38);

      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'in_progress' },
      });
      const completed = coordinator.getTask(taskId)!;
      expect(completed.state).toBe('completed');
      expect(completed.progress.percent).toBe(100);
      // Completion finalizes the byte count from the last known total, never a stale pre-completion sample.
      expect(completed.progress.bytesDownloaded).toBe(2000);
      expect(completed.progress.bytesPerSec).toBe(0);
      expect(completed.progress.etaMs).toBeUndefined();
    });

    it('backfills filename and final size after a complete delta even though the task is terminal', async () => {
      let resolveSearch!: (items: chrome.downloads.DownloadItem[]) => void;
      const searchPromise = new Promise<chrome.downloads.DownloadItem[]>((resolve) => {
        resolveSearch = resolve;
      });
      type DownloadsMock = typeof mockEnv.mockChrome.downloads & {
        search: (query: chrome.downloads.DownloadQuery) => Promise<chrome.downloads.DownloadItem[]>;
      };
      (mockEnv.mockChrome.downloads as DownloadsMock).search = vi.fn(() => searchPromise);

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'chrome_late_metadata',
          kind: 'direct',
          url: 'https://media.example.com/late.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'chrome_late_metadata' });
      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'in_progress' },
      });

      // The terminal delta itself carries no filename or bytes.
      expect(coordinator.getTask(taskId)?.state).toBe('completed');
      expect(coordinator.getTask(taskId)?.progress.bytesDownloaded).toBe(0);
      expect(coordinator.getTask(taskId)?.outputPath).toBeUndefined();

      resolveSearch([
        makeChromeDownloadItem({
          id: 101,
          filename: 'C:\\Downloads\\late.mp4',
          bytesReceived: 1234,
          totalBytes: 1234,
          fileSize: 1234,
          state: 'complete',
        }),
      ]);
      await coordinator.flushPersistence();

      const completed = coordinator.getTask(taskId)!;
      expect(completed.state).toBe('completed');
      expect(completed.outputPath).toBe('C:\\Downloads\\late.mp4');
      expect(completed.progress.bytesDownloaded).toBe(1234);
      expect(completed.progress.totalBytes).toBe(1234);
      expect(completed.progress.percent).toBe(100);
      expect(completed.progress.bytesPerSec).toBe(0);
      expect(completed.progress.etaMs).toBeUndefined();
      expect(completed.outputBytes).toBe(1234);
    });

    it('keeps a user-cancelled Chrome task cancelled and sends no failure notification', async () => {
      const notifySpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'cancel_item',
          kind: 'direct',
          url: 'https://media.example.com/cancel.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'cancel_item' });
      await coordinator.handleTaskAction(taskId, 'cancel');
      expect(coordinator.getTask(taskId)?.state).toBe('cancelled');

      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'interrupted', previous: 'in_progress' },
        error: { current: 'USER_CANCELED', previous: '' },
      });
      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'interrupted' },
      });

      expect(coordinator.getTask(taskId)?.state).toBe('cancelled');
      expect(notifySpy).not.toHaveBeenCalled();
    });

    it('reconciles persisted Chrome tasks with downloads.search and fails missing downloads recoverably', async () => {
      const activeTask: DownloadTask = {
        id: 'reconcile_active',
        engine: 'chrome',
        kind: 'direct',
        title: 'Active Chrome Task',
        sourceUrl: 'https://media.example.com/active.mp4',
        pageUrl: 'https://portal.example.com/watch',
        state: 'downloading',
        chromeDownloadId: 555,
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const missingTask: DownloadTask = {
        ...activeTask,
        id: 'reconcile_missing',
        title: 'Missing Chrome Task',
        chromeDownloadId: 556,
      };
      await chrome.storage.local.set({
        tasks: { [activeTask.id]: activeTask, [missingTask.id]: missingTask },
      });

      type DownloadsMock = typeof mockEnv.mockChrome.downloads & {
        search: (query: chrome.downloads.DownloadQuery) => Promise<chrome.downloads.DownloadItem[]>;
      };
      (mockEnv.mockChrome.downloads as DownloadsMock).search = vi.fn(async (query: chrome.downloads.DownloadQuery) => {
        if (query.id === 555) {
          return [makeChromeDownloadItem({ id: 555, bytesReceived: 300, totalBytes: 600, fileSize: 600 })];
        }
        return [];
      });

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      const reattached = coordinator.getTask('reconcile_active')!;
      expect(reattached.state).toBe('downloading');
      expect(reattached.progress.bytesDownloaded).toBe(300);
      expect(reattached.progress.totalBytes).toBe(600);
      expect(reattached.progress.percent).toBe(50);

      const missing = coordinator.getTask('reconcile_missing')!;
      expect(missing.state).toBe('failed');
      expect(missing.errorCode).toBe('CHROME_DOWNLOAD_LOST');
      expect(missing.error).toContain('Retry');
    });

    it('marks a Chrome task failed when downloads.download rejects', async () => {
      mockEnv.mockChrome.downloads.download = vi.fn(async () => {
        throw new Error('Download blocked by browser');
      });

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'download_reject_item',
          kind: 'direct',
          url: 'https://media.example.com/reject.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'download_reject_item' });
      const task = coordinator.getTask(taskId)!;
      expect(task.state).toBe('failed');
      expect(task.error).toBe('Download blocked by browser');
      expect(task.chromeDownloadId).toBeUndefined();
    });

    it('buffers deltas that arrive before the Chrome download id is assigned', async () => {
      let resolveDownload!: (id: number) => void;
      const downloadPromise = new Promise<number>((resolve) => {
        resolveDownload = resolve;
      });
      mockEnv.mockChrome.downloads.download = vi.fn(() => downloadPromise);

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'buffer_item',
          kind: 'direct',
          url: 'https://media.example.com/buffer.mp4',
        }),
      );

      const startPromise = coordinator.startDownload({ itemId: 'buffer_item' });
      await vi.waitFor(() => {
        expect((mockEnv.mockChrome.downloads.download as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
      });

      coordinator.handleChromeDownloadDelta({
        id: 404,
        state: { current: 'in_progress', previous: 'in_progress' },
      });
      coordinator.handleChromeDownloadDelta({
        id: 404,
        totalBytes: { current: 4096, previous: 0 },
      });

      resolveDownload(404);
      const { taskId } = await startPromise;
      const task = coordinator.getTask(taskId)!;
      expect(task.chromeDownloadId).toBe(404);
      expect(task.state).toBe('downloading');
      expect(task.progress.totalBytes).toBe(4096);
    });
  });

  describe('Quality refs, subtitles and audio-only intent', () => {
    it('omits HLS variantUrl when ref is the manifest and omits DASH videoRepId when ref is a URL', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'dom_hls_ref',
          kind: 'hls',
          url: 'https://media.example.com/master.m3u8',
          source: 'dom',
          qualities: [{ id: 'q', label: '1080p', ref: 'https://media.example.com/master.m3u8' }],
        }),
      );
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'dash_url_ref',
          kind: 'dash',
          url: 'https://media.example.com/manifest.mpd',
          source: 'dom',
          qualities: [{ id: 'q', label: '1080p', ref: 'https://media.example.com/1080.m3u8' }],
        }),
      );

      await coordinator.startDownload({ itemId: 'dom_hls_ref', qualityId: 'q' });
      await coordinator.startDownload({ itemId: 'dash_url_ref', qualityId: 'q' });

      const [hlsRequest, dashRequest] = client.startRequests();
      const hlsTrack = hlsRequest?.tracks[0];
      const dashTrack = dashRequest?.tracks[0];
      expect(hlsTrack?.type).toBe('hls');
      if (hlsTrack?.type === 'hls') expect(hlsTrack.variantUrl).toBeUndefined();
      expect(dashTrack?.type).toBe('dash');
      if (dashTrack?.type === 'dash') expect(dashTrack.videoRepId).toBeUndefined();
    });

    it('passes absolute non-manifest HLS variantUrl and DASH representation ids through', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'hls_variant_ref',
          kind: 'hls',
          url: 'https://media.example.com/master.m3u8',
          qualities: [{ id: 'q', label: '1080p', ref: 'https://cdn.example.com/1080.m3u8' }],
        }),
      );
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'dash_rep_ref',
          kind: 'dash',
          url: 'https://media.example.com/manifest.mpd',
          qualities: [{ id: 'q', label: '1080p', ref: 'video_1080' }],
        }),
      );

      await coordinator.startDownload({ itemId: 'hls_variant_ref', qualityId: 'q' });
      await coordinator.startDownload({ itemId: 'dash_rep_ref', qualityId: 'q' });

      const [hlsRequest, dashRequest] = client.startRequests();
      const hlsTrack = hlsRequest?.tracks[0];
      const dashTrack = dashRequest?.tracks[0];
      if (hlsTrack?.type === 'hls') expect(hlsTrack.variantUrl).toBe('https://cdn.example.com/1080.m3u8');
      if (dashTrack?.type === 'dash') expect(dashTrack.videoRepId).toBe('video_1080');
    });

    it('applies subtitle filters for single and bundled downloads', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      const subtitles: MediaItem['subtitles'] = [
        { id: 's1', label: 'English', language: 'en', url: 'https://subs.example.com/en.vtt', format: 'vtt' },
        { id: 's2', label: 'French', language: 'fr', url: 'https://subs.example.com/fr.vtt', format: 'vtt' },
      ];
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'subs_single',
          kind: 'hls',
          url: 'https://media.example.com/subs.m3u8',
          subtitles,
        }),
      );

      await coordinator.startDownload({ itemId: 'subs_single', subtitleIds: [] });
      await coordinator.startDownload({ itemId: 'subs_single', subtitleIds: ['s2'] });
      await coordinator.startDownload({ itemId: 'subs_single' });

      const requests = client.startRequests();
      expect(requests[0]?.subtitles).toEqual([]);
      expect(requests[1]?.subtitles.map((subtitle) => subtitle.language)).toEqual(['fr']);
      expect(requests[2]?.subtitles).toHaveLength(2);

      const groupId = 'group_subs';
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'group_primary',
          kind: 'hls',
          url: 'https://media.example.com/group-primary.m3u8',
          groupId,
          hasAudio: false,
          subtitles,
        }),
      );
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'group_secondary',
          kind: 'hls',
          url: 'https://media.example.com/group-secondary.m3u8',
          groupId,
          hasAudio: false,
          subtitles,
        }),
      );

      await coordinator.startDownload({ itemId: 'group_primary', subtitleIds: ['s1'] });
      const bundledRequest = client.startRequests().at(-1)!;
      expect(bundledRequest.subtitles).toHaveLength(1);
      expect(bundledRequest.subtitles[0]?.language).toBe('en');
    });

    it('creates native tasks without throwing when pageUrl is malformed or empty', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'bad_page_url',
          kind: 'hls',
          url: 'https://media.example.com/master.m3u8',
          pageUrl: 'not a valid url',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'bad_page_url' });
      const task = coordinator.getTask(taskId)!;
      expect(task.pageUrl).toBe('not a valid url');
      expect(client.startRequests()[0]?.headers.referer).toBe('not a valid url');
    });

    it('uses audioOnly track intent for HLS and DASH and rejects direct video without a separate audio track', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'hls_audio_only',
          kind: 'hls',
          url: 'https://media.example.com/master.m3u8',
          audioTracks: [{ id: 'audio_en', label: 'English', ref: 'https://media.example.com/audio_en.m3u8' }],
        }),
      );
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'dash_audio_only',
          kind: 'dash',
          url: 'https://media.example.com/manifest.mpd',
          audioTracks: [{ id: 'audio_en', label: 'English', ref: 'audio_rep_en' }],
        }),
      );
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'direct_video_no_audio',
          kind: 'direct',
          url: 'https://media.example.com/video.mp4',
          audioTracks: [],
          hasVideo: true,
          hasAudio: true,
        }),
      );

      await coordinator.startDownload({ itemId: 'hls_audio_only', qualityId: 'audio-only', audioId: 'audio_en' });
      await coordinator.startDownload({ itemId: 'dash_audio_only', qualityId: 'audio-only', audioId: 'audio_en' });

      const [hlsRequest, dashRequest] = client.startRequests();
      const hlsTrack = hlsRequest?.tracks[0];
      const dashTrack = dashRequest?.tracks[0];

      expect(hlsTrack).toEqual({
        type: 'hls',
        url: 'https://media.example.com/audio_en.m3u8',
        audioUrl: 'https://media.example.com/audio_en.m3u8',
        label: 'Audio',
        audioOnly: true,
      });
      expect(hlsTrack && 'kind' in hlsTrack).toBe(false);
      expect(dashTrack).toEqual({
        type: 'dash',
        url: 'https://media.example.com/manifest.mpd',
        audioRepId: 'audio_rep_en',
        label: 'Audio',
        audioOnly: true,
      });
      expect(dashTrack && 'kind' in dashTrack).toBe(false);

      await expect(
        coordinator.startDownload({ itemId: 'direct_video_no_audio', qualityId: 'audio-only' }),
      ).rejects.toThrow('This stream has no separate audio track');
    });
  });

  describe('Native reconnect configuration', () => {
    it('sends maxSimultaneous config after the companion connects and settings are loaded', async () => {
      await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, maxSimultaneous: 5 } });
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      client.simulateStatusChange({ connected: true, protocol: 2 });

      await vi.waitFor(() => {
        const config = client.requests.find((request) => request.type === 'config');
        expect(config?.maxSimultaneous).toBe(5);
      });

      await coordinator.setSettings({ maxSimultaneous: 6 });
      expect(
        client.requests.filter((request) => request.type === 'config').map((request) => request.maxSimultaneous),
      ).toEqual([5, 6]);
    });
  });

  describe('Native run generations, cancel/retry races and Chrome finalization', () => {
    it('does not send download.start when cancelled during delayed cookie collection', async () => {
      let resolveCookies!: (value: chrome.cookies.Cookie[]) => void;
      const cookiesPromise = new Promise<chrome.cookies.Cookie[]>((resolve) => {
        resolveCookies = resolve;
      });
      const getAll = vi.fn(() => cookiesPromise);
      mockEnv.mockChrome.cookies.getAll = getAll as unknown as typeof mockEnv.mockChrome.cookies.getAll;

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'cancel_cookie_race',
          kind: 'direct',
          url: 'https://media.example.com/race.mp4',
        }),
      );

      const startPromise = coordinator.startDownload({ itemId: 'cancel_cookie_race' });
      await vi.waitFor(() => expect(getAll).toHaveBeenCalled());
      const taskId = coordinator.getTasks()[0]!.id;
      await coordinator.handleTaskAction(taskId, 'cancel');

      resolveCookies([]);
      await startPromise;

      expect(client.startRequests()).toHaveLength(0);
      expect(coordinator.getTask(taskId)?.state).toBe('cancelled');
      expect(client.requests.some((request) => request.type === 'download.cancel')).toBe(true);
    });

    it('sends no new start when a retry is cancelled before it becomes ready', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'retry_cancel_race',
          kind: 'direct',
          url: 'https://media.example.com/retry.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'retry_cancel_race' });
      expect(client.startRequests()).toHaveLength(1);

      const retry = coordinator.handleTaskAction(taskId, 'retry');
      const cancel = coordinator.handleTaskAction(taskId, 'cancel');
      await Promise.all([retry, cancel]);

      expect(client.startRequests()).toHaveLength(1);
      expect(coordinator.getTask(taskId)?.state).toBe('cancelled');
    });

    it('uses a new runId on retry and ignores late updates from the old run', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'run_id_retry',
          kind: 'direct',
          url: 'https://media.example.com/run.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'run_id_retry' });
      const oldRunId = client.startRequests()[0]!.runId;
      expect(oldRunId).toBeDefined();

      await coordinator.handleTaskAction(taskId, 'retry');
      const newRunId = client.startRequests()[1]!.runId;
      expect(newRunId).toBeDefined();
      expect(newRunId).not.toBe(oldRunId);
      expect(coordinator.getTask(taskId)?.runId).toBe(newRunId);

      client.simulateTaskUpdate({
        id: taskId,
        runId: oldRunId,
        title: 'Hardening Test Video',
        state: 'completed',
        progress: { ...emptyProgress(), percent: 100 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      expect(coordinator.getTask(taskId)?.state).toBe('queued');

      client.simulateTaskUpdate({
        id: taskId,
        runId: newRunId,
        title: 'Hardening Test Video',
        state: 'downloading',
        progress: { ...emptyProgress(), percent: 10 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      expect(coordinator.getTask(taskId)?.state).toBe('downloading');
    });

    it('uses download.resume without starting a new run when the host still has the task', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'resume_known_task',
          kind: 'direct',
          url: 'https://media.example.com/resume-known.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'resume_known_task' });
      const runId = client.startRequests()[0]!.runId;
      coordinator.getTask(taskId)!.state = 'paused';

      await coordinator.handleTaskAction(taskId, 'resume');

      expect(client.requests.filter((request) => request.type === 'download.resume')).toHaveLength(1);
      expect(client.startRequests()).toHaveLength(1);
      expect(coordinator.getTask(taskId)?.runId).toBe(runId);
    });

    it('restarts a paused native task with a new runId when download.resume reports an unknown task', async () => {
      class ResumeFailingClient extends MockNativeClient {
        override async sendRequest<T = unknown>(request: SentRequest): Promise<T> {
          this.requests.push(request);
          if (request.type === 'download.resume') throw new Error('Unknown task');
          return {} as T;
        }
      }

      const client = new ResumeFailingClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'resume_after_host_restart',
          kind: 'direct',
          url: 'https://media.example.com/resume.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'resume_after_host_restart' });
      const oldRunId = client.startRequests()[0]!.runId;
      expect(oldRunId).toBeDefined();

      const task = coordinator.getTask(taskId)!;
      task.state = 'paused';
      task.progress.percent = 40;
      // Simulate a task persisted before the full request was saved (or from an older version).
      task.request = undefined;

      await coordinator.handleTaskAction(taskId, 'resume');

      const starts = client.startRequests();
      expect(starts).toHaveLength(2);
      expect(starts[1]!.runId).toBeDefined();
      expect(starts[1]!.runId).not.toBe(oldRunId);
      expect(starts[1]!.tracks[0]).toEqual({ type: 'direct', url: 'https://media.example.com/resume.mp4' });

      const resumed = coordinator.getTask(taskId)!;
      expect(resumed.state).toBe('queued');
      expect(resumed.state).not.toBe('paused');
      expect(resumed.interrupted).toBe(true);
      expect(resumed.runId).toBe(starts[1]!.runId);
      expect(client.requests.some((request) => request.type === 'download.resume')).toBe(true);
    });

    it('ignores cancel once a task is already completed', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'completed_cancel_guard',
          kind: 'direct',
          url: 'https://media.example.com/completed-cancel.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'completed_cancel_guard' });
      const runId = client.startRequests()[0]!.runId;
      client.simulateTaskUpdate({
        id: taskId,
        runId,
        title: 'Hardening Test Video',
        state: 'downloading',
        progress: { ...emptyProgress(), percent: 30 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      client.simulateTaskUpdate({
        id: taskId,
        runId,
        title: 'Hardening Test Video',
        state: 'completed',
        progress: { ...emptyProgress(), percent: 100 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const completedAt = coordinator.getTask(taskId)!.updatedAt;
      const cancelsBefore = client.requests.filter((request) => request.type === 'download.cancel').length;

      await coordinator.handleTaskAction(taskId, 'cancel');

      const task = coordinator.getTask(taskId)!;
      expect(task.state).toBe('completed');
      expect(task.updatedAt).toBe(completedAt);
      expect(client.requests.filter((request) => request.type === 'download.cancel')).toHaveLength(cancelsBefore);
    });

    it('ignores late completed/failed host updates for a cancelled task', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'cancelled_terminal_guard',
          kind: 'direct',
          url: 'https://media.example.com/cancel-terminal.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'cancelled_terminal_guard' });
      const runId = client.startRequests()[0]!.runId;
      await coordinator.handleTaskAction(taskId, 'cancel');

      for (const state of ['completed', 'failed'] as const) {
        client.simulateTaskUpdate({
          id: taskId,
          runId,
          title: 'Hardening Test Video',
          state,
          progress: { ...emptyProgress(), percent: 100 },
          error: state === 'failed' ? 'late failure' : undefined,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }

      const task = coordinator.getTask(taskId)!;
      expect(task.state).toBe('cancelled');
      expect(task.error).toBeUndefined();
    });

    it('forwards settings.segmentToleranceRate to the native request options', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false, segmentToleranceRate: 0.075 });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'tolerance_item',
          kind: 'direct',
          url: 'https://media.example.com/tolerance.mp4',
        }),
      );

      await coordinator.startDownload({ itemId: 'tolerance_item' });
      expect(client.startRequests()[0]?.options.segmentToleranceRate).toBe(0.075);
    });

    it('keeps the source URL extension when retrying a Chrome download', async () => {
      const downloadSpy = vi.spyOn(mockEnv.mockChrome.downloads, 'download').mockResolvedValue(101);
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'chrome_retry_extension',
          kind: 'direct',
          url: 'https://media.example.com/lecture.webm',
          mimeType: 'video/webm',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'chrome_retry_extension' });
      expect(downloadSpy.mock.calls[0]?.[0]?.filename).toMatch(/\.webm$/);

      await coordinator.handleTaskAction(taskId, 'cancel');
      await coordinator.handleTaskAction(taskId, 'retry');

      expect(downloadSpy.mock.calls.at(-1)?.[0]?.filename).toMatch(/\.webm$/);
    });

    it('finalizes bytesDownloaded and clears speed/ETA when downloads.search reports complete', async () => {
      type DownloadsMock = typeof mockEnv.mockChrome.downloads & {
        search: (query: chrome.downloads.DownloadQuery) => Promise<chrome.downloads.DownloadItem[]>;
      };
      (mockEnv.mockChrome.downloads as DownloadsMock).search = vi.fn(async () => [
        makeChromeDownloadItem({ id: 101, bytesReceived: 750, totalBytes: 1000, fileSize: 1000, state: 'complete' }),
      ]);

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'chrome_item_complete',
          kind: 'direct',
          url: 'https://media.example.com/complete.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'chrome_item_complete' });
      await coordinator.refreshChromeProgress();

      const completed = coordinator.getTask(taskId)!;
      expect(completed.state).toBe('completed');
      expect(completed.progress.bytesDownloaded).toBe(1000);
      expect(completed.progress.percent).toBe(100);
      expect(completed.progress.bytesPerSec).toBe(0);
      expect(completed.progress.etaMs).toBeUndefined();
      expect(completed.outputBytes).toBe(1000);
    });

    it('handles a rejected notifications.create on completion without an unhandled rejection', async () => {
      const createSpy = vi
        .spyOn(mockEnv.mockChrome.notifications, 'create')
        .mockRejectedValue(new Error('notifications unavailable'));

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'notification_rejection',
          kind: 'direct',
          url: 'https://media.example.com/notification.mp4',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'notification_rejection' });
      coordinator.handleChromeDownloadDelta({
        id: 101,
        totalBytes: { current: 1000, previous: 0 },
      });
      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'in_progress' },
      });

      await vi.waitFor(() => expect(createSpy).toHaveBeenCalled());
      await Promise.resolve();
      expect(coordinator.getTask(taskId)?.state).toBe('completed');
    });

    it('strips page query tokens from the referer sent to and persisted for the host', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'referer_token',
          kind: 'direct',
          url: 'https://media.example.com/media.mp4',
          pageUrl: 'https://portal.example.com/watch?token=super-secret#section',
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'referer_token' });
      expect(client.startRequests()[0]?.headers.referer).toBe('https://portal.example.com/watch');

      const raw = await chrome.storage.local.get('tasks');
      const stored = (raw.tasks as Record<string, DownloadTask>)[taskId]!;
      expect(stored.request?.headers.referer).toBe('https://portal.example.com/watch');
      expect(JSON.stringify(stored.request)).not.toContain('super-secret');
    });

    it('collects cookies for key/rendition origins discovered from HLS manifests', async () => {
      const cookiesByOrigin: Record<string, chrome.cookies.Cookie[]> = {
        'https://media.example.com': [cookieFor('https://media.example.com', 'session', 'manifest')],
        'https://cdn.example.com': [cookieFor('https://cdn.example.com', 'variant', 'one')],
        'https://keys.example.com': [cookieFor('https://keys.example.com', 'key', 'secret')],
        'https://audio.example.com': [cookieFor('https://audio.example.com', 'audio', 'rendition')],
        'https://init.example.com': [cookieFor('https://init.example.com', 'init', 'segment')],
      };
      mockEnv.mockChrome.cookies.getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) => {
        if (!details.url) return [];
        return cookiesByOrigin[new URL(details.url).origin] ?? [];
      });

      const master = 'https://media.example.com/master.m3u8';
      const variant = 'https://cdn.example.com/1080.m3u8';
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body =
          url === master
            ? [
                '#EXTM3U',
                '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin"',
                '#EXT-X-MAP:URI="https://init.example.com/init.mp4"',
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",URI="https://audio.example.com/en.m3u8"',
              ].join('\n')
            : url === variant
              ? '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key2.bin"\n'
              : '';
        return {
          ok: body.length > 0,
          headers: new Headers({ 'content-length': String(body.length) }),
          text: async () => body,
        } as unknown as Response;
      });
      vi.stubGlobal('fetch', fetchMock);

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'hls_resource_cookies',
          kind: 'hls',
          url: master,
          qualities: [{ id: 'q1080', label: '1080p', ref: variant }],
        }),
      );

      await coordinator.startDownload({ itemId: 'hls_resource_cookies', qualityId: 'q1080' });

      const request = client.startRequests()[0]!;
      expect(request.headers.cookies).toEqual({
        'https://media.example.com': 'session=manifest',
        'https://cdn.example.com': 'variant=one',
        'https://keys.example.com': 'key=secret',
        'https://audio.example.com': 'audio=rendition',
        'https://init.example.com': 'init=segment',
      });
      expect(fetchMock).toHaveBeenCalledWith(master, expect.objectContaining({ credentials: 'include' }));
      expect(fetchMock).toHaveBeenCalledWith(variant, expect.objectContaining({ credentials: 'include' }));
    });

    it('does not fetch manifests while collecting cookies for DASH downloads', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'dash_no_manifest_fetch',
          kind: 'dash',
          url: 'https://media.example.com/manifest.mpd',
        }),
      );

      await coordinator.startDownload({ itemId: 'dash_no_manifest_fetch' });

      expect(client.startRequests()[0]?.tracks[0]?.type).toBe('dash');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('supports audio-only DASH manifests without renditions', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'dash_audio_manifest',
          kind: 'dash',
          url: 'https://media.example.com/audio-only.mpd',
          hasVideo: false,
          hasAudio: true,
          qualities: [{ id: 'q_audio', label: 'Audio', ref: 'audio_rep_en' }],
        }),
      );

      const { taskId } = await coordinator.startDownload({ itemId: 'dash_audio_manifest', qualityId: 'audio-only' });
      expect(coordinator.getTask(taskId)?.state).toBe('queued');
      expect(client.startRequests()[0]?.tracks[0]).toEqual({
        type: 'dash',
        url: 'https://media.example.com/audio-only.mpd',
        audioRepId: 'audio_rep_en',
        label: 'Audio',
        audioOnly: true,
      });
    });
  });

  describe('live task action safety', () => {
    async function seedLiveNativeTask(coordinator: TaskCoordinator, client: MockNativeClient) {
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'live_item',
          kind: 'hls',
          url: 'https://media.example.com/live/master.m3u8',
          isLive: true,
          qualities: [{ id: 'q1', label: 'Auto', ref: 'https://media.example.com/live/master.m3u8' }],
        }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'live_item' });
      client.requests.length = 0;
      return taskId;
    }

    it('rejects pause and resume for live tasks without contacting the host', async () => {
      setupChromeMock();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      const taskId = await seedLiveNativeTask(coordinator, client);

      await expect(coordinator.handleTaskAction(taskId, 'pause')).rejects.toThrow('Live recordings cannot be paused');
      await expect(coordinator.handleTaskAction(taskId, 'resume')).rejects.toThrow('Live recordings cannot be resumed');
      expect(client.requests.map((request) => request.type)).not.toContain('download.pause');
      expect(client.requests.map((request) => request.type)).not.toContain('download.resume');
    });

    it('ignores Stop & Save after the user cancelled', async () => {
      setupChromeMock();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      const taskId = await seedLiveNativeTask(coordinator, client);

      await coordinator.handleTaskAction(taskId, 'cancel');
      expect(coordinator.getTask(taskId)?.state).toBe('cancelled');
      await coordinator.handleTaskAction(taskId, 'stop');
      expect(client.requests.map((request) => request.type)).toEqual(['download.cancel']);
      expect(coordinator.getTask(taskId)?.state).toBe('cancelled');
    });
  });

  describe('customTitle propagation, sanitization, and Mediasite feed naming', () => {
    it('applies sanitized customTitle to Chrome direct downloads and falls back when whitespace-only', async () => {
      const env = setupChromeMock();
      const downloadSpy = vi.spyOn(env.mockChrome.downloads, 'download');
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: true, filenameTemplate: '{title}' });

      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'chrome_custom_title',
          kind: 'direct',
          url: 'https://media.example.com/raw/video.mp4',
          title: 'Detected Direct Title',
        }),
      );

      const { taskId: customTaskId } = await coordinator.startDownload({
        itemId: 'chrome_custom_title',
        customTitle: '  ../CON: Lecture / Part 1  ',
      });
      const customTask = coordinator.getTask(customTaskId)!;
      expect(customTask.title).toBe('../CON: Lecture / Part 1');
      expect(downloadSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: expect.not.stringMatching(/[/\\:]/),
        }),
      );
      const customFilename = (downloadSpy.mock.calls[0]?.[0] as { filename: string }).filename;
      expect(customFilename).toContain('CON_ Lecture _ Part 1');
      expect(customFilename.endsWith('.mp4')).toBe(true);

      // Reserved Windows name alone is safely prefixed
      const { taskId: reservedTaskId } = await coordinator.startDownload({
        itemId: 'chrome_custom_title',
        customTitle: 'CON',
      });
      const reservedFilename = (downloadSpy.mock.calls[1]?.[0] as { filename: string }).filename;
      expect(reservedFilename).toBe('_CON.mp4');
      expect(coordinator.getTask(reservedTaskId)?.title).toBe('CON');

      // Whitespace-only customTitle falls back to detected title
      const { taskId: fallbackTaskId } = await coordinator.startDownload({
        itemId: 'chrome_custom_title',
        customTitle: '   ',
      });
      expect(coordinator.getTask(fallbackTaskId)?.title).toBe('Detected Direct Title');
      const fallbackFilename = (downloadSpy.mock.calls[2]?.[0] as { filename: string }).filename;
      expect(fallbackFilename).toBe('Detected Direct Title.mp4');
    });

    it('applies customTitle and audioId to native single-stream downloads', async () => {
      setupChromeMock();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ filenameTemplate: '{title} - {quality}' });

      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'native_hls_custom',
          kind: 'hls',
          url: 'https://media.example.com/hls/master.m3u8',
          title: 'master',
          qualities: [{ id: 'q1080', label: '1080p', ref: 'https://media.example.com/hls/1080.m3u8' }],
          audioTracks: [
            { id: 'a-en', label: 'English', language: 'en', ref: 'https://media.example.com/hls/en.m3u8' },
            { id: 'a-fr', label: 'French', language: 'fr', ref: 'https://media.example.com/hls/fr.m3u8' },
          ],
        }),
      );

      const { taskId } = await coordinator.startDownload({
        itemId: 'native_hls_custom',
        qualityId: 'q1080',
        audioId: 'a-fr',
        customTitle: '  My Renamed Stream  ',
      });

      const task = coordinator.getTask(taskId)!;
      const req = client.startRequests()[0]!;
      expect(task.title).toBe('My Renamed Stream');
      expect(req.title).toBe('My Renamed Stream');
      expect(req.fileName).toBe('My Renamed Stream - 1080p');
      expect(req.tracks[0]?.type === 'hls' && req.tracks[0]?.audioUrl).toBe('https://media.example.com/hls/fr.m3u8');
    });

    it('uses customTitle directly for bundled Mediasite and appends trackLabel for separate feeds', async () => {
      setupChromeMock();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ filenameTemplate: '{title}' });

      const groupId = 'ms_custom_group';
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'ms_feed_cam',
          source: 'mediasite',
          groupId,
          trackLabel: 'Primary video',
          title: 'Raw Lecture - Primary video',
          kind: 'hls',
          url: 'https://mediasite.example.edu/cam.m3u8',
        }),
      );
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'ms_feed_slides',
          source: 'mediasite',
          groupId,
          trackLabel: 'Slides',
          title: 'Raw Lecture - Slides',
          kind: 'hls',
          url: 'https://mediasite.example.edu/slides.m3u8',
        }),
      );

      // Bundled layout uses customTitle directly
      const { taskId: bundledTaskId } = await coordinator.startDownload({
        itemId: 'ms_feed_cam',
        layout: 'side-by-side',
        customTitle: '  Physics 201 Lecture 8  ',
      });
      const bundledReq = client.startRequests()[0]!;
      expect(coordinator.getTask(bundledTaskId)?.title).toBe('Physics 201 Lecture 8');
      expect(bundledReq.title).toBe('Physics 201 Lecture 8');
      expect(bundledReq.fileName).toBe('Physics 201 Lecture 8');

      // Separate layout appends each feed's trackLabel so filenames do not collide
      client.requests.length = 0;
      await coordinator.startDownload({
        itemId: 'ms_feed_cam',
        layout: 'separate',
        customTitle: 'Physics 201 Lecture 8',
      });
      const sepReqs = client.startRequests();
      expect(sepReqs).toHaveLength(2);
      expect(sepReqs.map((r) => r.fileName)).toEqual([
        'Physics 201 Lecture 8 - Primary video',
        'Physics 201 Lecture 8 - Slides',
      ]);
      expect(sepReqs.map((r) => r.title)).toEqual([
        'Physics 201 Lecture 8 - Primary video',
        'Physics 201 Lecture 8 - Slides',
      ]);
    });
  });
});
