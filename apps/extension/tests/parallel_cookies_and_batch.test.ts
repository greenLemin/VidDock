import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DownloadTask,
  MediaItem,
  NativeDownloadRequest,
  NativeStatus,
  PopupState,
  TaskInfo,
} from '@viddock/shared';
import { emptyProgress } from '@viddock/shared';
import {
  HLS_RESOURCE_CACHE_MAX_ENTRIES,
  HLS_RESOURCE_CACHE_TTL_MS,
  buildCookieHeader,
  cacheHlsResourceUrlsFromManifest,
  clearHlsResourceCache,
  collectCookiesForRequest,
  collectHlsResourceUrls,
} from '../src/background/cookies.ts';
import { mediaStore } from '../src/background/media_store.ts';
import { type NativeClient } from '../src/background/native_client.ts';
import { MediaSniffer } from '../src/background/sniffer.ts';
import { TaskCoordinator } from '../src/background/task_coordinator.ts';
import { PopupController } from '../src/popup/index.ts';
import { setupChromeMock } from './mocks/chrome.ts';

interface SentRequest {
  type: string;
  request?: NativeDownloadRequest;
  taskId?: string;
}

class MockNativeClient {
  private taskListeners = new Set<(task: TaskInfo) => void>();
  private statusListeners = new Set<(status: NativeStatus) => void>();
  requests: SentRequest[] = [];
  connected = true;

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

  startRequests(): NativeDownloadRequest[] {
    return this.requests
      .filter((request) => request.type === 'download.start' && request.request)
      .map((request) => request.request!);
  }
}

function makeCookie(
  url: string,
  name: string,
  value: string,
  overrides: Partial<chrome.cookies.Cookie> = {},
): chrome.cookies.Cookie {
  const parsed = new URL(url);
  return {
    name,
    value,
    path: '/',
    domain: parsed.hostname,
    hostOnly: true,
    secure: parsed.protocol === 'https:',
    session: false,
    storeId: '0',
    httpOnly: false,
    sameSite: 'unspecified',
    ...overrides,
  } as chrome.cookies.Cookie;
}

function makeNativeRequest(taskId: string, url: string): NativeDownloadRequest {
  return {
    taskId,
    title: `Task ${taskId}`,
    fileName: taskId,
    container: 'auto',
    tracks: [{ type: 'hls', url }],
    subtitles: [],
    subtitleMode: 'none',
    headers: { referer: 'https://portal.example.com/watch' },
    options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 1000 },
  };
}

