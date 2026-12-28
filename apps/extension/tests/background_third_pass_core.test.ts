import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BgRequest,
  ContentReport,
  DownloadTask,
  MediaItem,
  NativeDownloadRequest,
  NativeStatus,
  PopupState,
  StorageStatus,
  TaskInfo,
  TaskState,
} from '@viddock/shared';
import { DEFAULT_SETTINGS, emptyProgress } from '@viddock/shared';
import { lifecycle } from '../src/background/lifecycle.ts';
import { mediaStore } from '../src/background/media_store.ts';
import { type NativeClient, nativeClient } from '../src/background/native_client.ts';
import { sniffer } from '../src/background/sniffer.ts';
import { TaskCoordinator, taskCoordinator } from '../src/background/task_coordinator.ts';
import {
  handleNotificationButtonClick,
  handleRuntimeMessage,
  handleUiPortConnection,
} from '../src/background/index.ts';
import { createMockPort, setupChromeMock } from './mocks/chrome.ts';

interface SentRequest {
  type: string;
  request?: NativeDownloadRequest;
  taskId?: string;
  maxSimultaneous?: number;
  path?: string;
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

function makeMediaItem(partial: Partial<MediaItem> & { id: string; url: string; kind: MediaItem['kind'] }): MediaItem {
  return {
    tabId: 1,
    title: 'Hardening Test Video',
    pageUrl: 'https://portal.example.com/watch',
    qualities: [{ id: 'q1080', label: '1080p', ref: partial.url }],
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

function makeTask(partial: Partial<DownloadTask> & { id: string; state: TaskState }): DownloadTask {
  return {
    engine: 'native',
    kind: 'direct',
    title: 'Stored Task',
    sourceUrl: 'https://media.example.com/stored.mp4',
    pageUrl: 'https://portal.example.com/watch',
    progress: emptyProgress(),
    createdAt: partial.updatedAt ?? Date.now(),
    updatedAt: Date.now(),
    ...partial,
  };
}

function makeNativeRequest(taskId: string): NativeDownloadRequest {
  return {
    taskId,
    title: 'Resume Task',
    fileName: 'resume_task',
    container: 'mp4',
    tracks: [{ type: 'direct', url: 'https://media.example.com/resume.mp4' }],
    subtitles: [],
    subtitleMode: 'none',
    headers: { referer: 'https://portal.example.com/watch' },
    options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 1000 },
  };
}

interface TestResponse {
  ok: boolean;
  data?: unknown;
  error?: string;
}

describe('Third-pass core: bounds, recovery, cancel semantics, notifications and re-download', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    mockEnv = setupChromeMock();
    (mockEnv.mockChrome.runtime as unknown as { id: string }).id = 'viddock-extension';
    // Detach the module-level singleton from any port/timer left by an earlier test or module load.
    nativeClient.disconnect();
    await mediaStore.clearTabMedia(1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe('1. Bounded task history', () => {
    it('caps terminal history on hydrate, never evicts active/queued tasks, and keeps the object snapshot shape', async () => {
      const now = Date.now();
      await chrome.storage.local.set({
        tasks: {
          old_done: makeTask({ id: 'old_done', state: 'completed', updatedAt: now - 3_000 }),
          mid_done: makeTask({ id: 'mid_done', state: 'failed', updatedAt: now - 2_000 }),
          new_done: makeTask({ id: 'new_done', state: 'cancelled', updatedAt: now - 1_000 }),
          active_native: makeTask({ id: 'active_native', state: 'downloading', updatedAt: now - 500 }),
          queued_native: makeTask({ id: 'queued_native', state: 'queued', updatedAt: now - 100 }),
        },
      });

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient, { terminalTaskCap: 2 });
      await coordinator.init();

      // Oldest terminal record is evicted; active/queued records survive despite older timestamps.
      expect(coordinator.getTask('old_done')).toBeUndefined();
      expect(coordinator.getTask('mid_done')?.state).toBe('failed');
      expect(coordinator.getTask('new_done')?.state).toBe('cancelled');
      expect(coordinator.getTask('active_native')?.state).toBe('queued');
      expect(coordinator.getTask('active_native')?.interrupted).toBe(true);
      expect(coordinator.getTask('queued_native')).toBeDefined();

      const stored = (await chrome.storage.local.get('tasks')).tasks as unknown;
      expect(Array.isArray(stored)).toBe(false);
      expect(Object.keys(stored as Record<string, DownloadTask>).sort()).toEqual([
        'active_native',
        'mid_done',
        'new_done',
        'queued_native',
      ]);
    });

    it('evicts the oldest terminal task when a new completion exceeds the cap', async () => {
      const now = Date.now();
      await chrome.storage.local.set({
        tasks: {
          older_done: makeTask({ id: 'older_done', state: 'completed', updatedAt: now - 2_000 }),
          newer_done: makeTask({ id: 'newer_done', state: 'completed', updatedAt: now - 1_000 }),
          running: makeTask({ id: 'running', state: 'queued', updatedAt: now }),
        },
      });

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient, { terminalTaskCap: 2 });
      await coordinator.init();

      coordinator.handleNativeTaskUpdate({
        id: 'running',
        title: 'Running',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: 3_000,
        updatedAt: Date.now(),
      });
      coordinator.handleNativeTaskUpdate({
        id: 'running',
        title: 'Running',
        state: 'completed',
        progress: { ...emptyProgress(), percent: 100 },
        createdAt: 3_000,
        updatedAt: Date.now(),
      });
      await coordinator.flushPersistence();

      expect(coordinator.getTask('older_done')).toBeUndefined();
      expect(coordinator.getTask('newer_done')?.state).toBe('completed');
      expect(coordinator.getTask('running')?.state).toBe('completed');
      const stored = (await chrome.storage.local.get('tasks')).tasks as Record<string, DownloadTask>;
      expect(Object.keys(stored).sort()).toEqual(['newer_done', 'running']);
    });
  });

  describe('2. Coalesced persistence', () => {
    it('coalesces 100 progress-only ticks into one write and persists terminal state immediately', async () => {
      vi.useFakeTimers();
      const client = new MockNativeClient();
      client.connected = true;
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'coalesce_item', kind: 'direct', url: 'https://media.example.com/coalesce.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'coalesce_item' });
      coordinator.handleNativeTaskUpdate({
        id: taskId,
        title: 'Coalesce',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await coordinator.flushPersistence();

      const setSpy = vi.spyOn(mockEnv.localStorage, 'set');
      const taskWrites = () =>
        setSpy.mock.calls.filter(([items]) => Boolean(items) && typeof items === 'object' && 'tasks' in items).length;

      for (let tick = 0; tick < 100; tick += 1) {
        coordinator.handleNativeTaskUpdate({
          id: taskId,
          title: 'Coalesce',
          state: 'downloading',
          progress: { ...emptyProgress(), percent: tick + 1 },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        await vi.advanceTimersByTimeAsync(5);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      // Before this change every tick rewrote the whole task map (100 writes); now: one.
      expect(taskWrites()).toBe(1);

      coordinator.handleNativeTaskUpdate({
        id: taskId,
        title: 'Coalesce',
        state: 'completed',
        progress: { ...emptyProgress(), percent: 100 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      // Terminal state must be written without waiting for the coalescing window.
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(taskWrites()).toBe(2);
      const stored = (await chrome.storage.local.get('tasks')).tasks as Record<string, DownloadTask>;
      expect(stored[taskId]?.state).toBe('completed');
      await coordinator.flushPersistence();
      expect(taskWrites()).toBeLessThanOrEqual(2);
    });
  });

  describe('3. Watchdog alarm gating', () => {
    it('arms only for persisted native work: connected-but-idle clears, active/paused arm, completion clears', async () => {
      const createSpy = vi.spyOn(chrome.alarms, 'create');
      const clearSpy = vi.spyOn(chrome.alarms, 'clear');
      const getTasksSpy = vi.spyOn(taskCoordinator, 'getTasks').mockReturnValue([]);
      // A connected companion host must NOT arm the alarm: NativeClient connects on every SW wake.
      const statusSpy = vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: true, version: '1.0.0' });

      await lifecycle.updateWatchdogAlarm();
      expect(clearSpy).toHaveBeenCalledWith('viddock-watchdog');
      expect(createSpy).not.toHaveBeenCalled();

      getTasksSpy.mockReturnValue([makeTask({ id: 'active_native_task', state: 'downloading' })]);
      await lifecycle.updateWatchdogAlarm();
      expect(createSpy).toHaveBeenCalledWith('viddock-watchdog', { periodInMinutes: 1 });

      // A user-paused task has nothing to recover and must NOT keep waking the worker.
      createSpy.mockClear();
      clearSpy.mockClear();
      getTasksSpy.mockReturnValue([makeTask({ id: 'paused_native_task', state: 'paused' })]);
      await lifecycle.updateWatchdogAlarm();
      expect(createSpy).not.toHaveBeenCalled();
      expect(clearSpy).toHaveBeenCalledWith('viddock-watchdog');

      // A queued task that was interrupted needs a fresh host run: keep recovery armed.
      createSpy.mockClear();
      getTasksSpy.mockReturnValue([makeTask({ id: 'interrupted_queued', state: 'queued', interrupted: true })]);
      await lifecycle.updateWatchdogAlarm();
      expect(createSpy).toHaveBeenCalledWith('viddock-watchdog', { periodInMinutes: 1 });

      // Only terminal tasks remain (host still connected): idle again → alarm cleared.
      createSpy.mockClear();
      clearSpy.mockClear();
      getTasksSpy.mockReturnValue([
        makeTask({ id: 'completed_task', state: 'completed' }),
        makeTask({ id: 'failed_task', state: 'failed' }),
      ]);
      statusSpy.mockReturnValue({ connected: true, version: '1.0.0' });
      await lifecycle.updateWatchdogAlarm();
      expect(clearSpy).toHaveBeenCalledWith('viddock-watchdog');
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('re-arms through the coordinator work-state hook when a native download starts', async () => {
      const createSpy = vi.spyOn(chrome.alarms, 'create');
      vi.spyOn(chrome.alarms, 'clear');
      vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: false });
      const client = new MockNativeClient();
      client.connected = true;
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      vi.spyOn(taskCoordinator, 'getTasks').mockImplementation(() => coordinator.getTasks());
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      const unsubscribe = coordinator.onWorkStateChange(() => {
        void lifecycle.updateWatchdogAlarm();
      });
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'watchdog_item', kind: 'direct', url: 'https://media.example.com/watchdog.mp4' }),
      );

      await coordinator.startDownload({ itemId: 'watchdog_item' });
      // A freshly provisioned task is queued (not interrupted): recovery is not needed while the
      // current service worker owns the start.
      expect(createSpy).not.toHaveBeenCalledWith('viddock-watchdog', { periodInMinutes: 1 });
      const started = coordinator.getTasks().find((task) => task.title.includes('Hardening Test Video'));
      client.simulateTaskUpdate({
        id: started!.id,
        title: 'Watchdog Item',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await vi.waitFor(() => {
        expect(createSpy).toHaveBeenCalledWith('viddock-watchdog', { periodInMinutes: 1 });
      });
      unsubscribe();
    });

    it('clears the alarm once the last native task completes', async () => {
      const createSpy = vi.spyOn(chrome.alarms, 'create');
      const clearSpy = vi.spyOn(chrome.alarms, 'clear');
      vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: true, version: '1.0.0' });
      const client = new MockNativeClient();
      client.connected = true;
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      vi.spyOn(taskCoordinator, 'getTasks').mockImplementation(() => coordinator.getTasks());
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      const unsubscribe = coordinator.onWorkStateChange(() => {
        void lifecycle.updateWatchdogAlarm();
      });
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'watchdog_complete_item', kind: 'direct', url: 'https://media.example.com/wc.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'watchdog_complete_item' });
      client.simulateTaskUpdate({
        id: taskId,
        title: 'Watchdog Complete',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await vi.waitFor(() => {
        expect(createSpy).toHaveBeenCalledWith('viddock-watchdog', { periodInMinutes: 1 });
      });

      client.simulateTaskUpdate({
        id: taskId,
        title: 'Watchdog Complete',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      client.simulateTaskUpdate({
        id: taskId,
        title: 'Watchdog Complete',
        state: 'completed',
        progress: { ...emptyProgress(), percent: 100 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      await vi.waitFor(() => {
        expect(clearSpy).toHaveBeenCalledWith('viddock-watchdog');
      });
      unsubscribe();
    });

    it('clears a stale watchdog alarm on an idle tick and does not run session pruning there', async () => {
      const clearSpy = vi.spyOn(chrome.alarms, 'clear');
      vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: false });
      vi.spyOn(nativeClient, 'reconnectNow').mockImplementation(() => {});
      vi.spyOn(taskCoordinator, 'getTasks').mockReturnValue([]);
      await chrome.storage.session.set({ media_tab_1: [{ id: 'keep' }], media_tab_999: [{ id: 'orphan' }] });

      await lifecycle.onAlarm({ name: 'viddock-watchdog', scheduledTime: Date.now() });

      expect(clearSpy).toHaveBeenCalledWith('viddock-watchdog');
      // Round-2: orphan pruning is a startup/install repair, not a download-alarm side effect.
      const sessionAfterAlarm = await chrome.storage.session.get(null);
      expect(sessionAfterAlarm.media_tab_1).toBeDefined();
      expect(sessionAfterAlarm.media_tab_999).toBeDefined();

      await lifecycle.pruneOrphanedSessionMedia();
      const pruned = await chrome.storage.session.get(null);
      expect(pruned.media_tab_1).toBeDefined();
      expect(pruned.media_tab_999).toBeUndefined();
    });
  });

  describe('4. Native resume de-duplication and keepalive', () => {
    it('does not submit a second download.start while a fresh start is still provisioning', async () => {
      const client = new MockNativeClient();
      client.connected = true;
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'provision_item', kind: 'direct', url: 'https://media.example.com/provision.mp4' }),
      );

      // Widen the provisioning window: cookie collection is the awaited step between persisting the
      // queued task and submitting download.start.
      const proto = Object.getPrototypeOf(coordinator) as {
        attachCookies: (request: unknown) => Promise<void>;
      };
      const originalAttach = proto.attachCookies;
      let releaseCookies!: () => void;
      const cookieGate = new Promise<void>((resolve) => {
        releaseCookies = resolve;
      });
      const attachSpy = vi.spyOn(proto, 'attachCookies').mockImplementation(async (request: unknown) => {
        await cookieGate;
        return originalAttach.call(coordinator, request);
      });

      const startPromise = coordinator.startDownload({ itemId: 'provision_item' });
      await vi.waitFor(() => {
        expect(coordinator.getTasks().some((task) => task.engine === 'native' && task.state === 'queued')).toBe(true);
      });

      // Recovery passes that race the still-provisioning start must not double-submit.
      await coordinator.resumeQueuedTasks();
      await coordinator.resumeQueuedTasks();
      releaseCookies();
      const { taskId } = await startPromise;
      await coordinator.resumeQueuedTasks();

      await vi.waitFor(() => {
        expect(client.startRequests().filter((sent) => sent.taskId === taskId)).toHaveLength(1);
      });
      attachSpy.mockRestore();
    });

    it('submits exactly one download.start when reconnect and watchdog recovery race', async () => {
      const request = makeNativeRequest('resume_dup');
      await chrome.storage.local.set({
        tasks: {
          resume_dup: makeTask({ id: 'resume_dup', state: 'queued', interrupted: true, request, runId: 'run_old' }),
        },
      });

      const client = new MockNativeClient();
      client.connected = true;
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      expect(coordinator.getTask('resume_dup')?.state).toBe('queued');

      await Promise.all([coordinator.resumeQueuedTasks(), coordinator.resumeQueuedTasks()]);
      await coordinator.resumeQueuedTasks();

      const startsFor = () => client.startRequests().filter((sent) => sent.taskId === 'resume_dup');
      expect(startsFor()).toHaveLength(1);

      client.simulateTaskUpdate({
        id: 'resume_dup',
        runId: startsFor()[0]!.runId,
        title: 'Resume Task',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      expect(coordinator.getTask('resume_dup')?.state).toBe('downloading');

      // After a host loss the task becomes recoverable again and is resubmitted exactly once.
      client.simulateStatusChange({ connected: false });
      client.simulateStatusChange({ connected: true });
      await vi.waitFor(() => expect(startsFor()).toHaveLength(2));
    });

    it('sends a periodic hello only while a native task is active', async () => {
      vi.useFakeTimers();
      const client = new MockNativeClient();
      client.connected = true;
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'keepalive_item', kind: 'direct', url: 'https://media.example.com/keepalive.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'keepalive_item' });
      client.requests.length = 0;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.requests.filter((sent) => sent.type === 'hello')).toHaveLength(0);

      client.simulateTaskUpdate({
        id: taskId,
        title: 'Keepalive',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(client.requests.filter((sent) => sent.type === 'hello')).toHaveLength(2);

      client.simulateTaskUpdate({
        id: taskId,
        title: 'Keepalive',
        state: 'completed',
        progress: { ...emptyProgress(), percent: 100 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      client.requests.length = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.requests.filter((sent) => sent.type === 'hello')).toHaveLength(0);
    });
  });

  describe('5. Chrome user-cancel semantics', () => {
    it('maps USER_CANCELED to cancelled without a failure notification or retry banner', async () => {
      const notifySpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'user_cancel_item',
          kind: 'direct',
          url: 'https://media.example.com/user-cancel.mp4',
        }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'user_cancel_item' });
      expect(coordinator.getTask(taskId)?.engine).toBe('chrome');

      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'interrupted', previous: 'in_progress' },
        error: { current: 'USER_CANCELED', previous: '' },
      });

      const cancelled = coordinator.getTask(taskId)!;
      expect(cancelled.state).toBe('cancelled');
      expect(cancelled.error).toBeUndefined();
      expect(cancelled.errorCode).toBeUndefined();
      expect(notifySpy).not.toHaveBeenCalled();

      // A late `complete` delta must not resurrect a user-cancelled task.
      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'interrupted' },
      });
      expect(coordinator.getTask(taskId)?.state).toBe('cancelled');
      expect(notifySpy).not.toHaveBeenCalled();
    });

    it('maps USER_CANCELED from the downloads.search reconciliation path too', async () => {
      type DownloadsMock = typeof mockEnv.mockChrome.downloads & {
        search: (query: chrome.downloads.DownloadQuery) => Promise<chrome.downloads.DownloadItem[]>;
      };
      (mockEnv.mockChrome.downloads as DownloadsMock).search = vi.fn(async () => [
        makeChromeDownloadItem({ id: 101, state: 'interrupted', error: 'USER_CANCELED' }),
      ]);

      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'user_cancel_poll', kind: 'direct', url: 'https://media.example.com/poll.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'user_cancel_poll' });
      await coordinator.refreshChromeProgress();

      const task = coordinator.getTask(taskId)!;
      expect(task.state).toBe('cancelled');
      expect(task.error).toBeUndefined();
    });

    it('still reports a genuine Chrome interruption as failed', async () => {
      const notifySpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'genuine_fail', kind: 'direct', url: 'https://media.example.com/fail.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'genuine_fail' });

      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'interrupted', previous: 'in_progress' },
        error: { current: 'NETWORK_FAILED', previous: '' },
      });
      expect(coordinator.getTask(taskId)?.state).toBe('failed');
      expect(coordinator.getTask(taskId)?.errorCode).toBe('DOWNLOAD_INTERRUPTED');
      await vi.waitFor(() => expect(notifySpy).toHaveBeenCalled());
    });
  });

  describe('6. Privileged message sender validation', () => {
    const extensionPageSender = {
      id: 'viddock-extension',
      url: 'chrome-extension://viddock-extension/dashboard/index.html',
    } as chrome.runtime.MessageSender;
    const contentScriptSender = {
      id: 'viddock-extension',
      tab: { id: 5, url: 'https://evil.example/page' } as chrome.tabs.Tab,
      url: 'https://evil.example/page',
    } as chrome.runtime.MessageSender;

    function sendMessage(
      message: BgRequest | ContentReport,
      sender: chrome.runtime.MessageSender,
    ): Promise<TestResponse> {
      return new Promise((resolve) => {
        handleRuntimeMessage(message, sender, (response) => resolve(response as TestResponse));
      });
    }

    it('rejects every privileged request type from a content-script-shaped sender', async () => {
      const privilegedRequests: BgRequest[] = [
        { type: 'getState' },
        { type: 'refresh', tabId: 1 },
        { type: 'startDownload', params: { itemId: 'item-1' } },
        { type: 'taskAction', taskId: 'task-1', action: 'cancel' },
        { type: 'redownload', taskId: 'task-1' },
        { type: 'clearCompleted' },
        { type: 'clearFinished', scopes: ['failed'] },
        { type: 'getSettings' },
        { type: 'setSettings', settings: { theme: 'dark' } },
        { type: 'nativeStatus' },
        { type: 'diagnostics' },
        { type: 'cacheInfo' },
        { type: 'cacheClear' },
      ];

      for (const request of privilegedRequests) {
        const response = await sendMessage(request, contentScriptSender);
        expect(response.ok, `type=${request.type}`).toBe(false);
        expect(response.error).toContain('untrusted sender');
      }
    });

    it('rejects senders with the wrong extension id or a missing extension URL', async () => {
      const wrongId = {
        id: 'some-other-extension',
        url: 'chrome-extension://viddock-extension/popup/index.html',
      } as chrome.runtime.MessageSender;
      const noUrl = { id: 'viddock-extension' } as chrome.runtime.MessageSender;

      expect((await sendMessage({ type: 'getSettings' }, wrongId)).ok).toBe(false);
      expect((await sendMessage({ type: 'getSettings' }, noUrl)).ok).toBe(false);
    });

    it('accepts privileged requests from an extension page and still accepts content reports from tabs', async () => {
      const settingsSpy = vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
      const accepted = await sendMessage({ type: 'getSettings' }, extensionPageSender);
      expect(accepted.ok).toBe(true);
      expect(accepted.data).toEqual(DEFAULT_SETTINGS);
      expect(settingsSpy).toHaveBeenCalled();

      const reportSpy = vi.spyOn(sniffer, 'handleContentReport').mockResolvedValue();
      const report: ContentReport = {
        type: 'domMedia',
        pageTitle: 'Page',
        pageUrl: 'https://evil.example/page',
        media: [{ url: 'https://evil.example/video.mp4', kind: 'video' }],
      };
      const reportResponse = await sendMessage(report, contentScriptSender);
      expect(reportResponse.ok).toBe(true);
      expect(reportSpy).toHaveBeenCalledWith(5, report, contentScriptSender);
    });
  });

  describe('7. Completion/failure notification actions', () => {
    function enableNotificationButtons(): void {
      (mockEnv.mockChrome.notifications as unknown as Record<string, unknown>).onButtonClicked = {
        addListener: vi.fn(),
      };
    }

    it('adds Open file / Show in folder buttons for completed tasks and maps clicks', async () => {
      enableNotificationButtons();
      const createSpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'notify_complete', kind: 'direct', url: 'https://media.example.com/notify.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'notify_complete' });

      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'in_progress' },
      });

      await vi.waitFor(() => expect(createSpy).toHaveBeenCalled());
      const [notificationId, options] = createSpy.mock.calls.at(-1)!;
      expect(notificationId).toBe(`viddock_${taskId}`);
      expect(options.buttons).toEqual([{ title: 'Open file' }, { title: 'Show in folder' }]);
      expect(coordinator.getNotificationButtonAction(notificationId, 0)).toEqual({ taskId, action: 'open' });
      expect(coordinator.getNotificationButtonAction(notificationId, 1)).toEqual({ taskId, action: 'reveal' });
    });

    it('adds Retry / Open dashboard buttons for failed native tasks', async () => {
      enableNotificationButtons();
      const createSpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
      const client = new MockNativeClient();
      client.connected = true;
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'notify_failed', kind: 'direct', url: 'https://media.example.com/notify-fail.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'notify_failed' });
      client.simulateTaskUpdate({
        id: taskId,
        title: 'Notify Failed',
        state: 'failed',
        error: 'network down',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      await vi.waitFor(() => expect(createSpy).toHaveBeenCalled());
      const [notificationId, options] = createSpy.mock.calls.at(-1)!;
      expect(options.title).toBe('VidDock Download Failed');
      expect(options.buttons).toEqual([{ title: 'Retry' }, { title: 'Open dashboard' }]);
      expect(coordinator.getNotificationButtonAction(notificationId, 0)).toEqual({ taskId, action: 'retry' });
      expect(coordinator.getNotificationButtonAction(notificationId, 1)).toEqual({ taskId, action: 'dashboard' });
    });

    it('degrades to a button-less notification when buttons are unsupported', async () => {
      const createSpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'notify_nobuttons', kind: 'direct', url: 'https://media.example.com/plain.mp4' }),
      );
      await coordinator.startDownload({ itemId: 'notify_nobuttons' });
      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'in_progress' },
      });

      await vi.waitFor(() => expect(createSpy).toHaveBeenCalled());
      const [, options] = createSpy.mock.calls.at(-1)!;
      expect(options.buttons).toBeUndefined();
    });

    it('routes notification button clicks to task actions or the dashboard', async () => {
      const actionSpy = vi.spyOn(taskCoordinator, 'handleTaskAction').mockResolvedValue();
      const lookupSpy = vi
        .spyOn(taskCoordinator, 'getNotificationButtonAction')
        .mockReturnValue({ taskId: 'task_notify', action: 'open' });
      await handleNotificationButtonClick('viddock_task_notify', 0);
      expect(lookupSpy).toHaveBeenCalledWith('viddock_task_notify', 0);
      expect(actionSpy).toHaveBeenCalledWith('task_notify', 'open');

      lookupSpy.mockReturnValue({ taskId: 'task_notify', action: 'dashboard' });
      const createTabSpy = vi.spyOn(mockEnv.mockChrome.tabs, 'create');
      mockEnv.mockChrome.tabs.query = vi.fn(async () => []) as unknown as typeof mockEnv.mockChrome.tabs.query;
      await handleNotificationButtonClick('viddock_task_notify', 1);
      expect(createTabSpy).toHaveBeenCalledWith({ url: 'chrome-extension://viddock-extension/dashboard/index.html' });

      lookupSpy.mockReturnValue(null);
      await handleNotificationButtonClick('unknown_notification', 0);
      expect(actionSpy).toHaveBeenCalledTimes(1);
    });

    it('resolves notification buttons after a service-worker restart from the notification id', async () => {
      // Simulate a restarted worker: the task is rehydrated from storage, the in-memory notification
      // map is empty, but the deterministic `viddock_<taskId>` id must still resolve.
      const completed = makeTask({ id: 'rehydrated_notify', state: 'completed', updatedAt: Date.now() });
      await chrome.storage.local.set({ tasks: { rehydrated_notify: completed } });
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      expect(coordinator.getTask('rehydrated_notify')?.state).toBe('completed');
      expect(coordinator.getNotificationButtonAction('viddock_rehydrated_notify', 0)).toEqual({
        taskId: 'rehydrated_notify',
        action: 'open',
      });
      expect(coordinator.getNotificationButtonAction('viddock_rehydrated_notify', 1)).toEqual({
        taskId: 'rehydrated_notify',
        action: 'reveal',
      });
      expect(coordinator.getNotificationButtonAction('viddock_missing_task', 0)).toBeNull();
    });
  });

  describe('8. Re-download backend and Chrome retry filename', () => {
    function sendMessage(
      message: BgRequest | ContentReport,
      sender: chrome.runtime.MessageSender,
    ): Promise<TestResponse> {
      return new Promise((resolve) => {
        handleRuntimeMessage(message, sender, (response) => resolve(response as TestResponse));
      });
    }

    const extensionPageSender = {
      id: 'viddock-extension',
      url: 'chrome-extension://viddock-extension/dashboard/index.html',
    } as chrome.runtime.MessageSender;

    it('re-downloads a failed native task as a new task without mutating history', async () => {
      const client = new MockNativeClient();
      client.connected = true;
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'redl_native_item', kind: 'direct', url: 'https://media.example.com/redl.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'redl_native_item' });
      const originalStart = client.startRequests()[0]!;
      client.simulateTaskUpdate({
        id: taskId,
        title: 'Redownload Native',
        state: 'failed',
        error: 'network',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      expect(coordinator.getTask(taskId)?.state).toBe('failed');

      const created = await coordinator.redownload(taskId);

      expect(created.id).not.toBe(taskId);
      expect(created.engine).toBe('native');
      expect(created.state).toBe('queued');
      expect(created.request?.taskId).toBe(created.id);
      // The returned UI copy is sanitized; credentials are re-collected only for the host request.
      expect(created.request?.headers.cookies).toBeUndefined();

      const starts = client.startRequests();
      expect(starts).toHaveLength(2);
      const resent = starts[1]!;
      expect(resent.taskId).toBe(created.id);
      expect(resent.runId).not.toBe(originalStart.runId);
      expect(resent.tracks).toEqual(originalStart.tracks);
      expect(resent.headers.cookies).toEqual({ 'https://media.example.com': 'session_auth=token_xyz_123' });

      const historical = coordinator.getTask(taskId)!;
      expect(historical.state).toBe('failed');
      expect(historical.request?.taskId).toBe(taskId);
      expect(coordinator.getTasks().map((task) => task.id)).toEqual(expect.arrayContaining([taskId, created.id]));
    });

    it('re-downloads a completed Chrome task with the same URL and template-derived filename', async () => {
      const downloadSpy = vi
        .spyOn(mockEnv.mockChrome.downloads, 'download')
        .mockResolvedValueOnce(101)
        .mockResolvedValueOnce(202);
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ directViaChrome: true, filenameTemplate: '{title}_{quality}' });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'redl_chrome_item',
          kind: 'direct',
          url: 'https://media.example.com/redl.webm',
          mimeType: 'video/webm',
        }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'redl_chrome_item' });
      const initialFilename = (downloadSpy.mock.calls[0]?.[0] as chrome.downloads.DownloadOptions).filename;
      expect(initialFilename).toMatch(/Hardening Test Video_1080p\.webm$/);
      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'in_progress' },
      });

      const created = await coordinator.redownload(taskId);

      expect(created.id).not.toBe(taskId);
      expect(created.engine).toBe('chrome');
      expect(created.state).toBe('downloading');
      expect(created.chromeDownloadId).toBe(202);
      const redownloadOptions = downloadSpy.mock.calls[1]?.[0] as chrome.downloads.DownloadOptions;
      expect(redownloadOptions.url).toBe('https://media.example.com/redl.webm');
      expect(redownloadOptions.filename).toBe(initialFilename);

      const historical = coordinator.getTask(taskId)!;
      expect(historical.state).toBe('completed');
      expect(historical.chromeDownloadId).toBe(101);
    });

    it('rejects re-download of unknown or non-terminal tasks with a clear error', async () => {
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      await expect(coordinator.redownload('missing_task')).rejects.toThrow('Task missing_task not found');

      await coordinator.setSettings({ directViaChrome: false });
      await mediaStore.addMediaItem(
        makeMediaItem({ id: 'redl_active', kind: 'direct', url: 'https://media.example.com/active.mp4' }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'redl_active' });
      await expect(coordinator.redownload(taskId)).rejects.toThrow(
        'Only completed, failed or cancelled tasks can be re-downloaded',
      );
    });

    it('routes the redownload request and returns the new task in the ok envelope', async () => {
      const created = makeTask({ id: 'new_redownload_task', state: 'queued' });
      const spy = vi.spyOn(taskCoordinator, 'redownload').mockResolvedValue(created);

      const response = await sendMessage({ type: 'redownload', taskId: 'old_task' }, extensionPageSender);

      expect(response.ok).toBe(true);
      expect(response.data).toEqual(created);
      expect(spy).toHaveBeenCalledWith('old_task');
    });

    it('keeps the initial template-derived filename when retrying a Chrome download', async () => {
      const downloadSpy = vi.spyOn(mockEnv.mockChrome.downloads, 'download').mockResolvedValue(101);
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      await coordinator.setSettings({ filenameTemplate: '{title}_{quality}' });
      await mediaStore.addMediaItem(
        makeMediaItem({
          id: 'retry_filename_item',
          kind: 'direct',
          url: 'https://media.example.com/retry-name.webm',
          mimeType: 'video/webm',
        }),
      );
      const { taskId } = await coordinator.startDownload({ itemId: 'retry_filename_item' });
      const initialFilename = (downloadSpy.mock.calls[0]?.[0] as chrome.downloads.DownloadOptions).filename;

      await coordinator.handleTaskAction(taskId, 'cancel');
      await coordinator.handleTaskAction(taskId, 'retry');

      const retriedFilename = (downloadSpy.mock.calls.at(-1)?.[0] as chrome.downloads.DownloadOptions).filename;
      expect(retriedFilename).toBe(initialFilename);
      expect(retriedFilename).toMatch(/Hardening Test Video_1080p\.webm$/);
    });
  });

  describe('9. UI port sender validation (follow-up)', () => {
    it('accepts a viddock-ui port from this extension page', () => {
      const registerSpy = vi.spyOn(taskCoordinator, 'registerUiPort').mockImplementation(() => {});
      const disconnect = vi.fn();
      const port = {
        name: 'viddock-ui',
        sender: { id: 'viddock-extension', url: 'chrome-extension://viddock-extension/popup/index.html' },
        disconnect,
        onDisconnect: { addListener: vi.fn() },
      } as unknown as chrome.runtime.Port;

      handleUiPortConnection(port);

      expect(registerSpy).toHaveBeenCalledWith(port);
      expect(disconnect).not.toHaveBeenCalled();
    });

    it('rejects, disconnects and logs a viddock-ui port opened by a content-script-shaped sender', () => {
      const registerSpy = vi.spyOn(taskCoordinator, 'registerUiPort');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const disconnect = vi.fn();
      const port = {
        name: 'viddock-ui',
        sender: { id: 'viddock-extension', tab: { id: 5 }, url: 'https://evil.example/page' },
        disconnect,
        onDisconnect: { addListener: vi.fn() },
      } as unknown as chrome.runtime.Port;

      handleUiPortConnection(port);

      expect(registerSpy).not.toHaveBeenCalled();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('untrusted sender'));
    });

    it('ignores ports with other names before any sender check', () => {
      const registerSpy = vi.spyOn(taskCoordinator, 'registerUiPort');
      const disconnect = vi.fn();
      const port = { name: 'other-channel', disconnect } as unknown as chrome.runtime.Port;

      handleUiPortConnection(port);

      expect(registerSpy).not.toHaveBeenCalled();
      expect(disconnect).not.toHaveBeenCalled();
    });
  });

  describe('10. Clear-finished scopes (round 2)', () => {
    const extensionPageSender = {
      id: 'viddock-extension',
      url: 'chrome-extension://viddock-extension/dashboard/index.html',
    } as chrome.runtime.MessageSender;

    function sendMessage(message: BgRequest, sender: chrome.runtime.MessageSender): Promise<TestResponse> {
      return new Promise((resolve) => {
        handleRuntimeMessage(message, sender, (response) => resolve(response as TestResponse));
      });
    }

    async function seedTerminalTasks(): Promise<void> {
      await chrome.storage.local.set({
        tasks: {
          done_task: makeTask({ id: 'done_task', state: 'completed', updatedAt: Date.now() - 3_000 }),
          failed_task: makeTask({ id: 'failed_task', state: 'failed', updatedAt: Date.now() - 2_000 }),
          cancelled_task: makeTask({ id: 'cancelled_task', state: 'cancelled', updatedAt: Date.now() - 1_000 }),
          running_task: makeTask({ id: 'running_task', state: 'queued', updatedAt: Date.now() }),
        },
      });
    }

    it('removes only the requested scope and reports the count', async () => {
      await seedTerminalTasks();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      expect(coordinator.getTasks()).toHaveLength(4);

      await expect(coordinator.clearFinished(['failed'])).resolves.toEqual({ removed: 1 });
      expect(coordinator.getTask('failed_task')).toBeUndefined();
      expect(coordinator.getTask('done_task')).toBeDefined();
      expect(coordinator.getTask('cancelled_task')).toBeDefined();
      expect(coordinator.getTask('running_task')).toBeDefined();
      expect(
        client.requests.some((request) => request.type === 'download.remove' && request.taskId === 'failed_task'),
      ).toBe(true);
    });

    it('supports each scope and combined scopes without touching queued work', async () => {
      await seedTerminalTasks();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      expect(await coordinator.clearFinished(['completed'])).toEqual({ removed: 1 });
      expect(coordinator.getTask('done_task')).toBeUndefined();
      expect(coordinator.getTask('failed_task')).toBeDefined();
      expect(coordinator.getTask('cancelled_task')).toBeDefined();
      expect(coordinator.getTask('running_task')?.state).toBe('queued');

      expect(await coordinator.clearFinished(['failed', 'cancelled'])).toEqual({ removed: 2 });
      expect(coordinator.getTasks().map((task) => task.id)).toEqual(['running_task']);
    });

    it('ignores unknown scopes and empty/undefined scope lists safely', async () => {
      await seedTerminalTasks();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      expect(await coordinator.clearFinished(['bogus' as never])).toEqual({ removed: 0 });
      expect(coordinator.getTasks()).toHaveLength(4);
      expect(await coordinator.clearFinished([])).toEqual({ removed: 0 });
      expect(await coordinator.clearFinished(undefined as never)).toEqual({ removed: 0 });
    });

    it('is routed with the { ok: true, data: { removed } } envelope', async () => {
      const spy = vi.spyOn(taskCoordinator, 'clearFinished').mockResolvedValue({ removed: 2 });
      const response = await sendMessage(
        { type: 'clearFinished', scopes: ['completed', 'failed'] },
        extensionPageSender,
      );
      expect(response).toEqual({ ok: true, data: { removed: 2 } });
      expect(spy).toHaveBeenCalledWith(['completed', 'failed']);
    });
  });

  describe('11. Terminal retention and signed-URL redaction (round 2)', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;

    it('prunes terminal tasks older than 30 days while keeping recent and non-terminal records', async () => {
      const now = Date.now();
      await chrome.storage.local.set({
        tasks: {
          expired_done: makeTask({ id: 'expired_done', state: 'completed', updatedAt: now - 31 * DAY_MS }),
          recent_done: makeTask({ id: 'recent_done', state: 'completed', updatedAt: now - DAY_MS }),
          very_old_active: makeTask({ id: 'very_old_active', state: 'downloading', updatedAt: now - 90 * DAY_MS }),
        },
      });
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      expect(coordinator.getTask('expired_done')).toBeUndefined();
      expect(coordinator.getTask('recent_done')?.state).toBe('completed');
      expect(coordinator.getTask('very_old_active')?.state).toBe('queued'); // hydrated, never age-pruned
    });

    it('redacts credential query params from persisted terminal snapshots only', async () => {
      const signedUrl = 'https://media.example.com/lecture.mp4?token=SECRET_TOKEN&Signature=SIG_VALUE&id=42';
      const request = makeNativeRequest('retention_task');
      request.tracks = [{ type: 'direct', url: signedUrl }];
      request.subtitles = [{ url: 'https://subs.example.com/en.vtt?X-Amz-Signature=SUB_SIG&lang=en', language: 'en' }];
      await chrome.storage.local.set({
        tasks: {
          retention_task: makeTask({
            id: 'retention_task',
            state: 'downloading',
            request,
            sourceUrl: signedUrl,
            updatedAt: Date.now(),
          }),
          queued_task: makeTask({
            id: 'queued_task',
            state: 'downloading',
            request: { ...request, taskId: 'queued_task' },
            sourceUrl: signedUrl,
            updatedAt: Date.now(),
          }),
        },
      });
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      // Complete one task through the normal host-update path (hydrate turns downloading into queued).
      coordinator.handleNativeTaskUpdate({
        id: 'retention_task',
        title: 'Retention',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      coordinator.handleNativeTaskUpdate({
        id: 'retention_task',
        title: 'Retention',
        state: 'completed',
        progress: { ...emptyProgress(), percent: 100 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await coordinator.flushPersistence();

      const stored = (await chrome.storage.local.get('tasks')).tasks as Record<string, DownloadTask>;
      const completedSnapshot = JSON.stringify(stored.retention_task);
      expect(completedSnapshot).not.toContain('token=');
      expect(completedSnapshot).not.toContain('SECRET_TOKEN');
      expect(completedSnapshot).not.toContain('Signature=');
      expect(completedSnapshot).not.toContain('X-Amz-Signature');
      expect(stored.retention_task?.sourceUrl).toContain('id=42'); // non-credential params survive

      // Non-terminal persisted copy keeps the URLs intact (needed for resume).
      expect(JSON.stringify(stored.queued_task)).toContain('SECRET_TOKEN');

      // The in-memory terminal record keeps the original request for this SW lifetime (re-download).
      expect(coordinator.getTask('retention_task')?.request?.tracks[0]?.url).toBe(signedUrl);
    });

    it('redacts thumbnail, error, warnings, CDN tokens, userinfo, and fragments in persisted terminal tasks', async () => {
      const signedSource =
        'https://user:pw@media.example.com/lecture.mp4?access_token=AT_SECRET&hdnts=HDNTS_SECRET&x-goog-signature=GOOG_SIG&id=99#frag_secret';
      const signedThumb =
        'https://media.example.com/poster.jpg?jwt=JWT_SECRET&key-pair-id=KP_SECRET&__gda__=GDA_SECRET&w=320#hash_secret';
      const signedReferer =
        'https://portal.example.com/watch?auth_key=AUTH_KEY_SECRET&expire=1999999999&course=101#sec';
      const request = makeNativeRequest('expanded_redaction_task');
      request.tracks = [
        {
          type: 'hls',
          url: signedSource,
          variantUrl: 'https://media.example.com/v.m3u8?hmac=HMAC_SECRET&q=1080',
          audioUrl: 'https://media.example.com/a.m3u8?x-amz-credential=AMZ_SECRET&lang=en',
        },
      ];
      request.headers = { referer: signedReferer };
      await chrome.storage.local.set({
        tasks: {
          expanded_redaction_task: makeTask({
            id: 'expanded_redaction_task',
            state: 'downloading',
            request,
            sourceUrl: signedSource,
            pageUrl: signedReferer,
            thumbnail: signedThumb,
            updatedAt: Date.now(),
          }),
        },
      });
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();

      coordinator.handleNativeTaskUpdate({
        id: 'expanded_redaction_task',
        title: 'Expanded Redaction',
        state: 'downloading',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      coordinator.handleNativeTaskUpdate({
        id: 'expanded_redaction_task',
        title: 'Expanded Redaction',
        state: 'failed',
        error: `Failed fetching https://user:pw@media.example.com/seg.ts?access_token=ERR_SECRET&seq=4#err_frag (403).`,
        warnings: [
          `Skipped subtitle https://subs.example.com/en.vtt?jwt=WARN_SECRET&lang=en#warn_frag due to timeout.`,
        ],
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await coordinator.flushPersistence();

      const stored = (await chrome.storage.local.get('tasks')).tasks as Record<string, DownloadTask>;
      const persisted = stored.expanded_redaction_task!;
      const serialized = JSON.stringify(persisted);

      for (const secret of [
        'user:pw',
        'AT_SECRET',
        'HDNTS_SECRET',
        'GOOG_SIG',
        'frag_secret',
        'JWT_SECRET',
        'KP_SECRET',
        'GDA_SECRET',
        'hash_secret',
        'AUTH_KEY_SECRET',
        'HMAC_SECRET',
        'AMZ_SECRET',
        'ERR_SECRET',
        'err_frag',
        'WARN_SECRET',
        'warn_frag',
      ]) {
        expect(serialized).not.toContain(secret);
      }
      expect(persisted.thumbnail).toBe('https://media.example.com/poster.jpg?w=320');
      expect(persisted.error).toBe('Failed fetching https://media.example.com/seg.ts?seq=4 (403).');
      expect(persisted.warnings).toEqual(['Skipped subtitle https://subs.example.com/en.vtt?lang=en due to timeout.']);
      expect(persisted.sourceUrl).toBe('https://media.example.com/lecture.mp4?id=99');
      expect(persisted.request?.headers.referer).toBe('https://portal.example.com/watch?course=101');
    });

    it('erases Chrome download history for every evicted Chrome-backed task on pruneTerminalTasks', async () => {
      const now = Date.now();
      const eraseSpy = vi.spyOn(chrome.downloads, 'erase');
      await chrome.storage.local.set({
        tasks: {
          expired_chrome: makeTask({
            id: 'expired_chrome',
            engine: 'chrome',
            chromeDownloadId: 101,
            state: 'completed',
            updatedAt: now - 31 * DAY_MS,
          }),
          overflow_chrome: makeTask({
            id: 'overflow_chrome',
            engine: 'chrome',
            chromeDownloadId: 102,
            state: 'completed',
            updatedAt: now - 3 * DAY_MS,
          }),
          kept_chrome: makeTask({
            id: 'kept_chrome',
            engine: 'chrome',
            chromeDownloadId: 103,
            state: 'completed',
            updatedAt: now - DAY_MS,
          }),
          expired_native: makeTask({
            id: 'expired_native',
            engine: 'native',
            state: 'completed',
            updatedAt: now - 31 * DAY_MS,
          }),
        },
      });
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient, { terminalTaskCap: 1 });
      await coordinator.init();

      expect(coordinator.getTask('expired_chrome')).toBeUndefined();
      expect(coordinator.getTask('overflow_chrome')).toBeUndefined();
      expect(coordinator.getTask('expired_native')).toBeUndefined();
      expect(coordinator.getTask('kept_chrome')?.state).toBe('completed');

      expect(eraseSpy).toHaveBeenCalledWith({ id: 101 });
      expect(eraseSpy).toHaveBeenCalledWith({ id: 102 });
      expect(eraseSpy).not.toHaveBeenCalledWith({ id: 103 });
      expect(eraseSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('12. Storage write retry and warning (round 2)', () => {
    it('retries once after 500 ms and recovers health when the retry succeeds', async () => {
      vi.useFakeTimers();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      const setSpy = vi.spyOn(mockEnv.localStorage, 'set').mockRejectedValueOnce(new Error('QUOTA_BYTES exceeded'));

      const promise = coordinator.setSettings({ theme: 'dark' });
      await vi.advanceTimersByTimeAsync(500);
      await promise;

      expect(setSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(coordinator.getStorageStatus()).toEqual({ healthy: true });
    });

    it('surfaces a persist warning after the retry also fails and includes it in UI snapshots', async () => {
      vi.useFakeTimers();
      const client = new MockNativeClient();
      const coordinator = new TaskCoordinator(client as unknown as NativeClient);
      await coordinator.init();
      const setSpy = vi.spyOn(mockEnv.localStorage, 'set').mockRejectedValue(new Error('QUOTA_BYTES exceeded'));

      const promise = coordinator.setSettings({ theme: 'light' });
      await vi.advanceTimersByTimeAsync(500);
      await promise;

      expect(setSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      const status = coordinator.getStorageStatus();
      expect(status.healthy).toBe(false);
      expect(status.warning).toContain('Storage write failed');
      expect(status.warning).toContain('QUOTA_BYTES exceeded');

      setSpy.mockRestore();
      const port = createMockPort('viddock-ui');
      coordinator.registerUiPort(port as unknown as chrome.runtime.Port);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      const snapshot = (port.messagesSent as unknown as Array<{ type: string; storage?: StorageStatus }>).find(
        (message) => message.type === 'snapshot',
      );
      expect(snapshot?.storage?.healthy).toBe(false);
    });

    it('includes the storage status in getState responses', async () => {
      const status: StorageStatus = { healthy: false, warning: 'Storage write failed: quota' };
      vi.spyOn(taskCoordinator, 'getStorageStatus').mockReturnValue(status);
      vi.spyOn(taskCoordinator, 'getTasks').mockReturnValue([]);
      vi.spyOn(taskCoordinator, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
      vi.spyOn(taskCoordinator, 'refreshChromeProgress').mockResolvedValue();
      vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: false });
      mockEnv.mockChrome.tabs.get = vi.fn(async () => ({ id: 1, title: 'Tab', url: 'https://tab.test' })) as never;

      const response = await new Promise<TestResponse>((resolve) => {
        handleRuntimeMessage(
          { type: 'getState', tabId: 1 },
          {
            id: 'viddock-extension',
            url: 'chrome-extension://viddock-extension/popup/index.html',
          } as chrome.runtime.MessageSender,
          (result) => resolve(result as TestResponse),
        );
      });

      expect(response.ok).toBe(true);
      expect((response.data as PopupState).storage).toEqual(status);
    });
  });
});
