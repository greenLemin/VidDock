import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BgRequest,
  BulkTaskActionResult,
  DownloadTask,
  NativeDownloadRequest,
  NativeStatus,
  TaskInfo,
  TaskState,
} from '@viddock/shared';
import { emptyProgress } from '@viddock/shared';
import { handleRuntimeMessage, isPrivilegedRequestType } from '../src/background/index.ts';
import { type NativeClient, nativeClient } from '../src/background/native_client.ts';
import { TaskCoordinator, taskCoordinator } from '../src/background/task_coordinator.ts';
import {
  DashboardController,
  cancelAllConfirmation,
  countBulkEligibleTasks,
  formatBulkActionStatus,
} from '../src/dashboard/index.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface SentRequest {
  type: string;
  taskId?: string;
  request?: NativeDownloadRequest;
}

class MockNativeClient {
  private taskListeners = new Set<(task: TaskInfo) => void>();
  private statusListeners = new Set<(status: NativeStatus) => void>();
  requests: SentRequest[] = [];
  connected = true;
  sendHandler?: (req: SentRequest) => Promise<unknown>;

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
    if (this.sendHandler) return (await this.sendHandler(request)) as T;
    return {} as T;
  }
}

function makeTask(partial: Partial<DownloadTask> & { id: string; state: TaskState }): DownloadTask {
  return {
    engine: 'native',
    kind: 'hls',
    title: `Task ${partial.id}`,
    sourceUrl: `https://media.example.com/${partial.id}.m3u8`,
    pageUrl: 'https://portal.example.com/watch',
    progress: emptyProgress(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...partial,
  };
}

/* ------------------------------------------------------------------ */
/* 1. Security boundary & background routing                          */
/* ------------------------------------------------------------------ */
describe('bulkTaskAction privilege boundary and message routing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    const env = setupChromeMock();
    (env.mockChrome.runtime as unknown as { id: string }).id = 'viddock-id';
  });

  it('marks bulkTaskAction as a privileged request type', () => {
    expect(isPrivilegedRequestType('bulkTaskAction')).toBe(true);
  });

  it('rejects bulkTaskAction from a content script sender', () => {
    const coordinatorSpy = vi.spyOn(taskCoordinator, 'handleBulkTaskAction');
    const contentSender = {
      id: 'viddock-id',
      url: 'https://untrusted.example.com/watch',
      tab: { id: 9 },
    } as chrome.runtime.MessageSender;

    let response: unknown = null;
    const keepsOpen = handleRuntimeMessage({ type: 'bulkTaskAction', action: 'pause' }, contentSender, (res) => {
      response = res;
    });

    expect(keepsOpen).toBe(false);
    expect(response).toEqual({ ok: false, error: 'Rejected privileged request from an untrusted sender' });
    expect(coordinatorSpy).not.toHaveBeenCalled();
  });

  it('routes bulkTaskAction from a trusted dashboard page to TaskCoordinator', async () => {
    const expected: BulkTaskActionResult = { affected: 3, skipped: 1, failed: 0 };
    const coordinatorSpy = vi.spyOn(taskCoordinator, 'handleBulkTaskAction').mockResolvedValue(expected);
    const dashboardSender = {
      id: chrome.runtime.id,
      url: chrome.runtime.getURL('dashboard/index.html'),
    } as chrome.runtime.MessageSender;

    const req: BgRequest = { type: 'bulkTaskAction', action: 'pause' };
    const res = await new Promise<{ ok: boolean; data?: BulkTaskActionResult }>((resolve) => {
      handleRuntimeMessage(req, dashboardSender, (r) => resolve(r as { ok: boolean; data?: BulkTaskActionResult }));
    });

    expect(coordinatorSpy).toHaveBeenCalledWith('pause');
    expect(res).toEqual({ ok: true, data: expected });
  });
});

