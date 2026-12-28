import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem, NativeStatus, OffscreenHlsStartCommand } from '@viddock/shared';
import { handleRuntimeMessage } from '../src/background/index.ts';
import { mediaStore } from '../src/background/media_store.ts';
import type { ActiveOffscreenJobInfo, OffscreenHlsBridge } from '../src/background/offscreen_manager.ts';
import { HostNotInstalledError, TaskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

class MockOffscreenBridge implements OffscreenHlsBridge {
  public available = true;
  public started: OffscreenHlsStartCommand[] = [];
  public cancelled: { taskId: string; runId?: string }[] = [];
  public cleaned: { taskId: string; runId?: string }[] = [];
  public inactive: string[] = [];
  public activeJobs: ActiveOffscreenJobInfo[] = [];

  isAvailable(): boolean {
    return this.available;
  }

  async startJob(command: OffscreenHlsStartCommand): Promise<void> {
    this.started.push(command);
    this.activeJobs.push({ taskId: command.taskId, runId: command.runId, hasBlob: false });
  }

  async cancelJob(taskId: string, runId?: string): Promise<void> {
    this.cancelled.push({ taskId, runId });
    this.activeJobs = this.activeJobs.filter((j) => j.taskId !== taskId);
  }

  async cleanupJob(taskId: string, runId?: string): Promise<void> {
    this.cleaned.push({ taskId, runId });
    this.activeJobs = this.activeJobs.filter((j) => j.taskId !== taskId);
  }

  async markTaskInactive(taskId: string): Promise<void> {
    this.inactive.push(taskId);
    this.activeJobs = this.activeJobs.filter((j) => j.taskId !== taskId);
  }

  async listActiveTasks(): Promise<ActiveOffscreenJobInfo[]> {
    return [...this.activeJobs];
  }
}

class MockNativeClient {
  public status: NativeStatus = { connected: false, error: 'Specified native messaging host not found.' };
  public sentRequests: unknown[] = [];
  private statusListeners = new Set<(status: NativeStatus) => void>();

  getStatus(): NativeStatus {
    return { ...this.status };
  }

  onTaskUpdate() {
    return () => {};
  }

  onStatusChange(listener: (status: NativeStatus) => void) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async sendRequest(req: unknown) {
    this.sentRequests.push(req);
    return { ok: true };
  }
}

function makeHlsItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'hls-vod-1',
    tabId: 1,
    kind: 'hls',
    url: 'https://cdn.example.com/vod/master.m3u8?token=secret123',
    title: 'Lecture 01',
    pageUrl: 'https://portal.example.edu/course?auth=abc',
    qualities: [{ id: 'q0', label: '720p', height: 720, ref: 'https://cdn.example.com/vod/720.m3u8?sig=xyz' }],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now(),
    ...overrides,
  };
}

