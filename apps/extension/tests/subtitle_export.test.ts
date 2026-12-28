import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem, NativeStatus, TaskInfo } from '@viddock/shared';
import { mediaStore } from '../src/background/media_store.ts';
import type { NativeClient } from '../src/background/native_client.ts';
import { TaskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

class DisconnectedNativeClient {
  onTaskUpdate(_listener: (task: TaskInfo) => void): () => void {
    return () => {};
  }
  onStatusChange(_listener: (status: NativeStatus) => void): () => void {
    return () => {};
  }
  getStatus(): NativeStatus {
    return { connected: false, error: 'Native host not installed' };
  }
  async sendRequest<T = unknown>(): Promise<T> {
    throw new Error('Native host should not be called for browser-direct subtitle export');
  }
}

function decodeDataUrl(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('Invalid data URL');
  const base64 = dataUrl.slice(comma + 1);
  return Buffer.from(base64, 'base64').toString('utf8');
}

function makeSubtitledItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'hls-item-1',
    tabId: 7,
    kind: 'hls',
    url: 'https://video.example.edu/lecture/master.m3u8',
    title: 'CS 101: Intro Lecture',
    pageUrl: 'https://portal.example.edu/courses/101',
    qualities: [{ id: 'q1080', label: '1080p', ref: 'https://video.example.edu/lecture/1080.m3u8', height: 1080 }],
    audioTracks: [],
    subtitles: [
      {
        id: 'en',
        label: 'English',
        language: 'en-US',
        url: 'https://video.example.edu/lecture/sub-en.vtt?token=secret_sig_123',
        format: 'vtt',
      },
    ],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now(),
    ...overrides,
  };
}