/* ------------------------------------------------------------------ */
/* 2. TaskCoordinator bulk batch handler                              */
/* ------------------------------------------------------------------ */
describe('TaskCoordinator.handleBulkTaskAction', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled in unit tests'));
    mockEnv = setupChromeMock();
    (mockEnv.mockChrome.runtime as unknown as { id: string }).id = 'viddock-id';
    nativeClient.disconnect();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function createCoordinatorWithTasks(tasks: DownloadTask[], client = new MockNativeClient()) {
    const record: Record<string, DownloadTask> = {};
    for (const task of tasks) record[task.id] = task;
    await chrome.storage.local.set({ tasks: record });
    const coordinator = new TaskCoordinator(client as unknown as NativeClient);
    await coordinator.init();
    // Restore exact in-memory states for unit-testing coordinator actions directly
    // (init() converts persisted active native tasks to queued/interrupted on SW restart).
    for (const task of tasks) {
      const stored = coordinator.getTask(task.id);
      if (stored) {
        stored.state = task.state;
        stored.interrupted = task.interrupted;
        stored.runId = task.runId;
        stored.chromeDownloadId = task.chromeDownloadId;
      }
    }
    return { coordinator, client };
  }

  it('pauses non-live queued tasks BEFORE active tasks, pauses Chrome tasks, and skips live tasks', async () => {
    const pauseOrder: string[] = [];
    const client = new MockNativeClient();
    client.sendHandler = async (req) => {
      if (req.type === 'download.pause' && req.taskId) {
        pauseOrder.push(`native:${req.taskId}`);
      }
      return {};
    };
    vi.spyOn(chrome.downloads, 'pause').mockImplementation(async (id: number) => {
      pauseOrder.push(`chrome:${id}`);
    });

    const { coordinator } = await createCoordinatorWithTasks(
      [
        makeTask({ id: 'active-1', state: 'downloading' }),
        makeTask({ id: 'live-1', state: 'downloading', isLive: true }),
        makeTask({ id: 'queued-1', state: 'queued' }),
        makeTask({ id: 'active-2', state: 'preparing' }),
        makeTask({ id: 'queued-2', state: 'queued' }),
        makeTask({ id: 'chrome-active', state: 'downloading', engine: 'chrome', chromeDownloadId: 77 }),
        makeTask({ id: 'completed-1', state: 'completed' }),
      ],
      client,
    );

    const result = await coordinator.handleBulkTaskAction('pause');
    expect(result).toEqual({ affected: 5, skipped: 1, failed: 0 });
    expect(pauseOrder.slice(0, 2)).toEqual(['native:queued-1', 'native:queued-2']);
    expect(pauseOrder.slice(2)).toEqual(['native:active-1', 'native:active-2', 'chrome:77']);
    expect(pauseOrder).not.toContain('native:live-1');
  });

  it('resumes only non-live paused tasks and never resumes cancelled, failed, or live tasks', async () => {
    const resumeSpy = vi.spyOn(chrome.downloads, 'resume');
    const client = new MockNativeClient();
    const { coordinator } = await createCoordinatorWithTasks(
      [
        makeTask({ id: 'paused-native', state: 'paused' }),
        makeTask({ id: 'paused-live', state: 'paused', isLive: true }),
        makeTask({ id: 'paused-chrome', state: 'paused', engine: 'chrome', chromeDownloadId: 42 }),
        makeTask({ id: 'failed-1', state: 'failed' }),
        makeTask({ id: 'cancelled-1', state: 'cancelled' }),
        makeTask({ id: 'completed-1', state: 'completed' }),
      ],
      client,
    );
    client.requests.length = 0;

    const result = await coordinator.handleBulkTaskAction('resume');
    expect(result).toEqual({ affected: 2, skipped: 1, failed: 0 });
    expect(client.requests).toEqual([{ type: 'download.resume', taskId: 'paused-native' }]);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(resumeSpy).toHaveBeenCalledWith(42);
    expect(coordinator.getTask('failed-1')?.state).toBe('failed');
    expect(coordinator.getTask('cancelled-1')?.state).toBe('cancelled');
  });

  it('retries only failed tasks with refreshed cookies and new runIds, leaving completed and cancelled untouched', async () => {
    vi.spyOn(chrome.cookies, 'getAll').mockResolvedValue([
      { name: 'session', value: 'fresh-token', domain: 'media.example.com', path: '/' } as chrome.cookies.Cookie,
    ]);
    const client = new MockNativeClient();
    const { coordinator } = await createCoordinatorWithTasks(
      [
        makeTask({ id: 'failed-1', state: 'failed', runId: 'run_old_1', error: 'HTTP 500' }),
        makeTask({ id: 'failed-2', state: 'failed', runId: 'run_old_2', error: 'Timeout' }),
        makeTask({ id: 'completed-1', state: 'completed', runId: 'run_done' }),
        makeTask({ id: 'cancelled-1', state: 'cancelled', runId: 'run_cancel' }),
        makeTask({ id: 'paused-1', state: 'paused', runId: 'run_paused' }),
      ],
      client,
    );

    const result = await coordinator.handleBulkTaskAction('retry');
    expect(result).toEqual({ affected: 2, skipped: 0, failed: 0 });

    const starts = client.requests.filter((r) => r.type === 'download.start');
    expect(starts.map((s) => s.request?.taskId)).toEqual(['failed-1', 'failed-2']);
    for (const s of starts) {
      expect(s.request?.runId).toBeTruthy();
      expect(s.request?.runId).not.toBe('run_old_1');
      expect(s.request?.runId).not.toBe('run_old_2');
      expect(s.request?.headers?.cookies).toBeDefined();
    }
    expect(coordinator.getTask('completed-1')?.state).toBe('completed');
    expect(coordinator.getTask('cancelled-1')?.state).toBe('cancelled');
    expect(coordinator.getTask('paused-1')?.state).toBe('paused');
  });

  it('cancels all non-terminal tasks (including live) in one storage write and prevents in-flight resurrection', async () => {
    let holdCookies = true;
    const cookieResolvers: Array<() => void> = [];
    let notifyCookiesBlocked: (() => void) | undefined;
    const waitForBlockedCookies = (count: number) =>
      new Promise<void>((resolve) => {
        if (cookieResolvers.length >= count) {
          resolve();
          return;
        }
        notifyCookiesBlocked = () => {
          if (cookieResolvers.length >= count) {
            notifyCookiesBlocked = undefined;
            resolve();
          }
        };
      });

    vi.spyOn(chrome.cookies, 'getAll').mockImplementation(() => {
      if (!holdCookies) return Promise.resolve([]);
      return new Promise((resolve) => {
        cookieResolvers.push(() => resolve([]));
        notifyCookiesBlocked?.();
      });
    });

    const client = new MockNativeClient();
    const { coordinator } = await createCoordinatorWithTasks(
      [
        makeTask({ id: 'queued-1', state: 'queued' }),
        makeTask({ id: 'active-1', state: 'downloading' }),
        makeTask({ id: 'live-1', state: 'downloading', isLive: true }),
        makeTask({ id: 'paused-1', state: 'paused' }),
        makeTask({ id: 'chrome-1', state: 'downloading', engine: 'chrome', chromeDownloadId: 99 }),
        makeTask({ id: 'failed-retrying', state: 'failed' }),
        makeTask({ id: 'completed-1', state: 'completed' }),
      ],
      client,
    );

    // Start a retry on `failed-retrying` and a force-start on `queued-1` so both block awaiting cookie collection.
    const retryPromise = coordinator.handleTaskAction('failed-retrying', 'retry');
    const forceStartPromise = coordinator.handleTaskAction('queued-1', 'force-start');
    await waitForBlockedCookies(2);

    const cancelSpy = vi.spyOn(chrome.downloads, 'cancel');
    const storageSetSpy = vi.spyOn(chrome.storage.local, 'set');
    storageSetSpy.mockClear();

    const result = await coordinator.handleBulkTaskAction('cancel');
    expect(result).toEqual({ affected: 5, skipped: 0, failed: 0 });

    // Persisted ONCE for the entire batch of 5 cancelled tasks.
    expect(storageSetSpy).toHaveBeenCalledTimes(1);

    // All non-terminal tasks (including live and Chrome) are cancelled; completed is untouched.
    expect(coordinator.getTask('queued-1')?.state).toBe('cancelled');
    expect(coordinator.getTask('active-1')?.state).toBe('cancelled');
    expect(coordinator.getTask('live-1')?.state).toBe('cancelled');
    expect(coordinator.getTask('paused-1')?.state).toBe('cancelled');
    expect(coordinator.getTask('chrome-1')?.state).toBe('cancelled');
    expect(coordinator.getTask('completed-1')?.state).toBe('completed');
    expect(cancelSpy).toHaveBeenCalledWith(99);

    // Release the blocked cookie collection: queued-1 MUST NOT resurrect!
    holdCookies = false;
    while (cookieResolvers.length > 0) cookieResolvers.shift()?.();
    await Promise.all([retryPromise, forceStartPromise]);

    expect(coordinator.getTask('queued-1')?.state).toBe('cancelled');
    const startsForQueued = client.requests.filter(
      (r) => r.type === 'download.start' && r.request?.taskId === 'queued-1',
    );
    expect(startsForQueued).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* 3. Dashboard UI bulk controls & WCAG focus restoration             */
/* ------------------------------------------------------------------ */
type Listener = (event: Record<string, unknown>) => void;

class FakeElement {
  tagName: string;
  id = '';
  textContent = '';
  title = '';
  value = '';
  disabled = false;
  tabIndex = 0;
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  listeners = new Map<string, Listener[]>();
  private classes = new Set<string>();

  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    if (id) this.id = id;
  }

  get className(): string {
    return Array.from(this.classes).join(' ');
  }

  set className(value: string) {
    this.classes = new Set(value.split(/\s+/).filter(Boolean));
  }

  classList = {
    add: (...tokens: string[]) => tokens.forEach((token) => this.classes.add(token)),
    remove: (...tokens: string[]) => tokens.forEach((token) => this.classes.delete(token)),
    toggle: (token: string, force?: boolean) => {
      if (force === true) {
        this.classes.add(token);
        return true;
      }
      if (force === false) {
        this.classes.delete(token);
        return false;
      }
      if (this.classes.has(token)) {
        this.classes.delete(token);
        return false;
      }
      this.classes.add(token);
      return true;
    },
    contains: (token: string) => this.classes.has(token),
  };

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) || [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  click(): void {
    if (this.disabled) return;
    for (const listener of this.listeners.get('click') || []) {
      listener({ currentTarget: this, target: this, type: 'click' });
    }
  }

  focus(): void {
    fakeDoc.activeElement = this;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }

  querySelector(): null {
    return null;
  }
}

class FakeDoc {
  elements = new Map<string, FakeElement>();
  body = new FakeElement('body');
  activeElement: FakeElement = this.body;
  scrollingElement = { scrollTop: 0 };

  createElement(tag: string): FakeElement {
    return new FakeElement(tag);
  }

  getElementById(id: string): FakeElement | null {
    return this.elements.get(id) ?? null;
  }

  register(id: string, tag = 'div'): FakeElement {
    const el = new FakeElement(tag, id);
    this.elements.set(id, el);
    return el;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }

  querySelector(): null {
    return null;
  }

  addEventListener(): void {}
}

let fakeDoc: FakeDoc;
const fakeWin = {
  scrollY: 0,
  scrollTo: vi.fn(),
  confirm: vi.fn(() => true),
  addEventListener: vi.fn(),
};

describe('Dashboard bulk queue UI, announcements, and focus restoration', () => {
  beforeEach(() => {
    fakeDoc = new FakeDoc();
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    fakeWin.confirm.mockReset();
    fakeWin.confirm.mockReturnValue(true);
    setupChromeMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupDashboardDom() {
    fakeDoc.register('stat-active', 'span');
    fakeDoc.register('stat-speed', 'span');
    fakeDoc.register('stat-total', 'span');
    fakeDoc.register('btn-clear-completed', 'button');
    fakeDoc.register('btn-clear-failed-cancelled', 'button');
    fakeDoc.register('dashboard-status', 'div');
    fakeDoc.register('tasks-container', 'div');
    fakeDoc.register('dashboard-empty-state', 'div');
    fakeDoc.register('dashboard-empty-title', 'h2');
    fakeDoc.register('dashboard-empty-desc', 'p');
    fakeDoc.register('btn-clear-filters', 'button');

    const toolbar = fakeDoc.register('bulk-actions-toolbar', 'div');
    toolbar.tabIndex = -1;
    const pauseBtn = fakeDoc.register('btn-bulk-pause', 'button');
    const resumeBtn = fakeDoc.register('btn-bulk-resume', 'button');
    const retryBtn = fakeDoc.register('btn-bulk-retry', 'button');
    const cancelBtn = fakeDoc.register('btn-bulk-cancel', 'button');
    return { toolbar, pauseBtn, resumeBtn, retryBtn, cancelBtn };
  }

  it('computes live eligible counts and formats status announcements accurately', () => {
    const tasks: DownloadTask[] = [
      makeTask({ id: 'a1', state: 'downloading' }),
      makeTask({ id: 'q1', state: 'queued' }),
      makeTask({ id: 'live1', state: 'downloading', isLive: true }),
      makeTask({ id: 'p1', state: 'paused' }),
      makeTask({ id: 'f1', state: 'failed' }),
      makeTask({ id: 'f2', state: 'failed' }),
      makeTask({ id: 'c1', state: 'completed' }),
      makeTask({ id: 'x1', state: 'cancelled' }),
    ];

    expect(countBulkEligibleTasks(tasks)).toEqual({
      pausable: 2,
      resumable: 1,
      retryable: 2,
      cancellable: 4,
      livePausable: 1,
      liveResumable: 0,
    });

    expect(cancelAllConfirmation(4)).toBe(
      'Cancel 4 active, queued, or paused downloads? Cancelled downloads cannot be resumed.',
    );

    expect(formatBulkActionStatus('pause', { affected: 2, skipped: 1, failed: 0 })).toEqual({
      message: 'Paused 2 downloads. 1 live recording skipped (use Stop & Save).',
      kind: 'success',
    });

    expect(formatBulkActionStatus('retry', { affected: 1, skipped: 0, failed: 1 })).toEqual({
      message: 'Retrying 1 failed download. 1 failed.',
      kind: 'error',
    });
  });

  it('updates button labels, aria-labels, and disabled states from live task snapshots', () => {
    const { pauseBtn, resumeBtn, retryBtn, cancelBtn } = setupDashboardDom();
    const controller = new DashboardController();
    const apply = (controller as unknown as { applyTasks: (tasks: DownloadTask[]) => void }).applyTasks.bind(
      controller,
    );

    apply([
      makeTask({ id: 'a1', state: 'downloading' }),
      makeTask({ id: 'q1', state: 'queued' }),
      makeTask({ id: 'f1', state: 'failed' }),
    ]);

    expect(pauseBtn.textContent).toBe('Pause all (2)');
    expect(pauseBtn.getAttribute('aria-label')).toBe('Pause all (2)');
    expect(pauseBtn.disabled).toBe(false);

    expect(resumeBtn.textContent).toBe('Resume all (0)');
    expect(resumeBtn.disabled).toBe(true);

    expect(retryBtn.textContent).toBe('Retry failed (1)');
    expect(retryBtn.disabled).toBe(false);

    expect(cancelBtn.textContent).toBe('Cancel all (2)');
    expect(cancelBtn.disabled).toBe(false);

    controller.dispose();
  });

  it('requires confirmation with exact count for Cancel all and does nothing on dismiss', async () => {
    setupDashboardDom();
    const controller = new DashboardController();
    const apply = (controller as unknown as { applyTasks: (tasks: DownloadTask[]) => void }).applyTasks.bind(
      controller,
    );
    apply([
      makeTask({ id: 'a1', state: 'downloading' }),
      makeTask({ id: 'p1', state: 'paused' }),
      makeTask({ id: 'live1', state: 'downloading', isLive: true }),
    ]);

    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
    fakeWin.confirm.mockReturnValue(false);

    await (controller as unknown as { executeBulkAction: (a: 'cancel') => Promise<void> }).executeBulkAction('cancel');

    expect(fakeWin.confirm).toHaveBeenCalledWith(
      'Cancel 3 active, queued, or paused downloads? Cancelled downloads cannot be resumed.',
    );
    expect(sendSpy).not.toHaveBeenCalled();

    // Now confirm: should dispatch bulkTaskAction and announce outcome.
    fakeWin.confirm.mockReturnValue(true);
    sendSpy.mockResolvedValueOnce({ ok: true, data: { affected: 3, skipped: 0, failed: 0 } }).mockResolvedValueOnce({
      ok: true,
      data: { tasks: [] },
    });

    await (controller as unknown as { executeBulkAction: (a: 'cancel') => Promise<void> }).executeBulkAction('cancel');

    expect(sendSpy).toHaveBeenCalledWith({ type: 'bulkTaskAction', action: 'cancel' });
    expect(fakeDoc.getElementById('dashboard-status')!.textContent).toBe('Cancelled 3 downloads.');
    controller.dispose();
  });

  it('moves focus to reciprocal enabled button (Pause all -> Resume all) and falls back to toolbar when all become disabled', () => {
    const { toolbar, pauseBtn, resumeBtn, cancelBtn } = setupDashboardDom();
    const controller = new DashboardController();
    const apply = (controller as unknown as { applyTasks: (tasks: DownloadTask[]) => void }).applyTasks.bind(
      controller,
    );

    // 1. Focus Pause all while downloads are active
    apply([makeTask({ id: 'a1', state: 'downloading' }), makeTask({ id: 'q1', state: 'queued' })]);
    pauseBtn.focus();
    expect(fakeDoc.activeElement).toBe(pauseBtn);

    // 2. Tasks transition to paused -> Pause all becomes disabled, focus moves to Resume all
    apply([makeTask({ id: 'a1', state: 'paused' }), makeTask({ id: 'q1', state: 'paused' })]);
    expect(pauseBtn.disabled).toBe(true);
    expect(resumeBtn.disabled).toBe(false);
    expect(fakeDoc.activeElement).toBe(resumeBtn);

    // 3. Tasks transition back to downloading -> Resume all becomes disabled, focus moves to Pause all
    apply([makeTask({ id: 'a1', state: 'downloading' }), makeTask({ id: 'q1', state: 'queued' })]);
    expect(resumeBtn.disabled).toBe(true);
    expect(pauseBtn.disabled).toBe(false);
    expect(fakeDoc.activeElement).toBe(pauseBtn);

    // 4. Focus Cancel all, then all tasks become cancelled -> all bulk buttons disabled -> focus moves to toolbar
    cancelBtn.focus();
    apply([makeTask({ id: 'a1', state: 'cancelled' }), makeTask({ id: 'q1', state: 'cancelled' })]);
    expect(cancelBtn.disabled).toBe(true);
    expect(fakeDoc.activeElement).toBe(toolbar);

    controller.dispose();
  });

  it('verifies dashboard HTML and CSS expose accessible bulk controls and focus rings', () => {
    const html = fs.readFileSync(path.resolve(__dirname, '../src/dashboard/index.html'), 'utf8');
    const css = fs.readFileSync(path.resolve(__dirname, '../src/dashboard/style.css'), 'utf8');

    expect(html).toContain('id="bulk-actions-toolbar"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Queue bulk actions"');
    expect(html).toContain('id="btn-bulk-pause"');
    expect(html).toContain('id="btn-bulk-resume"');
    expect(html).toContain('id="btn-bulk-retry"');
    expect(html).toContain('id="btn-bulk-cancel"');
    expect(css).toContain('.toolbar-bulk-actions:focus-visible');
  });
});
