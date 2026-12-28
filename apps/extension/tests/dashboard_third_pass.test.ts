import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, NativeStatus } from '@viddock/shared';
import {
  DashboardController,
  completedClearConfirmation,
  countFinishedTasks,
  failedCancelledClearConfirmation,
  formatProgressLeft,
  formatProgressRight,
  isIndeterminateProgress,
  isPrivateNetworkHost,
  progressFillClass,
  sanitizePosterUrl,
  taskSnapshotSignature,
} from '../src/dashboard/index.ts';
import { SettingsController, companionInstallCommand } from '../src/settings/index.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/* ------------------------------------------------------------------ */
/* Minimal fake DOM (this repo has no jsdom dependency)               */
/* ------------------------------------------------------------------ */
type Listener = (event: Record<string, unknown>) => void;

class FakeElement {
  tagName: string;
  id = '';
  textContent = '';
  title = '';
  value = '';
  checked = false;
  disabled = false;
  placeholder = '';
  tabIndex = 0;
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  listeners = new Map<string, Listener[]>();
  private classes = new Set<string>();
  private inner = '';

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

  get innerHTML(): string {
    return this.inner;
  }

  set innerHTML(value: string) {
    this.inner = value;
    if (value === '') this.children.length = 0;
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
    if (name === 'class') this.className = String(value);
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || null;
    if (name === 'id') return this.id || null;
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, reference: FakeElement | null): FakeElement {
    child.parentElement = this;
    const idx = reference ? this.children.indexOf(reference) : -1;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    child.parentElement = null;
    return child;
  }

