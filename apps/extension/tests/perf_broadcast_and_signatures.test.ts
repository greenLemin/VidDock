import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, MediaItem, NativeStatus, PopupState, TaskInfo } from '@viddock/shared';
import { DEFAULT_SETTINGS, emptyProgress } from '@viddock/shared';
import { mediaStore } from '../src/background/media_store.ts';
import { type NativeClient } from '../src/background/native_client.ts';
import { TaskCoordinator } from '../src/background/task_coordinator.ts';
import { computeDockSignature, computeMediaListSignature } from '../src/popup/index.ts';
import { createMockPort, setupChromeMock } from './mocks/chrome.ts';

class MockNativeClient {
  private taskListeners = new Set<(task: TaskInfo) => void>();
  private statusListeners = new Set<(status: NativeStatus) => void>();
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

  async sendRequest<T = unknown>(): Promise<T> {
    return {} as T;
  }

  simulateTaskUpdate(task: TaskInfo): void {
    for (const listener of this.taskListeners) listener(task);
  }
}

function makeTask(overrides: Partial<DownloadTask> & { id: string }): DownloadTask {
  return {
    title: 'Sample Video',
    state: 'downloading',
    progress: {
      ...emptyProgress(),
      bytesDownloaded: 1024 * 512,
      totalBytes: 1024 * 1024 * 10,
      bytesPerSec: 1024 * 256,
      percent: 5,
    },
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://cdn.example.com/master.m3u8',
    pageUrl: 'https://watch.example.com/video/1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

function makeMediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'media-1',
    tabId: 1,
    kind: 'hls',
    url: 'https://cdn.example.com/video/master.m3u8',
    title: 'Lecture Recording',
    pageUrl: 'https://watch.example.com/lecture/1',
    durationSec: 1800,
    qualities: [
      {
        id: 'q-1080',
        label: '1080p',
        height: 1080,
        width: 1920,
        bandwidth: 5_000_000,
        codecs: 'avc1.640028',
        ref: 'https://cdn.example.com/video/1080.m3u8',
      },
      {
        id: 'q-720',
        label: '720p',
        height: 720,
        width: 1280,
        bandwidth: 2_500_000,
        ref: 'https://cdn.example.com/video/720.m3u8',
      },
    ],
    audioTracks: [
      {
        id: 'aud-en',
        label: 'English',
        language: 'en',
        ref: 'https://cdn.example.com/audio/en.m3u8',
      },
    ],
    subtitles: [
      {
        id: 'sub-en',
        label: 'English',
        language: 'en',
        url: 'https://cdn.example.com/subs/en.vtt',
        format: 'vtt',
      },
    ],
    mimeType: 'application/vnd.apple.mpegurl',
    sizeBytes: 123_456_789,
    thumbnail: 'https://watch.example.com/thumb.jpg',
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    isLive: false,
    detectedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makePopupState(overrides: Partial<PopupState> = {}): PopupState {
  return {
    tabId: 1,
    tabTitle: 'Lecture Recording',
    tabUrl: 'https://watch.example.com/lecture/1',
    items: [makeMediaItem()],
    tasks: [],
    settings: { ...DEFAULT_SETTINGS },
    native: { connected: true, ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' },
    scanning: false,
    ...overrides,
  };
}

describe('Early-exit port broadcasts in TaskCoordinator', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    setupChromeMock();
    await mediaStore.clearTabMedia(1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips sanitizeTaskForUi and structuredClone when no UI ports are connected', async () => {
    const client = new MockNativeClient();
    const coordinator = new TaskCoordinator(client as unknown as NativeClient);
    await coordinator.init();

    const task = makeTask({
      id: 'task_idle_port_1',
      runId: 'run-1',
      state: 'downloading',
      request: {
        taskId: 'task_idle_port_1',
        runId: 'run-1',
        title: 'Sample Video',
        fileName: 'Sample_Video',
        container: 'mp4',
        tracks: [{ type: 'hls', url: 'https://cdn.example.com/master.m3u8' }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {
          cookie: 'session=top-secret',
          cookies: { 'https://cdn.example.com': 'token=top-secret' },
        },
        options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 250 },
      },
    });
    (coordinator as unknown as { tasks: Map<string, DownloadTask> }).tasks.set(task.id, task);

    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');

    // Progress ticks arriving with 0 connected UI ports must not deep-clone.
    client.simulateTaskUpdate({
      id: task.id,
      runId: 'run-1',
      title: task.title,
      state: 'downloading',
      progress: { ...task.progress, bytesDownloaded: 2_000_000, percent: 20, bytesPerSec: 500_000 },
      createdAt: task.createdAt,
      updatedAt: task.updatedAt + 500,
    });
    client.simulateTaskUpdate({
      id: task.id,
      runId: 'run-1',
      title: task.title,
      state: 'downloading',
      progress: { ...task.progress, bytesDownloaded: 4_000_000, percent: 40, bytesPerSec: 600_000 },
      createdAt: task.createdAt,
      updatedAt: task.updatedAt + 1000,
    });

    expect(cloneSpy).not.toHaveBeenCalled();
    expect(coordinator.getTask(task.id)?.progress.percent).toBe(40);
  });

  it('delivers sanitized tasks with cookie and cookies headers removed when a UI port is connected', async () => {
    const client = new MockNativeClient();
    const coordinator = new TaskCoordinator(client as unknown as NativeClient);
    await coordinator.init();

    const task = makeTask({
      id: 'task_active_port_1',
      runId: 'run-1',
      state: 'downloading',
      request: {
        taskId: 'task_active_port_1',
        runId: 'run-1',
        title: 'Protected Video',
        fileName: 'Protected_Video',
        container: 'mp4',
        tracks: [{ type: 'hls', url: 'https://cdn.example.com/master.m3u8' }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {
          cookie: 'legacy=secret',
          cookies: { 'https://cdn.example.com': 'auth=secret-cookie' },
          referer: 'https://watch.example.com/',
        },
        options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 250 },
      },
    });
    (coordinator as unknown as { tasks: Map<string, DownloadTask> }).tasks.set(task.id, task);

    const port = createMockPort('viddock-ui');
    coordinator.registerUiPort(port as unknown as chrome.runtime.Port);
    const postMessageSpy = vi.spyOn(port, 'postMessage');

    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');

    client.simulateTaskUpdate({
      id: task.id,
      runId: 'run-1',
      title: task.title,
      state: 'downloading',
      progress: { ...task.progress, bytesDownloaded: 3_000_000, percent: 30, bytesPerSec: 750_000 },
      createdAt: task.createdAt,
      updatedAt: task.updatedAt + 500,
    });

    expect(cloneSpy).toHaveBeenCalledTimes(1);
    expect(postMessageSpy).toHaveBeenCalledTimes(1);

    const payload = postMessageSpy.mock.calls[0]?.[0] as { type: string; task: DownloadTask };
    expect(payload.type).toBe('task.update');
    expect(payload.task.progress.percent).toBe(30);
    expect(payload.task.request?.headers.cookie).toBeUndefined();
    expect(payload.task.request?.headers.cookies).toBeUndefined();
    expect(payload.task.request?.headers.referer).toBe('https://watch.example.com/');
    expect(JSON.stringify(payload)).not.toContain('secret');

    // In-memory task retains credentials for retries during this SW lifetime.
    expect(coordinator.getTask(task.id)?.request?.headers.cookies?.['https://cdn.example.com']).toBe(
      'auth=secret-cookie',
    );
  });
});

describe('Narrow popup signatures', () => {
  describe('computeDockSignature', () => {
    it('stays identical when non-failed terminal tasks accumulate up to 100 tasks or change', () => {
      const active = makeTask({ id: 'active-1', state: 'downloading' });
      const baseSig = computeDockSignature([active]);

      const withHistory: DownloadTask[] = [active];
      for (let i = 0; i < 100; i += 1) {
        withHistory.push(
          makeTask({
            id: `terminal-${i}`,
            title: `Finished Video ${i}`,
            state: i % 3 === 0 ? 'completed' : i % 3 === 1 ? 'cancelled' : 'paused',
            outputPath: `/Users/demo/Downloads/video-${i}.mp4`,
            outputBytes: 100_000_000 + i,
            progress: {
              ...emptyProgress(),
              bytesDownloaded: 100_000_000 + i,
              totalBytes: 100_000_000 + i,
              percent: 100,
            },
          }),
        );
      }

      expect(computeDockSignature(withHistory)).toBe(baseSig);

      // Mutating a completed task's metadata/title/progress does not change the signature.
      withHistory[1] = { ...withHistory[1]!, title: 'Renamed Finished Video', updatedAt: Date.now() };
      expect(computeDockSignature(withHistory)).toBe(baseSig);
    });

    it('invalidates whenever any rendered active, queued, or failed field changes', () => {
      const active = makeTask({ id: 'active-1', state: 'downloading', title: 'Movie', isLive: false });
      const queued = makeTask({ id: 'queued-1', state: 'queued' });
      const failed = makeTask({
        id: 'failed-1',
        state: 'failed',
        progress: { ...emptyProgress(), percent: 42 },
      });

      const base = computeDockSignature([active, queued, failed]);

      // Active task field changes
      expect(computeDockSignature([{ ...active, id: 'active-2' }, queued, failed])).not.toBe(base);
      expect(computeDockSignature([{ ...active, state: 'processing' }, queued, failed])).not.toBe(base);
      expect(computeDockSignature([{ ...active, title: 'Movie (2)' }, queued, failed])).not.toBe(base);
      expect(computeDockSignature([{ ...active, isLive: true }, queued, failed])).not.toBe(base);
      expect(
        computeDockSignature([
          { ...active, progress: { ...active.progress, bytesPerSec: active.progress.bytesPerSec + 1024 } },
          queued,
          failed,
        ]),
      ).not.toBe(base);
      expect(
        computeDockSignature([
          { ...active, progress: { ...active.progress, percent: active.progress.percent + 1 } },
          queued,
          failed,
        ]),
      ).not.toBe(base);
      expect(
        computeDockSignature([
          { ...active, progress: { ...active.progress, bytesDownloaded: active.progress.bytesDownloaded + 4096 } },
          queued,
          failed,
        ]),
      ).not.toBe(base);
      expect(
        computeDockSignature([
          { ...active, progress: { ...active.progress, totalBytes: (active.progress.totalBytes ?? 0) + 4096 } },
          queued,
          failed,
        ]),
      ).not.toBe(base);

      // Queued task count change
      expect(computeDockSignature([active, failed])).not.toBe(base);
      expect(computeDockSignature([active, queued, makeTask({ id: 'queued-2', state: 'queued' }), failed])).not.toBe(
        base,
      );

      // Failed task count and failed progress.percent changes
      expect(computeDockSignature([active, queued])).not.toBe(base);
      expect(
        computeDockSignature([active, queued, { ...failed, progress: { ...failed.progress, percent: 67 } }]),
      ).not.toBe(base);
    });
  });

  describe('computeMediaListSignature', () => {
    it('excludes unused request headers, raw metadata, and non-rendered item fields', () => {
      const stateA = makePopupState();
      const baseSig = computeMediaListSignature(stateA);

      const itemWithExtra = {
        ...makeMediaItem({
          detectedAt: 1_799_999_999_999,
          tabId: 99,
          mimeType: 'video/mp2t',
          sizeBytes: 999_999_999,
          hasAudio: false,
          qualities: [
            {
              id: 'q-1080',
              label: '1080p',
              height: 1080,
              width: 9999,
              bandwidth: 9_999_999,
              codecs: 'hev1.1.6.L120.90',
              frameRate: 60,
              ref: 'https://cdn.example.com/video/1080-token-rotated.m3u8',
              sizeBytes: 500_000_000,
            },
            {
              id: 'q-720',
              label: '720p',
              height: 720,
              ref: 'https://cdn.example.com/video/720-token-rotated.m3u8',
            },
          ],
          audioTracks: [
            {
              id: 'aud-fr',
              label: 'French',
              language: 'fr',
              ref: 'https://cdn.example.com/audio/fr.m3u8',
            },
          ],
          subtitles: [
            {
              id: 'sub-en',
              label: 'English',
              language: 'en',
              url: 'https://cdn.example.com/subs/en-v2.vtt',
              format: 'srt',
            },
          ],
        }),
        headers: { cookie: 'secret=123', authorization: 'Bearer abc' },
        rawMetadata: { giantBlob: 'x'.repeat(5000) },
      } as MediaItem;

      const stateB = makePopupState({
        items: [itemWithExtra],
        tasks: [makeTask({ id: 'vod-1', state: 'downloading', isLive: false })],
      });

      const sigB = computeMediaListSignature(stateB);
      expect(sigB).toBe(baseSig);
      expect(sigB).not.toContain('secret=123');
      expect(sigB).not.toContain('giantBlob');
      expect(sigB).not.toContain('1080-token-rotated');
    });

    it('invalidates whenever any rendered media card field, setting, or active live task ID changes', () => {
      const baseState = makePopupState();
      const baseSig = computeMediaListSignature(baseState);

      // Rendered item fields
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ title: 'New Title' })] }))).not.toBe(
        baseSig,
      );
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ kind: 'dash' })] }))).not.toBe(baseSig);
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ source: 'mediasite' })] }))).not.toBe(
        baseSig,
      );
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ groupId: 'pres-1' })] }))).not.toBe(
        baseSig,
      );
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ isLive: true })] }))).not.toBe(baseSig);
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ durationSec: 900 })] }))).not.toBe(
        baseSig,
      );
      expect(
        computeMediaListSignature(makePopupState({ items: [makeMediaItem({ unsupportedReason: 'DRM protected' })] })),
      ).not.toBe(baseSig);
      expect(
        computeMediaListSignature(
          makePopupState({ items: [makeMediaItem({ thumbnail: 'https://watch.example.com/thumb2.jpg' })] }),
        ),
      ).not.toBe(baseSig);
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ audioTracks: [] })] }))).not.toBe(
        baseSig,
      );
      expect(
        computeMediaListSignature(
          makePopupState({
            items: [makeMediaItem({ qualities: [{ id: 'q-480', label: '480p', height: 480, ref: 'u' }] })],
          }),
        ),
      ).not.toBe(baseSig);
      expect(
        computeMediaListSignature(
          makePopupState({
            items: [
              makeMediaItem({
                subtitles: [
                  {
                    id: 'sub-es',
                    label: 'Spanish',
                    language: 'es',
                    url: 'https://cdn.example.com/es.vtt',
                    format: 'vtt',
                  },
                ],
              }),
            ],
          }),
        ),
      ).not.toBe(baseSig);
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ trackLabel: 'Slides' })] }))).not.toBe(
        baseSig,
      );
      expect(computeMediaListSignature(makePopupState({ items: [makeMediaItem({ layout: 'pip' })] }))).not.toBe(
        baseSig,
      );

      // Rendered settings & companion connectivity
      expect(
        computeMediaListSignature(makePopupState({ settings: { ...DEFAULT_SETTINGS, preferredQuality: 720 } })),
      ).not.toBe(baseSig);
      expect(
        computeMediaListSignature(makePopupState({ settings: { ...DEFAULT_SETTINGS, subtitleMode: 'none' } })),
      ).not.toBe(baseSig);
      expect(
        computeMediaListSignature(makePopupState({ settings: { ...DEFAULT_SETTINGS, dualStreamLayout: 'pip' } })),
      ).not.toBe(baseSig);
      expect(
        computeMediaListSignature(
          makePopupState({ settings: { ...DEFAULT_SETTINGS, directViaChrome: !DEFAULT_SETTINGS.directViaChrome } }),
        ),
      ).not.toBe(baseSig);
      expect(computeMediaListSignature(makePopupState({ native: { connected: false } }))).not.toBe(baseSig);
      expect(computeMediaListSignature(makePopupState({ native: undefined }))).not.toBe(baseSig);

      // Active live task IDs
      expect(
        computeMediaListSignature(
          makePopupState({
            tasks: [makeTask({ id: 'live-task-1', state: 'downloading', isLive: true })],
          }),
        ),
      ).not.toBe(baseSig);
    });
  });
});