describe('TaskCoordinator browser-only offscreen HLS integration', () => {
  beforeEach(async () => {
    setupChromeMock();
    await mediaStore.clearTabMedia(1);
    vi.spyOn(chrome.downloads, 'download');
  });

  it('routes eligible VOD HLS to offscreen when companion is disconnected with zero native calls', async () => {
    const nativeClient = new MockNativeClient();
    const offscreen = new MockOffscreenBridge();
    const coordinator = new TaskCoordinator(
      nativeClient as unknown as import('../src/background/native_client.ts').NativeClient,
      { offscreen },
    );
    await coordinator.init();

    const item = makeHlsItem();
    await mediaStore.addMediaItem(item);

    const { taskId } = await coordinator.startDownload({ itemId: item.id, qualityId: 'q0' });
    const task = coordinator.getTask(taskId)!;

    expect(task.engine).toBe('chrome');
    expect(task.kind).toBe('hls');
    expect(task.state).toBe('preparing');
    expect(nativeClient.sentRequests).toHaveLength(0);
    expect(offscreen.started).toHaveLength(1);
    expect(offscreen.started[0]?.variantUrl).toBe('https://cdn.example.com/vod/720.m3u8?sig=xyz');

    // Progress update transitions to downloading
    coordinator.handleOffscreenHlsProgress({
      target: 'background',
      type: 'offscreen.hls.progress',
      taskId,
      runId: task.runId!,
      state: 'downloading',
      progress: {
        bytesDownloaded: 50000,
        bytesPerSec: 25000,
        segmentsDone: 2,
        segmentsTotal: 4,
        percent: 50,
        stage: 'downloading',
        elapsedMs: 2000,
      },
    });
    expect(coordinator.getTask(taskId)?.state).toBe('downloading');
    expect(coordinator.getTask(taskId)?.progress.segmentsDone).toBe(2);

    // Ready event hands off blob URL to chrome.downloads.download
    await coordinator.handleOffscreenHlsReady({
      target: 'background',
      type: 'offscreen.hls.ready',
      taskId,
      runId: task.runId!,
      blobUrl: 'blob:chrome-extension://test/1234',
      ext: 'mp4',
      outputBytes: 120000,
      segmentsTotal: 4,
    });

    expect(chrome.downloads.download).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'blob:chrome-extension://test/1234',
        filename: 'Lecture 01.mp4',
        saveAs: false,
      }),
    );

    const downloadId = coordinator.getTask(taskId)?.chromeDownloadId;
    expect(downloadId).toBeDefined();

    // Completion delta triggers offscreen cleanup (blob revoke + OPFS delete) and terminal redaction
    coordinator.handleChromeDownloadDelta({
      id: downloadId!,
      state: { current: 'complete', previous: 'in_progress' },
    });
    await coordinator.flushPersistence();

    expect(coordinator.getTask(taskId)?.state).toBe('completed');
    expect(offscreen.cleaned).toContainEqual({ taskId, runId: task.runId });

    const stored = await chrome.storage.local.get('tasks');
    const persisted = (stored.tasks as Record<string, Record<string, unknown>>)[taskId];
    const serialized = JSON.stringify(persisted);
    expect(serialized).not.toContain('secret123');
    expect(serialized).not.toContain('sig=xyz');
    expect(serialized).not.toContain('auth=abc');
  });

  it('keeps companion precedence when native companion is connected', async () => {
    const nativeClient = new MockNativeClient();
    nativeClient.status = { connected: true, version: '1.1.0' };
    const offscreen = new MockOffscreenBridge();
    const coordinator = new TaskCoordinator(
      nativeClient as unknown as import('../src/background/native_client.ts').NativeClient,
      { offscreen },
    );
    await coordinator.init();

    const item = makeHlsItem();
    await mediaStore.addMediaItem(item);

    const { taskId } = await coordinator.startDownload({ itemId: item.id, qualityId: 'q0' });
    expect(coordinator.getTask(taskId)?.engine).toBe('native');
    expect(offscreen.started).toHaveLength(0);
    expect(nativeClient.sentRequests.some((r) => (r as { type?: string }).type === 'download.start')).toBe(true);
  });

  it('throws specific HostNotInstalledError for split-audio and live HLS when disconnected', async () => {
    const nativeClient = new MockNativeClient();
    const offscreen = new MockOffscreenBridge();
    const coordinator = new TaskCoordinator(
      nativeClient as unknown as import('../src/background/native_client.ts').NativeClient,
      { offscreen },
    );
    await coordinator.init();

    const splitItem = makeHlsItem({
      id: 'hls-split',
      qualities: [{ id: 'q0', label: '1080p', ref: 'https://cdn.example.com/v.m3u8', audioGroup: 'aud' }],
      audioTracks: [{ id: 'a0', label: 'English', ref: 'https://cdn.example.com/a.m3u8', groupId: 'aud' }],
    });
    await mediaStore.addMediaItem(splitItem);

    await expect(coordinator.startDownload({ itemId: 'hls-split', qualityId: 'q0' })).rejects.toThrow(
      /audio-video muxing/i,
    );

    const liveItem = makeHlsItem({
      id: 'hls-live',
      url: 'https://cdn.example.com/live/stream.m3u8',
      isLive: true,
    });
    await mediaStore.addMediaItem(liveItem);

    await expect(coordinator.startDownload({ itemId: 'hls-live', qualityId: 'q0' })).rejects.toBeInstanceOf(
      HostNotInstalledError,
    );
  });

  it('cancels an active browser HLS download and ignores late ready events without duplicating output', async () => {
    const nativeClient = new MockNativeClient();
    const offscreen = new MockOffscreenBridge();
    const coordinator = new TaskCoordinator(
      nativeClient as unknown as import('../src/background/native_client.ts').NativeClient,
      { offscreen },
    );
    await coordinator.init();

    const item = makeHlsItem();
    await mediaStore.addMediaItem(item);
    const { taskId } = await coordinator.startDownload({ itemId: item.id });
    const runId = coordinator.getTask(taskId)!.runId!;

    await coordinator.handleTaskAction(taskId, 'cancel');
    expect(coordinator.getTask(taskId)?.state).toBe('cancelled');
    expect(offscreen.cancelled).toContainEqual({ taskId, runId });

    // Simulate a late ready event arriving after cancellation
    await coordinator.handleOffscreenHlsReady({
      target: 'background',
      type: 'offscreen.hls.ready',
      taskId,
      runId,
      blobUrl: 'blob:chrome-extension://test/late',
      ext: 'ts',
      outputBytes: 1000,
      segmentsTotal: 1,
    });

    expect(chrome.downloads.download).not.toHaveBeenCalled();
    expect(coordinator.getTask(taskId)?.state).toBe('cancelled');
    expect(offscreen.cleaned).toContainEqual({ taskId, runId });
  });

  it('preserves active offscreen HLS task across service-worker restart reconciliation', async () => {
    const offscreen = new MockOffscreenBridge();
    offscreen.activeJobs = [{ taskId: 'task_long_vod', runId: 'run_abc', hasBlob: false }];

    await chrome.storage.local.set({
      tasks: {
        task_long_vod: {
          id: 'task_long_vod',
          runId: 'run_abc',
          engine: 'chrome',
          kind: 'hls',
          title: 'Long Lecture',
          sourceUrl: 'https://cdn.example.com/long.m3u8',
          pageUrl: 'https://portal.example.edu/long',
          state: 'downloading',
          progress: {
            bytesDownloaded: 10000,
            bytesPerSec: 5000,
            segmentsDone: 5,
            segmentsTotal: 50,
            percent: 10,
            elapsedMs: 65000,
          },
          createdAt: Date.now() - 65000,
          updatedAt: Date.now() - 1000,
        },
      },
    });

    const nativeClient = new MockNativeClient();
    const coordinator = new TaskCoordinator(
      nativeClient as unknown as import('../src/background/native_client.ts').NativeClient,
      { offscreen },
    );
    await coordinator.init();

    const recovered = coordinator.getTask('task_long_vod');
    expect(recovered?.state).toBe('downloading');
    expect(recovered?.interrupted).toBe(false);
  });

  it('rejects offscreen.hls.* runtime messages from untrusted content-script senders', () => {
    const sendResponse = vi.fn();
    const keepOpen = handleRuntimeMessage(
      {
        target: 'background',
        type: 'offscreen.hls.ready',
        taskId: 'task_1',
        runId: 'run_1',
        blobUrl: 'blob:evil',
        ext: 'ts',
        outputBytes: 10,
        segmentsTotal: 1,
      },
      { id: 'test-ext-id', url: 'https://evil.example.com/page' } as chrome.runtime.MessageSender,
      sendResponse,
    );

    expect(keepOpen).toBe(false);
    expect(sendResponse).toHaveBeenCalledWith({
      ok: false,
      error: 'Rejected offscreen event from an untrusted sender',
    });
  });
});