  remove(): void {
    this.parentElement?.removeChild(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) || [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: Record<string, unknown>): void {
    for (const listener of this.listeners.get(String(event.type)) || []) {
      listener({ currentTarget: this, target: this, ...event });
    }
  }

  click(): void {
    this.dispatchEvent({ type: 'click' });
  }

  focus(): void {
    fakeDocument.activeElement = this;
  }

  contains(node: FakeElement | null): boolean {
    let current: FakeElement | null = node;
    while (current) {
      if (current === this) return true;
      current = current.parentElement;
    }
    return false;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches: FakeElement[] = [];
    const visit = (element: FakeElement) => {
      for (const child of element.children) {
        if (matchesSelector(child, selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect(): { width: number; height: number; top: number; left: number } {
    return { width: 200, height: 24, top: 0, left: 0 };
  }
}

function matchesSelector(element: FakeElement, selector: string): boolean {
  const attributeMatch = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attributeMatch) {
    const value = element.getAttribute(attributeMatch[1]!);
    return attributeMatch[2] === undefined ? value !== null : value === attributeMatch[2];
  }
  if (selector.startsWith('#')) return element.id === selector.slice(1);
  if (selector.startsWith('.')) return element.classList.contains(selector.slice(1));
  return element.tagName.toLowerCase() === selector.toLowerCase();
}

class FakeDocument {
  elements = new Map<string, FakeElement>();
  body = new FakeElement('body');
  activeElement: FakeElement = this.body;
  scrollingElement = { scrollTop: 0 };
  segmentButtons: FakeElement[] = [];

  createElement(tag: string): FakeElement {
    return new FakeElement(tag);
  }

  getElementById(id: string): FakeElement | null {
    return this.elements.get(id) ?? null;
  }

  register(id: string, tag = 'div'): FakeElement {
    const element = new FakeElement(tag, id);
    this.elements.set(id, element);
    return element;
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector.includes('segment-btn')) return this.segmentButtons;
    return [];
  }

  querySelector(): null {
    return null;
  }

  addEventListener(): void {}
}

let fakeDocument: FakeDocument;
const fakeWindow = {
  scrollY: 0,
  scrollTo: vi.fn(),
  confirm: vi.fn(() => true),
  addEventListener: vi.fn(),
  dispatchEvent: vi.fn(),
};

beforeEach(() => {
  fakeDocument = new FakeDocument();
  (globalThis as unknown as { document: unknown }).document = fakeDocument;
  (globalThis as unknown as { window: unknown }).window = fakeWindow;
  fakeWindow.scrollY = 0;
  fakeWindow.scrollTo.mockClear();
  fakeWindow.confirm.mockReset();
  fakeWindow.confirm.mockReturnValue(true);
  setupChromeMock();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* Fixtures                                                           */
/* ------------------------------------------------------------------ */
function makeTask(over: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    title: 'Lecture recording',
    state: 'downloading',
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/master.m3u8',
    pageUrl: 'https://example.edu/watch',
    qualityLabel: '1080p',
    progress: {
      bytesDownloaded: 1000,
      totalBytes: 10000,
      bytesPerSec: 500,
      segmentsDone: 5,
      segmentsTotal: 10,
      percent: 42,
      elapsedMs: 5000,
      etaMs: 9000,
    },
    createdAt: 1_000,
    updatedAt: 2_000,
    ...over,
  };
}

function dashboardDom() {
  const container = fakeDocument.register('tasks-container');
  const emptyState = fakeDocument.register('dashboard-empty-state');
  emptyState.classList.add('hidden');
  fakeDocument.register('dashboard-empty-title', 'h2');
  fakeDocument.register('dashboard-empty-desc', 'p');
  fakeDocument.register('btn-clear-filters', 'button');
  fakeDocument.register('btn-clear-completed', 'button');
  fakeDocument.register('btn-clear-failed-cancelled', 'button');
  fakeDocument.register('dashboard-status');
  return { container, emptyState };
}

/* ------------------------------------------------------------------ */
describe('Dashboard third pass: snapshot signatures and focus survival', () => {
  it('builds a stable signature that changes only when visible data changes', () => {
    const task = makeTask();
    const same = makeTask();
    expect(taskSnapshotSignature(task)).toBe(taskSnapshotSignature(same));
    expect(taskSnapshotSignature(task)).not.toBe(
      taskSnapshotSignature(makeTask({ progress: { ...task.progress, percent: 43 } })),
    );
  });

  it('skips DOM rebuilds when the snapshot is unchanged and patches progress in place', () => {
    vi.useFakeTimers();
    dashboardDom();
    const controller = new DashboardController();
    const createSpy = vi.spyOn(controller as unknown as { createTaskCard: () => FakeElement }, 'createTaskCard');

    (controller as unknown as { applyTasks: (tasks: DownloadTask[], force?: boolean) => void }).applyTasks([
      makeTask(),
      makeTask({ id: 'task-2', title: 'Second recording', createdAt: 900 }),
    ]);
    expect(createSpy).toHaveBeenCalledTimes(2);

    // Identical snapshot: no extra DOM work at all.
    (controller as unknown as { applyTasks: (tasks: DownloadTask[], force?: boolean) => void }).applyTasks([
      makeTask(),
      makeTask({ id: 'task-2', title: 'Second recording', createdAt: 900 }),
    ]);
    expect(createSpy).toHaveBeenCalledTimes(2);

    // Progress-only update: patched in place, still no re-creation.
    (controller as unknown as { applyTasks: (tasks: DownloadTask[]) => void }).applyTasks([
      makeTask({ progress: { ...makeTask().progress, percent: 55, bytesDownloaded: 5500 } }),
      makeTask({ id: 'task-2', title: 'Second recording', createdAt: 900 }),
    ]);
    expect(createSpy).toHaveBeenCalledTimes(2);
    const { container } = dashboardDom();
    expect(container.querySelectorAll('.task-card').length).toBe(0); // detached DOM from prior render
  });

  it('keeps focus on the same Pause button across a progress poll and restores it after a rebuild', () => {
    vi.useFakeTimers();
    const { container } = dashboardDom();
    const controller = new DashboardController();
    const apply = (tasks: DownloadTask[]) =>
      (controller as unknown as { applyTasks: (tasks: DownloadTask[]) => void }).applyTasks(tasks);

    apply([makeTask(), makeTask({ id: 'task-2', title: 'Second', createdAt: 900 })]);
    const cards = container.querySelectorAll('.task-card');
    expect(cards.length).toBe(2);
    const pauseButton = cards[0]!.querySelector('.btn-pause')!;
    pauseButton.focus();
    expect(fakeDocument.activeElement).toBe(pauseButton);

    apply([
      makeTask({ progress: { ...makeTask().progress, percent: 60 } }),
      makeTask({ id: 'task-2', createdAt: 900 }),
    ]);

    // Same node survived, so focus never moved.
    expect(fakeDocument.activeElement).toBe(pauseButton);
    expect(container.querySelectorAll('.task-card')[0]).toBe(cards[0]);

    // Force a full rebuild by inserting a new task at the front of the sort.
    fakeWindow.scrollY = 240;
    apply([
      makeTask({ id: 'task-0', title: 'Newest', createdAt: 5_000 }),
      makeTask({ progress: { ...makeTask().progress, percent: 61 } }),
      makeTask({ id: 'task-2', createdAt: 900 }),
    ]);
    const rebuiltPause = container.querySelectorAll('.task-card')[1]!.querySelector('.btn-pause')!;
    expect(fakeDocument.activeElement).toBe(rebuiltPause);
    expect(fakeWindow.scrollTo).toHaveBeenCalledWith(0, 240);
    controller.dispose();
  });
});

describe('Dashboard third pass: truthful live progress', () => {
  it('renders live/unknown-total captures as indeterminate (no fake 0%)', () => {
    const live = makeTask({
      id: 'live-1',
      isLive: true,
      progress: {
        bytesDownloaded: 432_013_312,
        bytesPerSec: 2_202_009,
        segmentsDone: 0,
        segmentsTotal: 0,
        percent: 0,
        elapsedMs: 195_000,
      },
    });
    expect(isIndeterminateProgress(live)).toBe(true);
    expect(
      isIndeterminateProgress(makeTask({ state: 'failed', progress: { ...makeTask().progress, percent: 34 } })),
    ).toBe(false);

    const controller = new DashboardController();
    const card = (controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }).createTaskCard(
      live,
    );
    const track = card.querySelector('.progress-track')!;
    const left = card.querySelector('.task-progress-left')!;
    expect(track.getAttribute('aria-valuenow')).toBeNull();
    expect(track.getAttribute('aria-valuetext')).toContain('Live capture — 412.0 MB captured');
    expect(track.getAttribute('aria-label')).toContain('Live capture progress');
    expect(track.classList.contains('indeterminate')).toBe(true);
    expect(left.textContent).toContain('captured');
    expect(left.textContent).not.toContain('of 0 B');
  });

  it('keeps failed tasks truthful and determinate', () => {
    const failed = makeTask({
      state: 'failed',
      errorCode: 'HTTP_401',
      progress: { ...makeTask().progress, percent: 34, bytesPerSec: 0 },
    });
    const controller = new DashboardController();
    const card = (controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }).createTaskCard(
      failed,
    );
    const track = card.querySelector('.progress-track')!;
    expect(track.getAttribute('aria-valuenow')).toBe('34');
    expect(track.getAttribute('aria-valuetext')).toBe('Failed at 34%');
  });
});

describe('Dashboard third pass: non-destructive scoped clear finished', () => {
  function setup(tasks: DownloadTask[]) {
    vi.useFakeTimers();
    dashboardDom();
    const controller = new DashboardController();
    (controller as unknown as { tasks: DownloadTask[] }).tasks = tasks;
    (controller as unknown as { applyTasks: (tasks: DownloadTask[]) => void }).applyTasks(tasks);
    return controller;
  }

  it('clears only completed tasks after confirming the exact completed count', async () => {
    const tasks = [
      makeTask({ id: 'c1', state: 'completed' }),
      makeTask({ id: 'c2', state: 'completed' }),
      makeTask({ id: 'f1', state: 'failed' }),
      makeTask({ id: 'f2', state: 'failed' }),
      makeTask({ id: 'x1', state: 'cancelled' }),
      makeTask({ id: 'a1', state: 'downloading' }),
    ];
    expect(countFinishedTasks(tasks)).toEqual({ completed: 2, failed: 2, cancelled: 1 });
    expect(completedClearConfirmation(2)).toBe('Remove 2 completed downloads? This cannot be undone.');

    const controller = setup(tasks);
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true, data: { removed: 2 } });
    fakeWindow.confirm.mockReturnValue(false);
    await (controller as unknown as { clearCompletedDownloads: () => Promise<void> }).clearCompletedDownloads();
    expect(fakeWindow.confirm).toHaveBeenCalledWith('Remove 2 completed downloads? This cannot be undone.');
    expect(sendSpy).not.toHaveBeenCalled();

    fakeWindow.confirm.mockReturnValue(true);
    await (controller as unknown as { clearCompletedDownloads: () => Promise<void> }).clearCompletedDownloads();
    expect(sendSpy).toHaveBeenCalledWith({ type: 'clearFinished', scopes: ['completed'] });
    expect(sendSpy).not.toHaveBeenCalledWith({ type: 'clearCompleted' });
    // Failed/cancelled diagnostics survive the completed clear.
    expect((controller as unknown as { tasks: DownloadTask[] }).tasks.map((task) => task.id)).toEqual([
      'f1',
      'f2',
      'x1',
      'a1',
    ]);
    expect(fakeDocument.getElementById('dashboard-status')!.textContent).toBe('Removed 2 finished downloads.');

    // Secondary affordance offers the remaining failed/cancelled count.
    const secondary = fakeDocument.getElementById('btn-clear-failed-cancelled')!;
    expect(secondary.textContent).toBe('Clear failed & cancelled (3)');
    expect(secondary.classList.contains('hidden')).toBe(false);
    controller.dispose();
  });

  it('clears failed & cancelled only after an exact-count confirmation', async () => {
    const tasks = [
      makeTask({ id: 'c1', state: 'completed' }),
      makeTask({ id: 'f1', state: 'failed', errorCode: 'HTTP_401' }),
      makeTask({ id: 'f2', state: 'failed' }),
      makeTask({ id: 'x1', state: 'cancelled' }),
      makeTask({ id: 'a1', state: 'downloading' }),
    ];
    expect(failedCancelledClearConfirmation(2, 1)).toBe(
      'Remove 2 failed and 1 cancelled downloads? This cannot be undone.',
    );

    const controller = setup(tasks);
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true, data: { removed: 3 } });
    await (
      controller as unknown as { clearFailedCancelledDownloads: () => Promise<void> }
    ).clearFailedCancelledDownloads();
    expect(fakeWindow.confirm).toHaveBeenCalledWith(
      'Remove 2 failed and 1 cancelled downloads? This cannot be undone.',
    );
    expect(sendSpy).toHaveBeenCalledWith({ type: 'clearFinished', scopes: ['failed', 'cancelled'] });
    // Completed task and active download are untouched.
    expect((controller as unknown as { tasks: DownloadTask[] }).tasks.map((task) => task.id)).toEqual(['c1', 'a1']);
    expect(fakeDocument.getElementById('dashboard-status')!.textContent).toBe('Removed 3 finished downloads.');
    controller.dispose();
  });