function makeQueuedTask(taskId: string, url: string): DownloadTask {
  return {
    id: taskId,
    engine: 'native',
    kind: 'hls',
    title: `Task ${taskId}`,
    sourceUrl: url,
    pageUrl: 'https://portal.example.com/watch',
    state: 'queued',
    interrupted: true,
    progress: emptyProgress(),
    request: makeNativeRequest(taskId, url),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeMediaItem(partial: Partial<MediaItem> & { id: string; url: string }): MediaItem {
  return {
    tabId: 1,
    kind: 'hls',
    title: `Item ${partial.id}`,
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

function makeTextResponse(body: string, ok = true): Response {
  return {
    ok,
    headers: new Headers({ 'content-length': String(body.length) }),
    text: async () => body,
  } as unknown as Response;
}

describe('Parallel cookie lookups, HLS URL cache, and bounded concurrency', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearHlsResourceCache();
    mockEnv = setupChromeMock();
    await mediaStore.clearTabMedia(1);
  });

  afterEach(() => {
    clearHlsResourceCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('Parallel collectCookiesForRequest', () => {
    it('invokes chrome.cookies.getAll concurrently across 16 origins / 64 URLs with deterministic order', async () => {
      const urls: string[] = [];
      for (let o = 0; o < 16; o++) {
        for (let u = 0; u < 4; u++) {
          urls.push(`https://origin${o}.example.com/path${u}/seg.m4s`);
        }
      }

      let inFlight = 0;
      let peakInFlight = 0;
      const resolvers: Array<() => void> = [];

      mockEnv.mockChrome.cookies.getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        inFlight -= 1;

        const parsed = new URL(details.url!);
        const originIndex = Number(parsed.hostname.replace('origin', '').replace('.example.com', ''));
        return [
          makeCookie(details.url!, 'shared', `root_${originIndex}`, { path: '/' }),
          makeCookie(details.url!, 'shared', `specific_${parsed.pathname}`, { path: parsed.pathname }),
          makeCookie(details.url!, 'alpha', `a_${originIndex}`, { path: '/' }),
        ];
      });

      const pending = collectCookiesForRequest(urls, []);
      await vi.waitFor(() => {
        expect(resolvers).toHaveLength(64);
      });

      // Regression guard: fails if sequential awaits return (peakInFlight would be 1).
      expect(peakInFlight).toBe(64);

      // Resolve in reverse order to prove output order does not depend on completion order.
      for (let i = resolvers.length - 1; i >= 0; i--) {
        resolvers[i]!();
      }

      const collected = await pending;
      const expectedOrigins = Array.from({ length: 16 }, (_, o) => `https://origin${o}.example.com`);
      expect(Object.keys(collected)).toEqual(expectedOrigins);
      expect(collected['https://origin0.example.com']).toBe('alpha=a_0; shared=specific_/path0/seg.m4s');
      expect(collected['https://origin15.example.com']).toBe('alpha=a_15; shared=specific_/path0/seg.m4s');
    });

    it('enforces secure, hostOnly, domain matching, path specificity, and caps under parallel execution', async () => {
      const urls = [
        'http://plain.example.com/media/video.mp4',
        'https://sub.secure.example.com/app/stream.mp4',
        'https://sub.secure.example.com/app/v2/stream.mp4',
        // Exceed MAX_COOKIE_URLS_PER_ORIGIN (8) on one origin and MAX_COOKIE_ORIGINS (16) overall
        ...Array.from({ length: 10 }, (_, i) => `https://many.example.com/p${i}/seg.m4s`),
        ...Array.from({ length: 18 }, (_, i) => `https://extra${i}.example.com/file.mp4`),
      ];

      const getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) => {
        const parsed = new URL(details.url!);
        if (parsed.origin === 'http://plain.example.com') {
          return [
            makeCookie(details.url!, 'sec_only', 'blocked', { secure: true }),
            makeCookie(details.url!, 'plain_ok', 'allowed', { secure: false }),
          ];
        }
        if (parsed.origin === 'https://sub.secure.example.com') {
          return [
            makeCookie(details.url!, 'host_mismatch', 'blocked', {
              domain: 'secure.example.com',
              hostOnly: true,
            }),
            makeCookie(details.url!, 'subdomain_ok', 'allowed', {
              domain: '.secure.example.com',
              hostOnly: false,
            }),
            makeCookie(details.url!, 'scoped', 'root', { path: '/' }),
            makeCookie(details.url!, 'scoped', 'deep', { path: '/app/v2' }),
            makeCookie(details.url!, 'wrong_path', 'blocked', { path: '/other' }),
          ];
        }
        return [makeCookie(details.url!, 'c', '1')];
      });
      mockEnv.mockChrome.cookies.getAll = getAll;

      const collected = await collectCookiesForRequest(urls, []);

      expect(Object.keys(collected)).toHaveLength(16);
      expect(collected['http://plain.example.com']).toBe('plain_ok=allowed');
      expect(collected['https://sub.secure.example.com']).toBe('scoped=deep; subdomain_ok=allowed');

      // Verify byte-identical output to buildCookieHeader for the same cookies/URLs.
      const subCookies = await getAll({ url: 'https://sub.secure.example.com/app/v2/stream.mp4' });
      expect(collected['https://sub.secure.example.com']).toBe(
        buildCookieHeader(subCookies, [
          'https://sub.secure.example.com/app/stream.mp4',
          'https://sub.secure.example.com/app/v2/stream.mp4',
        ]),
      );

      // Verify per-origin cap of 8 for many.example.com.
      const manyCalls = getAll.mock.calls.filter(
        ([details]) => details.url && new URL(details.url).origin === 'https://many.example.com',
      );
      expect(manyCalls).toHaveLength(8);
    });
  });

  describe('HLS resource URL TTL cache and in-flight deduplication', () => {
    it('reuses sniffer-parsed HLS key, map, and media URLs with zero redundant manifest fetches', async () => {
      const masterUrl = 'https://media.example.com/lecture/master.m3u8';
      const playlistBody = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="https://audio.example.com/en.m3u8"',
        '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin"',
        '#EXT-X-MAP:URI="https://init.example.com/init.mp4"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="aud"',
        'https://cdn.example.com/720p.m3u8',
      ].join('\n');

      const fetchMock = vi.fn(async () => makeTextResponse(playlistBody));
      vi.stubGlobal('fetch', fetchMock);

      const sniffer = new MediaSniffer();
      sniffer.onBeforeRequest({
        tabId: 1,
        url: masterUrl,
        method: 'GET',
      } as unknown as chrome.webRequest.WebRequestBodyDetails);

      await vi.waitFor(async () => {
        const items = await mediaStore.getTabMedia(1);
        expect(items.some((item) => item.url === masterUrl)).toBe(true);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Reset fetch call counter; cookie collection for the detected manifest must issue zero fetches.
      fetchMock.mockClear();

      mockEnv.mockChrome.cookies.getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) => {
        if (!details.url) return [];
        const origin = new URL(details.url).origin;
        return [makeCookie(details.url, 'tok', origin.replace('https://', ''))];
      });

      const cookies = await collectCookiesForRequest([masterUrl], [masterUrl]);
      expect(fetchMock).toHaveBeenCalledTimes(0);
      expect(Object.keys(cookies)).toEqual([
        'https://media.example.com',
        'https://audio.example.com',
        'https://keys.example.com',
        'https://init.example.com',
      ]);
    });

    it('falls back to live fetch after TTL expiry and evicts oldest entries at cache capacity', async () => {
      vi.useFakeTimers();
      const manifestUrl = 'https://media.example.com/ttl/master.m3u8';
      cacheHlsResourceUrlsFromManifest(
        manifestUrl,
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys1.example.com/k.bin"\n',
      );

      const fetchMock = vi.fn(async () =>
        makeTextResponse('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys2.example.com/k.bin"\n'),
      );
      vi.stubGlobal('fetch', fetchMock);

      // Warm hit before TTL expires.
      expect(await collectHlsResourceUrls([manifestUrl])).toEqual(['https://keys1.example.com/k.bin']);
      expect(fetchMock).toHaveBeenCalledTimes(0);

      // Expire TTL -> live fetch fallback.
      vi.advanceTimersByTime(HLS_RESOURCE_CACHE_TTL_MS + 1);
      expect(await collectHlsResourceUrls([manifestUrl])).toEqual(['https://keys2.example.com/k.bin']);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Re-warm manifestUrl, then fill cache beyond HLS_RESOURCE_CACHE_MAX_ENTRIES to evict it.
      cacheHlsResourceUrlsFromManifest(
        manifestUrl,
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys1.example.com/k.bin"\n',
      );
      for (let i = 0; i < HLS_RESOURCE_CACHE_MAX_ENTRIES; i++) {
        cacheHlsResourceUrlsFromManifest(
          `https://evict${i}.example.com/m.m3u8`,
          `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://k${i}.example.com/k.bin"\n`,
        );
      }

      // Evicted entry triggers a live fetch again.
      fetchMock.mockClear();
      expect(await collectHlsResourceUrls([manifestUrl])).toEqual(['https://keys2.example.com/k.bin']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('deduplicates concurrent in-flight manifest fetches across parallel collectCookiesForRequest calls', async () => {
      const manifestUrl = 'https://shared.example.com/master.m3u8';
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });

      const fetchMock = vi.fn(async () => {
        await fetchGate;
        return makeTextResponse('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin"\n');
      });
      vi.stubGlobal('fetch', fetchMock);

      mockEnv.mockChrome.cookies.getAll = vi.fn(async (details: chrome.cookies.GetAllDetails) =>
        details.url ? [makeCookie(details.url, 'c', new URL(details.url).hostname)] : [],
      );

      const p1 = collectCookiesForRequest([manifestUrl], [manifestUrl]);
      const p2 = collectCookiesForRequest([manifestUrl], [manifestUrl]);
      const p3 = collectCookiesForRequest([manifestUrl], [manifestUrl]);

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      releaseFetch();
      const [c1, c2, c3] = await Promise.all([p1, p2, p3]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(c1).toEqual({
        'https://shared.example.com': 'c=shared.example.com',
        'https://keys.example.com': 'c=keys.example.com',
      });
      expect(c2).toEqual(c1);
      expect(c3).toEqual(c1);
    });
  });

  describe('Bounded concurrency in TaskCoordinator and PopupController', () => {
    it('resumes queued tasks with bounded concurrency while preventing double-submit and honoring cancellation', async () => {
      const tasks: Record<string, DownloadTask> = {};
      for (let i = 0; i < 8; i++) {
        const id = `queued_${i}`;
        tasks[id] = makeQueuedTask(id, `https://media${i}.example.com/master.m3u8`);
      }
      await chrome.storage.local.set({ tasks });

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      let inFlight = 0;
      let peakInFlight = 0;
      const gates = new Map<string, () => void>();
      const proto = Object.getPrototypeOf(coordinator) as {
        attachCookies: (request: NativeDownloadRequest) => Promise<void>;
      };
      const spy = vi.spyOn(proto, 'attachCookies').mockImplementation(async (request: NativeDownloadRequest) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>((resolve) => {
          gates.set(request.taskId, resolve);
        });
        inFlight -= 1;
      });

      // Single recovery pass processes 8 queued tasks with bounded concurrency of 4.
      const resumePromise = coordinator.resumeQueuedTasks();

      await vi.waitFor(() => {
        expect(gates.size).toBe(4);
      });
      expect(peakInFlight).toBe(4);

      // Cancel one in-flight task before its cookies resolve.
      await coordinator.handleTaskAction('queued_1', 'cancel');

      // Racing a second recovery pass while tasks are in-flight must not double-submit any task.
      const racingPass = coordinator.resumeQueuedTasks();

      // Release all tasks as they enter attachCookies.
      const releaseAll = async () => {
        while (gates.size > 0) {
          const entries = Array.from(gates.entries());
          gates.clear();
          for (const [, release] of entries) release();
          await Promise.resolve();
          await Promise.resolve();
        }
      };

      const poller = setInterval(() => {
        void releaseAll();
      }, 5);
      try {
        await Promise.all([resumePromise, racingPass]);
      } finally {
        clearInterval(poller);
      }

      const startedIds = client.startRequests().map((req) => req.taskId);
      // queued_1 was cancelled mid-provisioning so only 7 tasks start, each exactly once.
      expect(startedIds).toHaveLength(7);
      expect(new Set(startedIds).size).toBe(7);
      expect(startedIds).not.toContain('queued_1');
      spy.mockRestore();
    });

    it('starts separate-layout Mediasite group feeds with bounded concurrency and deterministic first taskId', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      for (let i = 0; i < 6; i++) {
        await mediaStore.addMediaItem(
          makeMediaItem({
            id: `feed_${i}`,
            groupId: 'grp_1',
            source: 'mediasite',
            url: `https://mediasite${i}.example.com/master.m3u8`,
          }),
        );
      }

      let inFlight = 0;
      let peakInFlight = 0;
      const proto = Object.getPrototypeOf(coordinator) as {
        attachCookies: (request: NativeDownloadRequest) => Promise<void>;
      };
      const spy = vi.spyOn(proto, 'attachCookies').mockImplementation(async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
      });

      const result = await coordinator.startDownload({ itemId: 'feed_0', layout: 'separate' });
      expect(result.taskId).toBeTruthy();
      expect(peakInFlight).toBeGreaterThan(1);
      expect(peakInFlight).toBeLessThanOrEqual(4);
      expect(client.startRequests()).toHaveLength(6);
      spy.mockRestore();
    });

    it('dispatches PopupController.downloadAll with bounded concurrency and rejects re-entrant calls', async () => {
      const mockDoc = {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      vi.stubGlobal('document', mockDoc);

      const controller = new PopupController();
      const items: MediaItem[] = Array.from({ length: 8 }, (_, i) =>
        makeMediaItem({
          id: `popup_item_${i}`,
          kind: 'direct',
          url: `https://cdn${i}.example.com/video.mp4`,
        }),
      );
      (controller as unknown as { state: Partial<PopupState> }).state = { items, tasks: [] };
      const selected = (controller as unknown as { selectedItemIds: Set<string> }).selectedItemIds;
      for (const item of items) selected.add(item.id);

      let inFlight = 0;
      let peakInFlight = 0;
      const sentIds: string[] = [];

      vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (msg: unknown) => {
        const message = msg as { type?: string; params?: { itemId?: string } };
        if (message?.type === 'startDownload') {
          sentIds.push(message.params?.itemId ?? '');
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlight -= 1;
          return { ok: true, data: { taskId: `t_${message.params?.itemId}` } };
        }
        return { ok: true, data: { items, tasks: [] } };
      });

      const first = controller.downloadAll();
      // Re-entrant call while in-flight must be ignored.
      await controller.downloadAll();
      await first;

      expect(peakInFlight).toBeGreaterThan(1);
      expect(peakInFlight).toBeLessThanOrEqual(4);
      expect(sentIds).toHaveLength(8);
      expect(new Set(sentIds).size).toBe(8);
    });
  });
});
