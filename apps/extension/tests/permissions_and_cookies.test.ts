import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, NativeDownloadRequest } from '@viddock/shared';
import { emptyProgress } from '@viddock/shared';
import { NativeClient } from '../src/background/native_client.ts';
import { TaskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

function makeNativeRequest(): NativeDownloadRequest {
  return {
    taskId: 'task-cookie-test',
    title: 'Lecture 1',
    fileName: 'Lecture 1',
    outputDir: '/tmp',
    container: 'auto',
    tracks: [
      {
        type: 'hls',
        url: 'https://portal.edu/streams/master.m3u8',
      },
    ],
    subtitles: [],
    subtitleMode: 'none',
    headers: {
      referer: 'https://portal.edu/course/101?token=secret',
      cookie: 'stale=1',
      cookies: { 'https://portal.edu': 'preexisting=1' },
    },
    options: {
      segmentConcurrency: 4,
      maxRetries: 3,
      retryBaseMs: 500,
    },
  };
}

describe('TaskCoordinator cookie toggle and optional notification guards', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockEnv = setupChromeMock();
  });

  it('skips chrome.cookies.getAll and strips cookies headers when useCookies is false', async () => {
    const coordinator = new TaskCoordinator(new NativeClient());
    await coordinator.init();
    await coordinator.setSettings({ useCookies: false });

    const getAllSpy = vi.spyOn(mockEnv.mockChrome.cookies, 'getAll');
    const request = makeNativeRequest();

    await (coordinator as unknown as { attachCookies: (req: NativeDownloadRequest) => Promise<void> }).attachCookies(
      request,
    );

    expect(getAllSpy).not.toHaveBeenCalled();
    expect(request.headers.cookie).toBeUndefined();
    expect(request.headers.cookies).toBeUndefined();
    expect(request.headers.referer).toBe('https://portal.edu/course/101');
  });

  it('collects origin-scoped cookies when useCookies is enabled (default)', async () => {
    const coordinator = new TaskCoordinator(new NativeClient());
    await coordinator.init();

    const getAllSpy = vi.spyOn(mockEnv.mockChrome.cookies, 'getAll');
    const request = makeNativeRequest();

    await (coordinator as unknown as { attachCookies: (req: NativeDownloadRequest) => Promise<void> }).attachCookies(
      request,
    );

    expect(getAllSpy).toHaveBeenCalled();
    expect(request.headers.cookie).toBeUndefined();
    expect(request.headers.cookies).toEqual({
      'https://portal.edu': 'session_auth=token_xyz_123',
    });
  });

  it('degrades cleanly in notifyUser when chrome.notifications is unavailable', async () => {
    const coordinator = new TaskCoordinator(new NativeClient());
    await coordinator.init();
    await coordinator.setSettings({ notifications: true });

    delete (mockEnv.mockChrome as Record<string, unknown>).notifications;

    const task: DownloadTask = {
      id: 'task-notif-missing',
      title: 'Test Video',
      kind: 'hls',
      engine: 'native',
      sourceUrl: 'https://example.com/master.m3u8',
      pageUrl: 'https://example.com/watch',
      state: 'completed',
      progress: emptyProgress(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await expect(
      (coordinator as unknown as { notifyUser: (t: DownloadTask) => Promise<void> }).notifyUser(task),
    ).resolves.toBeUndefined();
  });
});