  it('hides the secondary clear button when there is nothing failed or cancelled', () => {
    const controller = setup([makeTask({ id: 'c1', state: 'completed' }), makeTask({ id: 'a1' })]);
    const secondary = fakeDocument.getElementById('btn-clear-failed-cancelled')!;
    expect(secondary.classList.contains('hidden')).toBe(true);
    expect(fakeDocument.getElementById('btn-clear-completed')!.disabled).toBe(false);
    controller.dispose();
  });
});

describe('Dashboard third pass: first-party poster privacy gate', () => {
  const render = (posterUrl: unknown, over: Partial<DownloadTask> = {}) => {
    const controller = new DashboardController();
    const task = makeTask({
      pageUrl: 'https://example.edu/watch',
      sourceUrl: 'https://cdn.example.edu/master.m3u8',
      ...over,
    }) as DownloadTask & { posterUrl?: unknown };
    task.posterUrl = posterUrl;
    return (controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }).createTaskCard(task);
  };

  it('renders a same-host https poster', () => {
    const card = render('https://example.edu/poster.jpg');
    const img = card.querySelector('img');
    expect(img).not.toBeNull();
    expect((img as unknown as { src?: string }).src).toBe('https://example.edu/poster.jpg');
    expect(card.querySelector('.task-thumbnail-fallback')).toBeNull();
  });

  it('rejects cross-origin, credential-bearing, private-host and non-http(s) posters', () => {
    const hostile = [
      'https://evil.example/poster.jpg', // cross-origin
      'https://user:pass@example.edu/poster.jpg', // credentials
      'https://localhost/poster.jpg', // loopback name
      'https://127.0.0.1/poster.jpg', // loopback IP
      'https://192.168.1.10/poster.jpg', // private
      'https://10.0.0.5/poster.jpg', // private
      'https://[::1]/poster.jpg', // IPv6 loopback
      'https://169.254.1.1/poster.jpg', // link-local
      'data:image/png;base64,AAAA', // non-network scheme
      'file:///tmp/poster.png', // file scheme
      'javascript:alert(1)', // script scheme
      'not a url',
    ];
    for (const poster of hostile) {
      const card = render(poster);
      expect(card.querySelector('img'), poster).toBeNull();
      expect(card.querySelector('.task-thumbnail-fallback'), poster).not.toBeNull();
    }
  });

  it('allows http posters only when the task page is http and same-host', () => {
    const blocked = render('http://example.edu/poster.jpg'); // page is https
    expect(blocked.querySelector('img')).toBeNull();
    expect(blocked.querySelector('.task-thumbnail-fallback')).not.toBeNull();

    const allowed = render('http://example.edu/poster.jpg', {
      pageUrl: 'http://example.edu/watch',
      sourceUrl: 'http://example.edu/master.m3u8',
    });
    expect((allowed.querySelector('img') as unknown as { src?: string }).src).toBe('http://example.edu/poster.jpg');
  });

  it('treats private/loopback/link-local hostnames as unsafe', () => {
    for (const host of [
      'localhost',
      'foo.localhost',
      'printer.local',
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '169.254.0.1',
      '224.0.0.1',
      '::1',
      'fe80::1',
      'fd00::1',
    ]) {
      expect(isPrivateNetworkHost(host), host).toBe(true);
    }
    for (const host of ['example.edu', 'cdn.example.edu', '172.32.0.1', '8.8.8.8']) {
      expect(isPrivateNetworkHost(host), host).toBe(false);
    }
    expect(
      sanitizePosterUrl('https://example.edu/p.jpg', 'https://example.edu/watch', 'https://example.edu/m.m3u8'),
    ).toBe('https://example.edu/p.jpg');
    expect(
      sanitizePosterUrl(
        'https://static.example.edu/p.jpg',
        'https://example.edu/watch',
        'https://cdn.example.edu/m.m3u8',
      ),
    ).toBeNull();
  });
});

