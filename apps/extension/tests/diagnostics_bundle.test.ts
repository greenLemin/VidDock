import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiagnosticReport, DownloadTask, HostDiagnosticsData } from '@viddock/shared';
import { setupChromeMock } from './mocks/chrome.ts';
import { nativeClient } from '../src/background/native_client.ts';
import { taskCoordinator } from '../src/background/task_coordinator.ts';
import { handleRuntimeMessage } from '../src/background/index.ts';
import { SettingsController } from '../src/settings/index.ts';
import { DashboardController } from '../src/dashboard/index.ts';

type TestResponse = { ok: true; data: DiagnosticReport } | { ok: false; error: string };

function makeFailedTask(index: number, overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: `task_fail_${index}`,
    title: `Secret Lecture #${index} — Confidential Seminar`,
    state: 'failed',
    engine: 'native',
    kind: 'hls',
    sourceUrl: `https://cdn.secret-uni.edu/stream/${index}/master.m3u8?token=TOK_${index}&X-Amz-Signature=SIG_${index}`,
    pageUrl: `https://portal.secret-uni.edu/courses/cs${index}?auth=AUTH_${index}`,
    outputPath: `/Users/student_bob/Downloads/Secret Lecture #${index}.mp4`,
    errorCode: 'HTTP_403',
    error: `HTTP 403 for https://cdn.secret-uni.edu/stream/${index}/seg.ts?sig=SEG_${index} Cookie: session=COOKIE_${index} Authorization: Bearer BEARER_${index} at /Users/student_bob/Downloads`,
    progress: {
      bytesDownloaded: 1024 * index,
      totalBytes: 4096 * index,
      bytesPerSec: 0,
      segmentsDone: index,
      segmentsTotal: 100,
      percent: Math.min(99, index),
      elapsedMs: 5000,
    },
    request: {
      taskId: `task_fail_${index}`,
      title: `Secret Lecture #${index} — Confidential Seminar`,
      fileName: `Secret Lecture #${index}`,
      outputDir: '/Users/student_bob/Downloads',
      container: 'mp4',
      tracks: [{ type: 'hls', url: `https://cdn.secret-uni.edu/stream/${index}/master.m3u8?token=TRACK_TOK_${index}` }],
      subtitles: [],
      subtitleMode: 'none',
      headers: {
        cookie: `legacy_cookie=LEGACY_${index}`,
        cookies: { 'https://cdn.secret-uni.edu': `sid=ORIGIN_COOKIE_${index}` },
      },
      options: { segmentConcurrency: 6, maxRetries: 5, retryBaseMs: 1000 },
    },
    createdAt: 1730000000000 + index * 1000,
    updatedAt: 1730000000000 + index * 2000,
    ...overrides,
  };
}

