import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, NativeDownloadRequest, NativeStatus, TaskInfo } from '@viddock/shared';
import { PROTOCOL_VERSION } from '@viddock/shared';
import { handleNotificationButtonClick } from '../src/background/index.ts';
import { lifecycle } from '../src/background/lifecycle.ts';
import { NativeClient, nativeClient } from '../src/background/native_client.ts';
import { TaskCoordinator, taskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

describe('TASK-P1-03: Session Resilience & Orphan Task Recovery', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockEnv = setupChromeMock();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const mockDownloadRequest: NativeDownloadRequest = {
    taskId: 'resilience_task_1',
    title: 'Distributed Systems Lecture',
    fileName: 'lecture_01',
    container: 'mp4',
    tracks: [{ type: 'direct', url: 'https://example.com/video.mp4' }],
    subtitles: [],
    subtitleMode: 'none',
    headers: {},
    options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 1000 },
  };

  const sampleActiveTask: DownloadTask = {
    id: 'resilience_task_1',
    title: 'Distributed Systems Lecture',
    state: 'downloading',
    engine: 'native',
    kind: 'direct',
    sourceUrl: 'https://example.com/video.mp4',
    pageUrl: 'https://example.com/course',
    request: mockDownloadRequest,
    progress: {
      bytesDownloaded: 5000000,
      bytesPerSec: 250000,
      segmentsDone: 10,
      segmentsTotal: 20,
      percent: 50,
      elapsedMs: 20000,
    },
    createdAt: Date.now() - 30000,
    updatedAt: Date.now() - 10000,
  };

  it('restores active native tasks as queued with interrupted: true on SW init', async () => {
    // Populate storage before coordinator.init()
    await chrome.storage.local.set({
      tasks: {
        [sampleActiveTask.id]: sampleActiveTask,
      },
    });

    const client = new NativeClient();
    const coordinator = new TaskCoordinator(client);
    await coordinator.init();

    const restored = coordinator.getTask('resilience_task_1');
    expect(restored).toBeDefined();
    expect(restored?.state).toBe('queued');
    expect(restored?.interrupted).toBe(true);
    expect(restored?.progress?.bytesPerSec).toBe(0);
    expect(restored?.progress?.etaMs).toBeUndefined();

    client.disconnect();
  });

  it('automatically resumes interrupted tasks when native companion connects', async () => {
    await chrome.storage.local.set({
      tasks: {
        [sampleActiveTask.id]: sampleActiveTask,
      },
    });

    const client = new NativeClient();
    const port = mockEnv.getNativePort()!;
    const coordinator = new TaskCoordinator(client);
    await coordinator.init();

    // Verify task is queued with interrupted: true
    expect(coordinator.getTask('resilience_task_1')?.interrupted).toBe(true);

    // Complete companion connection handshake
    port.simulateReceive({
      type: 'reply',
      id: port.messagesSent[0]?.id || '',
      ok: true,
      data: { protocol: PROTOCOL_VERSION, version: '1.0.0' },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    // Reconnection triggers resumeQueuedTasks() -> download.start is sent
    const startMsg = port.messagesSent.find(
      (m) =>
        m.type === 'download.start' && (m as { request?: { taskId: string } }).request?.taskId === 'resilience_task_1',
    );
    expect(startMsg).toBeDefined();

    // When companion updates task state to downloading, interrupted is cleared
    coordinator.handleNativeTaskUpdate({
      id: 'resilience_task_1',
      title: 'Distributed Systems Lecture',
      state: 'downloading',
      progress: {
        bytesDownloaded: 5200000,
        bytesPerSec: 200000,
        segmentsDone: 11,
        segmentsTotal: 20,
        percent: 52,
        elapsedMs: 21000,
      },
      createdAt: Date.now() - 30000,
      updatedAt: Date.now(),
    });

    const activeTask = coordinator.getTask('resilience_task_1');
    expect(activeTask?.state).toBe('downloading');
    expect(activeTask?.interrupted).toBe(false);

    client.disconnect();
  });

  it('marks active tasks with interrupted: true when native companion disconnects', async () => {
    await chrome.storage.local.set({
      tasks: {
        [sampleActiveTask.id]: sampleActiveTask,
      },
    });

    const client = new NativeClient();
    const port = mockEnv.getNativePort()!;
    const coordinator = new TaskCoordinator(client);
    await coordinator.init();

    // Complete handshake
    port.simulateReceive({
      type: 'reply',
      id: port.messagesSent[0]?.id || '',
      ok: true,
      data: { protocol: PROTOCOL_VERSION, version: '1.0.0' },
    });
    await vi.advanceTimersByTimeAsync(0);

    // Host updates task to downloading
    coordinator.handleNativeTaskUpdate({
      id: sampleActiveTask.id,
      title: sampleActiveTask.title,
      state: 'downloading',
      progress: {
        bytesDownloaded: 1000,
        bytesPerSec: 500,
        segmentsDone: 1,
        segmentsTotal: 10,
        percent: 10,
        elapsedMs: 2000,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    expect(coordinator.getTask(sampleActiveTask.id)?.state).toBe('downloading');
    expect(coordinator.getTask(sampleActiveTask.id)?.interrupted).toBe(false);

    // Simulate host disconnection
    port.simulateDisconnect('Native host crashed');
    await Promise.resolve();

    const interruptedTask = coordinator.getTask(sampleActiveTask.id);
    expect(interruptedTask?.state).toBe('queued');
    expect(interruptedTask?.interrupted).toBe(true);

    client.disconnect();
  });

  it('watchdog alarm reconnects even without pending tasks so an incompatible-host latch recovers', async () => {
    nativeClient.disconnect();
    const statusSpy = vi
      .spyOn(nativeClient, 'getStatus')
      .mockReturnValue({ connected: false, error: 'protocol incompatible' });
    const reconnectSpy = vi.spyOn(nativeClient, 'reconnectNow').mockImplementation(() => {});

    await lifecycle.onAlarm({
      name: 'viddock-watchdog',
      scheduledTime: Date.now(),
      periodInMinutes: 1,
    });

    expect(reconnectSpy).toHaveBeenCalledTimes(1);

    reconnectSpy.mockRestore();
    statusSpy.mockRestore();
    nativeClient.disconnect();
  });

  it('watchdog alarm triggers nativeClient.connect() when interrupted tasks exist', async () => {
    // Populate storage with an interrupted task
    await chrome.storage.local.set({
      tasks: {
        [sampleActiveTask.id]: {
          ...sampleActiveTask,
          state: 'queued',
          interrupted: true,
        },
      },
    });

    // Disconnect default nativeClient
    nativeClient.disconnect();
    expect(nativeClient.getStatus().connected).toBe(false);

    const connectSpy = vi.spyOn(nativeClient, 'connect');

    // Trigger watchdog alarm
    await lifecycle.onAlarm({
      name: 'viddock-watchdog',
      scheduledTime: Date.now(),
      periodInMinutes: 0.5,
    });

    expect(connectSpy).toHaveBeenCalled();
    connectSpy.mockRestore();
    nativeClient.disconnect();
  });
});

describe('Cold MV3 wake-up pre-hydration event buffering & replay', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockEnv = setupChromeMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  class DeferredMockNativeClient {
    private taskListeners = new Set<(task: TaskInfo) => void>();
    private statusListeners = new Set<(status: NativeStatus) => void>();
    connected = false;
    requests: { type: string; request?: NativeDownloadRequest }[] = [];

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

    async sendRequest(request: { type: string; request?: NativeDownloadRequest }): Promise<Record<string, never>> {
      this.requests.push(request);
      return {};
    }

    simulateTaskUpdate(info: TaskInfo): void {
      for (const listener of this.taskListeners) listener(info);
    }

    simulateStatusChange(status: NativeStatus): void {
      this.connected = status.connected;
      for (const listener of this.statusListeners) listener(status);
    }
  }

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function makePersistedNativeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
    const id = overrides.id ?? 'native_wakeup_1';
    const runId = overrides.runId ?? 'run_wakeup_1';
    return {
      id,
      runId,
      title: 'HLS Lecture Recording',
      state: 'downloading',
      engine: 'native',
      kind: 'hls',
      sourceUrl: 'https://example.com/master.m3u8',
      pageUrl: 'https://example.com/watch',
      request: {
        taskId: id,
        runId,
        title: 'HLS Lecture Recording',
        fileName: 'hls_lecture',
        container: 'mp4',
        tracks: [{ type: 'hls', url: 'https://example.com/master.m3u8' }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 1000 },
      },
      progress: {
        bytesDownloaded: 4_000_000,
        bytesPerSec: 200_000,
        segmentsDone: 8,
        segmentsTotal: 10,
        percent: 80,
        elapsedMs: 15_000,
      },
      createdAt: Date.now() - 20_000,
      updatedAt: Date.now() - 5_000,
      ...overrides,
    };
  }

  function makePersistedChromeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
    return {
      id: overrides.id ?? 'chrome_wakeup_1',
      title: 'Direct MP4 Video',
      state: 'downloading',
      engine: 'chrome',
      kind: 'direct',
      sourceUrl: 'https://example.com/direct.mp4',
      pageUrl: 'https://example.com/watch',
      chromeDownloadId: 77,
      progress: {
        bytesDownloaded: 2_000_000,
        totalBytes: 5_000_000,
        bytesPerSec: 250_000,
        segmentsDone: 0,
        segmentsTotal: 0,
        percent: 40,
        elapsedMs: 8_000,
      },
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 2_000,
      ...overrides,
    };
  }

  it('buffers and replays pre-hydration Chrome complete delta and native completed update with matching runId', async () => {
    const chromeTask = makePersistedChromeTask({ id: 'chrome_wakeup_1', chromeDownloadId: 77 });
    const nativeTask = makePersistedNativeTask({ id: 'native_wakeup_1', runId: 'run_match_1' });

    const deferredGet = createDeferred<Record<string, unknown>>();
    vi.spyOn(mockEnv.localStorage, 'get').mockReturnValueOnce(deferredGet.promise);

    (
      mockEnv.mockChrome.downloads as unknown as {
        search: (q: { id?: number }) => Promise<chrome.downloads.DownloadItem[]>;
      }
    ).search = vi.fn(async ({ id }: { id?: number }) => {
      if (id === 77) {
        return [
          {
            id: 77,
            state: 'complete',
            filename: '/Downloads/Direct_MP4_Video.mp4',
            bytesReceived: 5_000_000,
            totalBytes: 5_000_000,
            fileSize: 5_000_000,
            paused: false,
          } as chrome.downloads.DownloadItem,
        ];
      }
      return [];
    });

    const notifySpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
    const client = new DeferredMockNativeClient();
    const coordinator = new TaskCoordinator(client as unknown as NativeClient);

    // Start hydration (blocked on deferred chrome.storage.local.get)
    const initPromise = coordinator.init();

    // Pre-hydration events arrive while storage is still reading
    coordinator.handleChromeDownloadDelta({
      id: 77,
      state: { current: 'complete', previous: 'in_progress' },
    });
    client.simulateStatusChange({ connected: true });
    client.simulateTaskUpdate({
      id: 'native_wakeup_1',
      runId: 'run_match_1',
      title: 'HLS Lecture Recording',
      state: 'completed',
      outputPath: '/Downloads/hls_lecture.mp4',
      outputBytes: 12_345_678,
      progress: {
        bytesDownloaded: 12_345_678,
        bytesPerSec: 0,
        segmentsDone: 10,
        segmentsTotal: 10,
        percent: 100,
        elapsedMs: 18_000,
      },
      createdAt: nativeTask.createdAt,
      updatedAt: Date.now(),
    });

    // Release storage read
    deferredGet.resolve({
      tasks: {
        [chromeTask.id]: chromeTask,
        [nativeTask.id]: nativeTask,
      },
    });

    await initPromise;
    await coordinator.flushPersistence();

    // Chrome task completed with backfilled metadata and exactly 1 notification
    const resolvedChrome = coordinator.getTask('chrome_wakeup_1');
    expect(resolvedChrome?.state).toBe('completed');
    expect(resolvedChrome?.outputPath).toBe('/Downloads/Direct_MP4_Video.mp4');
    expect(resolvedChrome?.outputBytes).toBe(5_000_000);
    expect(resolvedChrome?.interrupted).toBe(false);

    // Native task completed with outputPath, interrupted cleared, and no duplicate download.start
    const resolvedNative = coordinator.getTask('native_wakeup_1');
    expect(resolvedNative?.state).toBe('completed');
    expect(resolvedNative?.outputPath).toBe('/Downloads/hls_lecture.mp4');
    expect(resolvedNative?.outputBytes).toBe(12_345_678);
    expect(resolvedNative?.interrupted).toBe(false);

    const chromeNotifications = notifySpy.mock.calls.filter(([id]) => id === 'viddock_chrome_wakeup_1');
    const nativeNotifications = notifySpy.mock.calls.filter(([id]) => id === 'viddock_native_wakeup_1');
    expect(chromeNotifications).toHaveLength(1);
    expect(nativeNotifications).toHaveLength(1);

    // Because nativeStatus(connected: true) awaited init(), resumeQueuedTasks saw the task already completed.
    expect(client.requests.filter((r) => r.type === 'download.start')).toHaveLength(0);
  });

  it('marks pre-hydration USER_CANCELED Chrome delta as cancelled with zero failure notifications', async () => {
    const chromeTask = makePersistedChromeTask({ id: 'chrome_cancel_1', chromeDownloadId: 88 });
    const deferredGet = createDeferred<Record<string, unknown>>();
    vi.spyOn(mockEnv.localStorage, 'get').mockReturnValueOnce(deferredGet.promise);

    const notifySpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
    const client = new DeferredMockNativeClient();
    const coordinator = new TaskCoordinator(client as unknown as NativeClient);

    const initPromise = coordinator.init();
    coordinator.handleChromeDownloadDelta({
      id: 88,
      state: { current: 'interrupted', previous: 'in_progress' },
      error: { current: 'USER_CANCELED' },
    });

    deferredGet.resolve({ tasks: { [chromeTask.id]: chromeTask } });
    await initPromise;
    await coordinator.flushPersistence();

    const resolved = coordinator.getTask('chrome_cancel_1');
    expect(resolved?.state).toBe('cancelled');
    expect(resolved?.interrupted).toBe(false);
    expect(resolved?.error).toBeUndefined();
    expect(notifySpy).not.toHaveBeenCalled();
  });

  it('ignores pre-hydration native updates with mismatched runId or for a user-cancelled task', async () => {
    const activeNative = makePersistedNativeTask({ id: 'native_mismatch_1', runId: 'run_current' });
    const cancelledNative = makePersistedNativeTask({
      id: 'native_cancelled_1',
      runId: 'run_cancelled',
      state: 'cancelled',
    });

    const deferredGet = createDeferred<Record<string, unknown>>();
    vi.spyOn(mockEnv.localStorage, 'get').mockReturnValueOnce(deferredGet.promise);

    const notifySpy = vi.spyOn(mockEnv.mockChrome.notifications, 'create');
    const client = new DeferredMockNativeClient();
    const coordinator = new TaskCoordinator(client as unknown as NativeClient);

    const initPromise = coordinator.init();

    // Mismatched runId for active task
    client.simulateTaskUpdate({
      id: 'native_mismatch_1',
      runId: 'run_stale',
      title: activeNative.title,
      state: 'completed',
      outputPath: '/Downloads/stale.mp4',
      progress: activeNative.progress,
      createdAt: activeNative.createdAt,
      updatedAt: Date.now(),
    });

    // Matching runId for an already cancelled task
    client.simulateTaskUpdate({
      id: 'native_cancelled_1',
      runId: 'run_cancelled',
      title: cancelledNative.title,
      state: 'completed',
      outputPath: '/Downloads/resurrected.mp4',
      progress: cancelledNative.progress,
      createdAt: cancelledNative.createdAt,
      updatedAt: Date.now(),
    });

    deferredGet.resolve({
      tasks: {
        [activeNative.id]: activeNative,
        [cancelledNative.id]: cancelledNative,
      },
    });

    await initPromise;
    await coordinator.flushPersistence();

    const mismatchTask = coordinator.getTask('native_mismatch_1');
    expect(mismatchTask?.state).toBe('queued');
    expect(mismatchTask?.interrupted).toBe(true);
    expect(mismatchTask?.outputPath).toBeUndefined();

    const cancelledTask = coordinator.getTask('native_cancelled_1');
    expect(cancelledTask?.state).toBe('cancelled');
    expect(cancelledTask?.outputPath).toBeUndefined();

    expect(notifySpy).not.toHaveBeenCalled();
  });

  it('bounds the pre-hydration queue so excess progress events cannot drop the latest terminal update', async () => {
    const nativeTask = makePersistedNativeTask({ id: 'native_bounded_1', runId: 'run_bounded' });
    const deferredGet = createDeferred<Record<string, unknown>>();
    vi.spyOn(mockEnv.localStorage, 'get').mockReturnValueOnce(deferredGet.promise);

    const client = new DeferredMockNativeClient();
    const coordinator = new TaskCoordinator(client as unknown as NativeClient);
    const initPromise = coordinator.init();

    // Flood more than 256 progress updates before hydration finishes
    for (let i = 0; i < 300; i += 1) {
      client.simulateTaskUpdate({
        id: 'native_bounded_1',
        runId: 'run_bounded',
        title: nativeTask.title,
        state: 'downloading',
        progress: { ...nativeTask.progress, bytesDownloaded: 1000 + i },
        createdAt: nativeTask.createdAt,
        updatedAt: Date.now(),
      });
    }
    client.simulateTaskUpdate({
      id: 'native_bounded_1',
      runId: 'run_bounded',
      title: nativeTask.title,
      state: 'completed',
      outputPath: '/Downloads/bounded.mp4',
      progress: { ...nativeTask.progress, percent: 100 },
      createdAt: nativeTask.createdAt,
      updatedAt: Date.now(),
    });

    deferredGet.resolve({ tasks: { [nativeTask.id]: nativeTask } });
    await initPromise;

    const resolved = coordinator.getTask('native_bounded_1');
    expect(resolved?.state).toBe('completed');
    expect(resolved?.outputPath).toBe('/Downloads/bounded.mp4');
    expect(resolved?.interrupted).toBe(false);
  });

  it('awaits taskCoordinator.init() in handleNotificationButtonClick before resolving task actions', async () => {
    const deferredInit = createDeferred<void>();
    const callOrder: string[] = [];

    const initSpy = vi.spyOn(taskCoordinator, 'init').mockImplementation(() => {
      callOrder.push('init');
      return deferredInit.promise;
    });
    const lookupSpy = vi.spyOn(taskCoordinator, 'getNotificationButtonAction').mockImplementation(() => {
      callOrder.push('lookup');
      return { taskId: 'cold_notify_task', action: 'open' };
    });
    const actionSpy = vi.spyOn(taskCoordinator, 'handleTaskAction').mockImplementation(async () => {
      callOrder.push('action');
    });

    const clickPromise = handleNotificationButtonClick('viddock_cold_notify_task', 0);
    await Promise.resolve();

    // Lookup must not run before init() resolves
    expect(callOrder).toEqual(['init']);

    deferredInit.resolve();
    await clickPromise;

    expect(callOrder).toEqual(['init', 'lookup', 'action']);
    expect(lookupSpy).toHaveBeenCalledWith('viddock_cold_notify_task', 0);
    expect(actionSpy).toHaveBeenCalledWith('cold_notify_task', 'open');
    expect(initSpy).toHaveBeenCalledTimes(1);
  });
});