describe('Dashboard third pass: re-download, accessible names, empty states', () => {
  it('sends a local redownload message from completed tasks and shows busy state', async () => {
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true, data: { taskId: 'new' } });
    const controller = new DashboardController();
    const completed = makeTask({ id: 'done-1', state: 'completed', outputPath: '/tmp/lecture.mp4' });
    const card = (controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }).createTaskCard(
      completed,
    );
    const button = card.querySelector('.btn-redownload')!;
    expect(button.getAttribute('aria-label')).toBe('Download again: Lecture recording');
    button.dispatchEvent({ type: 'click' });
    await Promise.resolve();
    await Promise.resolve();
    expect(sendSpy).toHaveBeenCalledWith({ type: 'redownload', taskId: 'done-1' });
    expect(button.textContent).toBe('Download again');
  });

  it('disables Retry and Start Now buttons while in-flight, emits one taskAction, and re-enables on settlement', async () => {
    const controller = new DashboardController();
    const createCard = (task: DownloadTask) =>
      (controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }).createTaskCard(task);

    // Retry button (resolves)
    let resolveRetry!: (value: unknown) => void;
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve;
        }),
    );

    const failedCard = createCard(makeTask({ id: 'fail-1', state: 'failed' }));
    const retryBtn = failedCard.querySelector('.btn-retry')!;
    expect(retryBtn.disabled).toBe(false);

    retryBtn.click();
    retryBtn.click();
    expect(retryBtn.disabled).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith({ type: 'taskAction', taskId: 'fail-1', action: 'retry' });

    resolveRetry({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(retryBtn.disabled).toBe(false);

    // Subsequent click after settlement sends again
    retryBtn.click();
    expect(sendSpy).toHaveBeenCalledTimes(2);
    resolveRetry({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(retryBtn.disabled).toBe(false);

    // Start Now button (rejects and still re-enables)
    sendSpy.mockClear();
    let rejectStart!: (reason?: unknown) => void;
    sendSpy.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectStart = reject;
        }),
    );

    const queuedCard = createCard(makeTask({ id: 'queued-1', state: 'queued' }));
    const startBtn = queuedCard.querySelector('.btn-start')!;
    expect(startBtn.disabled).toBe(false);

    startBtn.click();
    startBtn.click();
    expect(startBtn.disabled).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith({ type: 'taskAction', taskId: 'queued-1', action: 'force-start' });

    rejectStart(new Error('Background unavailable'));
    await Promise.resolve();
    await Promise.resolve();
    expect(startBtn.disabled).toBe(false);
    controller.dispose();
  });

  it('includes the task title in repeated action accessible names', () => {
    const controller = new DashboardController();
    const card = (controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }).createTaskCard(
      makeTask({ title: 'Distributed Consensus' }),
    );
    expect(card.querySelector('.btn-pause')!.getAttribute('aria-label')).toBe('Pause download: Distributed Consensus');
    expect(card.querySelector('.btn-cancel')!.getAttribute('aria-label')).toBe(
      'Cancel download: Distributed Consensus',
    );

    const completedCard = (
      controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }
    ).createTaskCard(makeTask({ state: 'completed', outputPath: '/tmp/a.mp4' }));
    expect(completedCard.querySelector('.btn-remove')!.getAttribute('aria-label')).toBe(
      'Remove download: Lecture recording',
    );
  });

  it('shows a search-specific empty state with a clear action', () => {
    const { container, emptyState } = dashboardDom();
    const controller = new DashboardController();
    (controller as unknown as { tasks: DownloadTask[] }).tasks = [makeTask()];
    (controller as unknown as { searchQuery: string }).searchQuery = 'zzzz-no-match';
    const apply = (controller as unknown as { applyTasks: (tasks: DownloadTask[]) => void }).applyTasks.bind(
      controller as unknown,
    );
    apply([makeTask()]);
    expect(container.querySelectorAll('.task-card').length).toBe(0);
    expect(emptyState.classList.contains('hidden')).toBe(false);
    expect(fakeDocument.getElementById('dashboard-empty-title')!.textContent).toBe(
      'No downloads match your search or filter',
    );
    expect(fakeDocument.getElementById('btn-clear-filters')!.classList.contains('hidden')).toBe(false);
    controller.dispose();
  });

  it('locks the responsive/overflow CSS hooks that jsdom cannot measure', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../src/dashboard/style.css'), 'utf8');
    expect(css).toMatch(/\.task-info\s*{[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.task-title\s*{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.task-title\s*{[^}]*-webkit-line-clamp:\s*2/);
    expect(css).toMatch(/\.task-header\s*{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.dashboard-header\s*{[^}]*flex-wrap:\s*wrap/);
    expect(css).toContain('.progress-track.indeterminate');
    expect(css).toContain('@media (max-width: 720px)');
  });
});

/* ------------------------------------------------------------------ */
describe('Settings third pass: debounce, platform copy, ARIA radiogroup', () => {
  function settingsDom() {
    const template = fakeDocument.register('filename-template-input', 'input');
    fakeDocument.register('template-preview-text');
    fakeDocument.register('companion-install-cmd');
    fakeDocument.register('companion-platform-text');
    fakeDocument.register('diag-extension-id');
    fakeDocument.register('companion-help-ext-id');
    fakeDocument.register('diag-host-version');
    fakeDocument.register('diag-output-dir');
    fakeDocument.register('diag-ffmpeg');
    fakeDocument.register('diag-ffprobe');
    fakeDocument.register('companion-badge');
    fakeDocument.register('companion-status-text');
    fakeDocument.register('companion-help-box');
    fakeDocument.register('ffmpeg-warning-banner');
    fakeDocument.register('pref-output-dir', 'input');
    fakeDocument.register('btn-clear-cache', 'button');
    fakeDocument.register('diag-cache-size');
    return { template };
  }

  it('debounces filename-template persistence to one write per settled edit', () => {
    vi.useFakeTimers();
    settingsDom();
    const controller = new SettingsController();
    const saveSpy = vi
      .spyOn(controller as unknown as { savePartialSettings: () => Promise<void> }, 'savePartialSettings')
      .mockResolvedValue(undefined);
    const queue = (value: string) =>
      (controller as unknown as { queueTemplateSave: (value: string) => void }).queueTemplateSave(value);

    queue('{title}-a');
    queue('{title}-ab');
    queue('{title}-abc');
    vi.advanceTimersByTime(399);
    expect(saveSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).toHaveBeenCalledWith({ filenameTemplate: '{title}-abc' });

    queue('{title}-flush');
    (controller as unknown as { flushTemplateSave: () => void }).flushTemplateSave();
    expect(saveSpy).toHaveBeenCalledTimes(2);
  });

  it('builds platform-appropriate companion install commands', () => {
    expect(companionInstallCommand('windows', 'abcdefghijklmnopabcdefghijklmnop')).toBe(
      'node scripts/install-host.mjs --extension-id abcdefghijklmnopabcdefghijklmnop',
    );
    expect(companionInstallCommand('macos', 'abcdefghijklmnopabcdefghijklmnop')).toBe(
      './scripts/install-macos.sh abcdefghijklmnopabcdefghijklmnop',
    );
  });

  it('renders Windows install copy when the host reports win32', () => {
    settingsDom();
    (chrome.runtime as unknown as { id: string }).id = 'abcdefghijklmnopabcdefghijklmnop';
    const controller = new SettingsController();
    controller.renderNativeStatus({
      connected: false,
      error: 'host missing',
      platform: 'win32',
      defaultOutputDir: 'C:\\Users\\jake\\Downloads',
    } as NativeStatus);
    expect(fakeDocument.getElementById('companion-install-cmd')!.textContent).toBe(
      'node scripts/install-host.mjs --extension-id abcdefghijklmnopabcdefghijklmnop',
    );
    expect(fakeDocument.getElementById('companion-platform-text')!.textContent).toBe('Windows');
    expect(fakeDocument.getElementById('pref-output-dir')!.placeholder).toBe('C:\\Users\\jake\\Downloads');
  });

  it('keeps the documented macOS command for darwin hosts', () => {
    settingsDom();
    (chrome.runtime as unknown as { id: string }).id = 'abcdefghijklmnopabcdefghijklmnop';
    const controller = new SettingsController();
    controller.renderNativeStatus({ connected: true, platform: 'darwin', version: '1.0.0' } as NativeStatus);
    expect(fakeDocument.getElementById('companion-install-cmd')!.textContent).toBe(
      './scripts/install-macos.sh abcdefghijklmnopabcdefghijklmnop',
    );
    expect(fakeDocument.getElementById('companion-platform-text')!.textContent).toBe('macOS');
  });

  it('applies roving tabindex to the theme radiogroup', () => {
    settingsDom();
    const buttons = ['system', 'light', 'dark'].map((theme) => {
      const button = new FakeElement('button');
      button.setAttribute('data-theme', theme);
      return button;
    });
    fakeDocument.segmentButtons = buttons;
    const controller = new SettingsController();
    (controller as unknown as { applyTheme: (theme: 'system' | 'light' | 'dark') => void }).applyTheme('dark');
    expect(buttons.map((button) => button.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, -1, 0]);
  });

  it('updates settings markup to neutral, correctly-scoped copy', () => {
    const html = fs.readFileSync(path.resolve(__dirname, '../src/settings/index.html'), 'utf8');
    expect(html).toContain('Follow your system appearance');
    expect(html).toContain('Show system notifications');
    expect(html).not.toContain('Follow macOS system appearance');
    expect(html).not.toContain('aria-label="Use Chrome for direct files"');
    expect(html).toContain('Companion download folder for HLS/DASH/Mediasite captures');
    expect(html).toContain('Applied to companion downloads');
  });
});

describe('Dashboard: stage-aware progress, non-active bars, and warning banners', () => {
  it('updates taskSnapshotSignature when progress.stage or task.warnings changes', () => {
    const base = makeTask({ progress: { ...makeTask().progress, stage: 'Downloading' } });
    const processing = makeTask({ progress: { ...makeTask().progress, stage: 'Processing' } });
    const withWarning = makeTask({
      progress: { ...makeTask().progress, stage: 'Downloading' },
      warnings: ['Saved as MKV: codec incompatible with MP4'],
    });

    expect(taskSnapshotSignature(base)).not.toBe(taskSnapshotSignature(processing));
    expect(taskSnapshotSignature(base)).not.toBe(taskSnapshotSignature(withWarning));
  });

  it('shows stage and segment counts in progressLeftText and omits "of 0 B" when totals are missing or zero', () => {
    const vodUnknownTotal = makeTask({
      outputBytes: undefined,
      progress: {
        bytesDownloaded: 2_097_152,
        totalBytes: undefined,
        bytesPerSec: 1_048_576,
        segmentsDone: 4,
        segmentsTotal: 10,
        percent: 34,
        stage: 'Downloading',
        elapsedMs: 4_000,
      },
    });
    const left = formatProgressLeft(vodUnknownTotal);
    expect(left).toContain('Downloading');
    expect(left).toContain('34%');
    expect(left).toContain('2.0 MB');
    expect(left).toContain('4 / 10 segments');
    expect(left).not.toContain('of 0 B');

    const zeroTotals = makeTask({
      state: 'processing',
      outputBytes: 0,
      progress: {
        bytesDownloaded: 1024,
        totalBytes: 0,
        bytesPerSec: 0,
        segmentsDone: 1,
        segmentsTotal: 1,
        percent: 50,
        stage: 'Processing',
        elapsedMs: 10_000,
      },
    });
    expect(formatProgressLeft(zeroTotals)).toBe('Processing • 50% • 1.0 KB');
    expect(formatProgressRight(zeroTotals)).toBe('00:10 elapsed');
  });

  it('renders an indeterminate bar with stage aria-valuetext during processing/verifying when duration is unknown', () => {
    const processingUnknown = makeTask({
      state: 'processing',
      progress: {
        bytesDownloaded: 5_242_880,
        totalBytes: 5_242_880,
        bytesPerSec: 0,
        segmentsDone: 1,
        segmentsTotal: 1,
        percent: 0,
        stage: 'Processing',
        elapsedMs: 12_000,
      },
    });
    expect(isIndeterminateProgress(processingUnknown)).toBe(true);

    const controller = new DashboardController();
    const card = (controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }).createTaskCard(
      processingUnknown,
    );
    const track = card.querySelector('.progress-track')!;
    expect(track.classList.contains('indeterminate')).toBe(true);
    expect(track.getAttribute('aria-valuenow')).toBeNull();
    expect(track.getAttribute('aria-valuetext')).toBe('Processing');

    const verifyingUnknown = makeTask({
      state: 'verifying',
      progress: { ...processingUnknown.progress, stage: 'Verifying' },
    });
    const verifyCard = (
      controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }
    ).createTaskCard(verifyingUnknown);
    expect(verifyCard.querySelector('.progress-track')!.getAttribute('aria-valuetext')).toBe('Verifying');
  });

  it('applies non-active fill classes for paused, queued, and cancelled tasks and excludes them from CSS shimmer', () => {
    const controller = new DashboardController();
    for (const state of ['paused', 'queued', 'cancelled'] as const) {
      const task = makeTask({ state });
      expect(progressFillClass(task, false)).toContain(state);
      const card = (controller as unknown as { createTaskCard: (task: DownloadTask) => FakeElement }).createTaskCard(
        task,
      );
      const fill = card.querySelector('.progress-fill')!;
      expect(fill.classList.contains(state)).toBe(true);
    }

    const componentsCss = fs.readFileSync(path.resolve(__dirname, '../src/styles/components.css'), 'utf8');
    expect(componentsCss).toContain(
      '.progress-fill:not(.success):not(.failed):not(.paused):not(.queued):not(.cancelled)',
    );
  });

  it('renders .task-warning-banner on initial render and patches it in place without losing focus', () => {
    vi.useFakeTimers();
    const { container } = dashboardDom();
    const controller = new DashboardController();
    const apply = (tasks: DownloadTask[]) =>
      (controller as unknown as { applyTasks: (tasks: DownloadTask[]) => void }).applyTasks(tasks);

    // Initial render with no warnings
    apply([makeTask({ id: 'w1', state: 'downloading', warnings: undefined })]);
    const card = container.querySelector('.task-card')!;
    expect(card.querySelector('.task-warning-banner')).toBeNull();

    const pauseBtn = card.querySelector('.btn-pause')!;
    pauseBtn.focus();

    // In-place update adds two warnings (subtitle + container)
    apply([
      makeTask({
        id: 'w1',
        state: 'downloading',
        warnings: ['Subtitle "English" could not be downloaded', 'Saved as MKV: codec fallback'],
      }),
    ]);

    expect(container.querySelector('.task-card')).toBe(card);
    expect(fakeDocument.activeElement).toBe(pauseBtn);

    const banner = card.querySelector('.task-warning-banner')!;
    expect(banner).not.toBeNull();
    const items = banner.querySelectorAll('li').map((li) => li.textContent);
    expect(items).toEqual(['Subtitle "English" could not be downloaded', 'Saved as MKV: codec fallback']);

    // Warning banner remains visible on completed card
    apply([
      makeTask({
        id: 'w1',
        state: 'completed',
        warnings: ['Subtitle "English" could not be downloaded', 'Saved as MKV: codec fallback'],
      }),
    ]);
    const completedCard = container.querySelector('.task-card')!;
    const completedBanner = completedCard.querySelector('.task-warning-banner')!;
    expect(completedBanner).not.toBeNull();
    expect(completedBanner.querySelectorAll('li').map((li) => li.textContent)).toEqual([
      'Subtitle "English" could not be downloaded',
      'Saved as MKV: codec fallback',
    ]);
    controller.dispose();
  });
});