describe('TaskCoordinator browser-direct subtitle export', () => {
  beforeEach(async () => {
    setupChromeMock();
    await mediaStore.clearTabMedia(7);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('exports direct VTT captions without companion and tracks as a chrome DownloadTask', async () => {
    const vttBody = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nWelcome to CS 101\n';
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.credentials).toBe('include');
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(vttBody.length) }),
        text: async () => vttBody,
      };
    });
    vi.stubGlobal('fetch', fetchSpy);

    const downloadSpy = vi
      .spyOn(chrome.downloads, 'download')
      .mockImplementation((async () => 42) as typeof chrome.downloads.download);
    const coordinator = new TaskCoordinator(new DisconnectedNativeClient() as unknown as NativeClient);
    await coordinator.init();

    const item = makeSubtitledItem();
    await mediaStore.addMediaItem(item);

    const { taskId } = await coordinator.startDownload({
      itemId: item.id,
      qualityId: 'subtitles-only',
      subtitleIds: ['en'],
    });

    expect(downloadSpy).toHaveBeenCalledTimes(1);
    const callArg = downloadSpy.mock.calls[0]![0];
    expect(callArg.filename).toBe('CS 101_ Intro Lecture.en-US.vtt');
    expect(callArg.url).toMatch(/^data:text\/vtt;charset=utf-8;base64,/);
    expect(decodeDataUrl(callArg.url)).toBe(vttBody);

    const task = coordinator.getTask(taskId)!;
    expect(task.engine).toBe('chrome');
    expect(task.chromeDownloadId).toBe(42);
    expect(task.qualityLabel).toBe('Subtitles (VTT)');
    expect(task.state).toBe('downloading');

    // Simulate Chrome download completion delta
    coordinator.handleChromeDownloadDelta({ id: 42, state: { current: 'complete', previous: 'in_progress' } });
    expect(coordinator.getTask(taskId)?.state).toBe('completed');
    expect(coordinator.getTask(taskId)?.progress.percent).toBe(100);
  });

  it('fetches and merges segmented HLS #EXTM3U subtitle playlists and converts VTT to SRT', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:10',
      '#EXTINF:10.0,',
      'seg1.vtt',
      '#EXTINF:10.0,',
      'seg2.vtt',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const seg1 = 'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n00:01.000 --> 00:04.000\nFirst line';
    const seg2 = 'WEBVTT\n\n00:05.000 --> 00:08.500 align:start\n<v Prof>Second line</v>';

    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.credentials).toBe('include');
      const text = url.endsWith('sub.m3u8') ? playlist : url.endsWith('seg1.vtt') ? seg1 : seg2;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(text.length) }),
        text: async () => text,
      };
    });
    vi.stubGlobal('fetch', fetchSpy);

    const downloadSpy = vi
      .spyOn(chrome.downloads, 'download')
      .mockImplementation((async () => 99) as typeof chrome.downloads.download);
    const coordinator = new TaskCoordinator(new DisconnectedNativeClient() as unknown as NativeClient);
    await coordinator.init();
    await coordinator.setSettings({ subtitleExportFormat: 'srt' });

    const item = makeSubtitledItem({
      id: 'hls-seg-sub',
      subtitles: [
        {
          id: 'es',
          label: 'Spanish',
          language: 'es',
          url: 'https://video.example.edu/lecture/sub.m3u8',
          format: 'vtt',
        },
      ],
    });
    await mediaStore.addMediaItem(item);

    const { taskId } = await coordinator.startDownload({
      itemId: item.id,
      qualityId: 'subtitles-only',
      subtitleIds: ['es'],
    });

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    const callArg = downloadSpy.mock.calls[0]![0];
    expect(callArg.filename).toBe('CS 101_ Intro Lecture.es.srt');
    expect(callArg.url).toMatch(/^data:application\/x-subrip;charset=utf-8;base64,/);
    expect(decodeDataUrl(callArg.url)).toBe(
      [
        '1',
        '00:00:01,000 --> 00:00:04,000',
        'First line',
        '',
        '2',
        '00:00:05,000 --> 00:00:08,500',
        'Second line',
        '',
      ].join('\n'),
    );
    expect(coordinator.getTask(taskId)?.qualityLabel).toBe('Subtitles (SRT)');
  });

  it('sanitizes unsafe language suffixes and never leaks signed URLs on failure', async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: false,
      status: 403,
      headers: new Headers(),
      text: async () => 'Forbidden',
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const coordinator = new TaskCoordinator(new DisconnectedNativeClient() as unknown as NativeClient);
    await coordinator.init();

    const item = makeSubtitledItem({
      id: 'signed-fail-item',
      subtitles: [
        {
          id: 'evil',
          label: '../../etc/passwd',
          language: '../en/../../secret',
          url: 'https://video.example.edu/private.vtt?Signature=TOP_SECRET_TOKEN',
          format: 'vtt',
        },
      ],
    });
    await mediaStore.addMediaItem(item);

    const { taskId } = await coordinator.startDownload({
      itemId: item.id,
      qualityId: 'subtitles-only',
      subtitleIds: ['evil'],
    });

    const task = coordinator.getTask(taskId)!;
    expect(task.state).toBe('failed');
    expect(task.error).toContain('HTTP 403');
    expect(task.error).not.toContain('TOP_SECRET_TOKEN');
    expect(task.error).not.toContain('private.vtt');
  });

  it('enforces subtitle byte size limits to protect service worker memory', async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(5 * 1024 * 1024) }),
      text: async () => 'x',
    }));
    vi.stubGlobal('fetch', fetchSpy);

    const coordinator = new TaskCoordinator(new DisconnectedNativeClient() as unknown as NativeClient);
    await coordinator.init();

    const item = makeSubtitledItem({ id: 'oversized-sub' });
    await mediaStore.addMediaItem(item);

    const { taskId } = await coordinator.startDownload({
      itemId: item.id,
      qualityId: 'subtitles-only',
      subtitleIds: ['en'],
    });

    const task = coordinator.getTask(taskId)!;
    expect(task.state).toBe('failed');
    expect(task.error).toContain('size limit');
  });
});