describe('Sanitized Diagnostic Bundle (Background, Privacy, Settings & Dashboard)', () => {
  let extensionSender: chrome.runtime.MessageSender;
  let contentScriptSender: chrome.runtime.MessageSender;

  beforeEach(() => {
    setupChromeMock();
    (chrome.runtime as unknown as { id: string }).id = 'test-extension-id';
    (chrome.runtime as unknown as { getURL: (p: string) => string }).getURL = (p: string) =>
      `chrome-extension://test-extension-id/${p}`;
    extensionSender = {
      id: chrome.runtime.id,
      url: chrome.runtime.getURL('settings/index.html'),
    } as chrome.runtime.MessageSender;
    contentScriptSender = {
      id: chrome.runtime.id,
      url: 'https://untrusted.example.com/watch',
      tab: { id: 42 },
    } as chrome.runtime.MessageSender;
    (chrome.runtime as unknown as { getManifest: () => chrome.runtime.Manifest }).getManifest = () =>
      ({ version: '1.1.0', manifest_version: 3, name: 'VidDock' }) as chrome.runtime.Manifest;
    (chrome.runtime as unknown as { getPlatformInfo: () => Promise<{ os: string; arch: string }> }).getPlatformInfo =
      async () => ({ os: 'mac', arch: 'arm64' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects getDiagnosticReport from untrusted content script senders', async () => {
    const res = await new Promise<TestResponse>((resolve) => {
      handleRuntimeMessage({ type: 'getDiagnosticReport' }, contentScriptSender, (r) => resolve(r as TestResponse));
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('untrusted sender');
    }
  });

  it('merges extension metadata, storage health, capped 20 sanitized failures, focusedTask, and host logs with zero secret leakage', async () => {
    const tasks = Array.from({ length: 25 }, (_, i) => makeFailedTask(i + 1));
    vi.spyOn(taskCoordinator, 'init').mockResolvedValue();
    vi.spyOn(taskCoordinator, 'getTasks').mockReturnValue(tasks);
    vi.spyOn(taskCoordinator, 'getStorageStatus').mockReturnValue({ healthy: true });
    vi.spyOn(nativeClient, 'getStatus').mockReturnValue({
      connected: true,
      protocol: 3,
      version: '1.0.0',
      platform: 'darwin',
      ffmpeg: '/opt/homebrew/bin/ffmpeg (8.0)',
      ffprobe: '/opt/homebrew/bin/ffprobe (8.0)',
      defaultOutputDir: '/Users/student_bob/Downloads/VidDock',
    });

    const hostDiag: HostDiagnosticsData = {
      protocol: 3,
      version: '1.0.0',
      platform: 'darwin',
      node: 'v22.18.0',
      ffmpeg: '/opt/homebrew/bin/ffmpeg (8.0)',
      ffprobe: '/opt/homebrew/bin/ffprobe (8.0)',
      defaultOutputDir: '/Users/student_bob/Downloads/VidDock',
      tasks: 3,
      taskCounts: { total: 3, active: 1, queued: 0, paused: 0, completed: 1, failed: 1, cancelled: 0 },
      cache: { bytes: 8192, dirCount: 2 },
      logs: [
        {
          timestamp: '2026-12-27T00:00:00.000Z',
          level: 'error',
          code: 'HTTP_403',
          message:
            'Host saw https://cdn.secret-uni.edu/seg.ts?token=HOST_TOK Authorization: Bearer HOST_BEARER /Users/student_bob/work',
        },
      ],
      logBuffer: { maxEntries: 100, maxBytes: 32768, dropped: 0 },
    };
    vi.spyOn(nativeClient, 'sendRequest').mockResolvedValue(hostDiag);

    const res = await new Promise<TestResponse>((resolve) => {
      handleRuntimeMessage({ type: 'getDiagnosticReport', taskId: 'task_fail_5' }, extensionSender, (r) =>
        resolve(r as TestResponse),
      );
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const report = res.data;
    expect(report.schemaVersion).toBe(1);
    expect(report.extension.version).toBe('1.1.0');
    expect(report.extension.platform).toBe('mac/arm64');
    expect(report.storage.healthy).toBe(true);
    expect(report.companion.connected).toBe(true);
    expect(report.companion.defaultOutputDir).toBe('~/Downloads/VidDock');
    expect(report.companion.cache).toEqual({ bytes: 8192, dirCount: 2 });
    expect(report.companion.logs.length).toBe(1);
    expect(report.tasks.counts.total).toBe(25);
    expect(report.tasks.counts.failed).toBe(25);
    expect(report.tasks.recentFailures.length).toBe(20);
    expect(report.tasks.focusedTask).toBeDefined();
    expect(report.tasks.focusedTask?.engine).toBe('native');
    expect(report.tasks.focusedTask?.kind).toBe('hls');
    expect(report.tasks.focusedTask?.state).toBe('failed');
    expect(report.tasks.focusedTask?.errorCode).toBe('HTTP_403');

    // Privacy invariant: zero cookies, bearer tokens, signed query params, lecture titles, URLs, or local usernames
    const serialized = JSON.stringify(report);
    for (const forbidden of [
      'Secret Lecture',
      'Confidential Seminar',
      'secret-uni.edu',
      'TOK_',
      'SIG_',
      'AUTH_',
      'SEG_',
      'COOKIE_',
      'BEARER_',
      'LEGACY_',
      'ORIGIN_COOKIE_',
      'HOST_TOK',
      'HOST_BEARER',
      'student_bob',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('degrades gracefully when the native companion is offline', async () => {
    vi.spyOn(taskCoordinator, 'init').mockResolvedValue();
    vi.spyOn(taskCoordinator, 'getTasks').mockReturnValue([makeFailedTask(1)]);
    vi.spyOn(taskCoordinator, 'getStorageStatus').mockReturnValue({ healthy: false, warning: 'Quota exceeded' });
    vi.spyOn(nativeClient, 'getStatus').mockReturnValue({
      connected: false,
      error:
        'Specified native messaging host not found at /Users/student_bob/Library/Application Support/Google/Chrome',
    });
    const sendSpy = vi.spyOn(nativeClient, 'sendRequest');

    const res = await new Promise<TestResponse>((resolve) => {
      handleRuntimeMessage({ type: 'getDiagnosticReport' }, extensionSender, (r) => resolve(r as TestResponse));
    });

    expect(res.ok).toBe(true);
    expect(sendSpy).not.toHaveBeenCalled();
    if (!res.ok) return;

    expect(res.data.companion.connected).toBe(false);
    expect(res.data.companion.error).toContain('Specified native messaging host not found');
    expect(res.data.companion.error).not.toContain('student_bob');
    expect(res.data.companion.error).toContain('~/Library');
    expect(res.data.companion.logs).toEqual([]);
    expect(res.data.storage).toEqual({ healthy: false, warning: 'Quota exceeded' });
    expect(res.data.tasks.recentFailures.length).toBe(1);
  });

  it('Settings UI shows sanitized preview, copies to clipboard, and exports local JSON', async () => {
    const mockElements = new Map<string, Record<string, unknown>>();
    const makeEl = (id: string) => {
      const classes = new Set<string>(id.includes('preview-panel') || id.includes('status') ? ['hidden'] : []);
      const listeners = new Map<string, ((e?: unknown) => void)[]>();
      return {
        id,
        textContent: '',
        disabled: false,
        style: {} as Record<string, string>,
        href: '',
        download: '',
        click: vi.fn(),
        remove: vi.fn(),
        classList: {
          add: (...t: string[]) => t.forEach((c) => classes.add(c)),
          remove: (...t: string[]) => t.forEach((c) => classes.delete(c)),
          contains: (c: string) => classes.has(c),
        },
        addEventListener: (ev: string, fn: (e?: unknown) => void) => {
          const list = listeners.get(ev) || [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatchEvent: (ev: { type: string }) => {
          for (const fn of listeners.get(ev.type) || []) fn(ev);
        },
      };
    };

    for (const id of [
      'btn-copy-diagnostics',
      'btn-export-diagnostics',
      'btn-preview-copy-diagnostics',
      'btn-preview-download-diagnostics',
      'btn-close-diagnostic-preview',
      'diagnostic-report-status',
      'diagnostic-preview-panel',
      'diagnostic-preview-code',
    ]) {
      mockElements.set(id, makeEl(id));
    }

    const createdAnchor = makeEl('a');
    (globalThis as unknown as { document: unknown }).document = {
      getElementById: (id: string) => mockElements.get(id) || null,
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: () => createdAnchor,
      body: { appendChild: vi.fn() },
    };

    let clipboardValue = '';
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: vi.fn(async (t: string) => {
            clipboardValue = t;
          }),
        },
      },
      configurable: true,
    });
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-diagnostics');
    URL.revokeObjectURL = vi.fn();

    const sampleReport: DiagnosticReport = {
      schemaVersion: 1,
      generatedAt: '2026-12-27T00:00:00.000Z',
      privacyNotice: 'Sanitized',
      extension: { version: '1.1.0', manifestVersion: 3, platform: 'mac/arm64' },
      storage: { healthy: true },
      companion: { connected: false, error: 'Companion offline', logs: [] },
      tasks: {
        counts: { total: 1, active: 0, queued: 0, paused: 0, completed: 0, failed: 1, cancelled: 0, interrupted: 0 },
        recentFailures: [],
      },
    };

    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true, data: sampleReport } as never);

    const controller = new SettingsController();
    await controller.generateAndHandleDiagnostics('copy');

    expect(clipboardValue).toContain('"schemaVersion": 1');
    expect(clipboardValue).toContain('Companion offline');
    expect((mockElements.get('diagnostic-preview-code') as { textContent: string }).textContent).toBe(clipboardValue);
    expect(
      (
        mockElements.get('diagnostic-preview-panel') as { classList: { contains: (c: string) => boolean } }
      ).classList.contains('hidden'),
    ).toBe(false);

    await controller.generateAndHandleDiagnostics('download');
    expect(createdAnchor.click).toHaveBeenCalledTimes(1);
    expect(String(createdAnchor.download)).toMatch(/^viddock-diagnostics-\d{4}-\d{2}-\d{2}-\d{6}\.json$/);

    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  it('Dashboard failed task banner renders Copy Diagnostics button and opens sanitized preview modal', async () => {
    const mockElements = new Map<string, Record<string, unknown>>();
    const makeEl = (id = '', tagName = 'div') => {
      const classes = new Set<string>(id === 'diagnostic-modal' ? ['hidden'] : []);
      const listeners = new Map<string, ((e?: unknown) => void)[]>();
      const attributes = new Map<string, string>();
      const children: Record<string, unknown>[] = [];
      const el: Record<string, unknown> = {
        id,
        tagName,
        className: '',
        textContent: '',
        title: '',
        style: {},
        children,
        classList: {
          add: (...t: string[]) => t.forEach((c) => classes.add(c)),
          remove: (...t: string[]) => t.forEach((c) => classes.delete(c)),
          contains: (c: string) => classes.has(c),
        },
        getAttribute: (k: string) => attributes.get(k) ?? null,
        setAttribute: (k: string, v: string) => attributes.set(k, v),
        appendChild: (c: Record<string, unknown>) => {
          children.push(c);
          return c;
        },
        querySelector: (sel: string): Record<string, unknown> | null => {
          for (const child of children) {
            const cls = String(child.className || '');
            if (sel.startsWith('.') && cls.split(/\s+/).includes(sel.slice(1))) return child;
            const nested = (child.querySelector as (s: string) => Record<string, unknown> | null)(sel);
            if (nested) return nested;
          }
          return null;
        },
        addEventListener: (ev: string, fn: (e?: unknown) => void) => {
          const list = listeners.get(ev) || [];
          list.push(fn);
          listeners.set(ev, list);
        },
        dispatchEvent: (ev: { type: string }) => {
          for (const fn of listeners.get(ev.type) || []) fn(ev);
        },
      };
      return el;
    };

    for (const id of ['diagnostic-modal', 'dashboard-diagnostic-preview', 'dashboard-diagnostic-status']) {
      mockElements.set(id, makeEl(id));
    }

    (globalThis as unknown as { document: unknown }).document = {
      getElementById: (id: string) => mockElements.get(id) || null,
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => makeEl('', tag),
      addEventListener: () => {},
    };

    const sampleReport: DiagnosticReport = {
      schemaVersion: 1,
      generatedAt: '2026-12-27T00:00:00.000Z',
      privacyNotice: 'Sanitized',
      extension: { version: '1.1.0', manifestVersion: 3, platform: 'mac/arm64' },
      storage: { healthy: true },
      companion: {
        connected: true,
        logs: [{ timestamp: '2026-12-27T00:00:00.000Z', level: 'error', code: 'HTTP_403', message: 'Segment denied' }],
      },
      tasks: {
        counts: { total: 1, active: 0, queued: 0, paused: 0, completed: 0, failed: 1, cancelled: 0, interrupted: 0 },
        focusedTask: {
          engine: 'native',
          kind: 'hls',
          state: 'failed',
          errorCode: 'HTTP_403',
          progress: { percent: 10, bytesDownloaded: 1024, segmentsDone: 1, segmentsTotal: 10 },
          createdAt: '2026-12-27T00:00:00.000Z',
          updatedAt: '2026-12-27T00:00:00.000Z',
        },
        recentFailures: [],
      },
    };

    const sendMock = vi
      .spyOn(chrome.runtime, 'sendMessage')
      .mockResolvedValue({ ok: true, data: sampleReport } as never);

    const dashboard = new DashboardController();
    const task = makeFailedTask(1);
    const card = (
      dashboard as unknown as { createTaskCard: (t: DownloadTask) => Record<string, unknown> }
    ).createTaskCard(task);

    const copyDiagBtn = (card.querySelector as (s: string) => Record<string, unknown> | null)('.btn-copy-diagnostics');
    expect(copyDiagBtn).not.toBeNull();
    expect(copyDiagBtn?.textContent).toBe('Copy Diagnostics');

    (copyDiagBtn?.dispatchEvent as (e: { type: string }) => void)({ type: 'click' });
    await new Promise((r) => setTimeout(r, 10));

    expect(sendMock).toHaveBeenCalledWith({ type: 'getDiagnosticReport', taskId: 'task_fail_1' });
    const modal = mockElements.get('diagnostic-modal') as { classList: { contains: (c: string) => boolean } };
    expect(modal.classList.contains('hidden')).toBe(false);
    const preview = (mockElements.get('dashboard-diagnostic-preview') as { textContent: string }).textContent;
    expect(preview).toContain('"focusedTask"');
    expect(preview).toContain('"HTTP_403"');
    expect(preview).toContain('Segment denied');
  });
});
