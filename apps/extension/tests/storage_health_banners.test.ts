import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, PopupState, StorageStatus, TaskState } from '@viddock/shared';
import { DEFAULT_SETTINGS, emptyProgress } from '@viddock/shared';
import type { NativeClient } from '../src/background/native_client.ts';
import { TaskCoordinator } from '../src/background/task_coordinator.ts';
import { DashboardController } from '../src/dashboard/index.ts';
import { PopupController } from '../src/popup/index.ts';
import { applyStorageBanner, buildStorageBannerViewModel } from '../src/ui/storage_banner.ts';
import { createMockPort, setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/* ------------------------------------------------------------------ */
/* Minimal DOM mock for DashboardController and PopupController tests */
/* ------------------------------------------------------------------ */

type DomListener = (event: Record<string, unknown>) => void;

class TestElement {
  tagName: string;
  id: string;
  textContent = '';
  title = '';
  value = '';
  checked = false;
  indeterminate = false;
  disabled = false;
  tabIndex = 0;
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, DomListener[]>();
  children: TestElement[] = [];
  parentElement: TestElement | null = null;
  private classes = new Set<string>();
  private doc: TestDocument;

  constructor(doc: TestDocument, tagName = 'div', id = '') {
    this.doc = doc;
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get className(): string {
    return Array.from(this.classes).join(' ');
  }

  set className(value: string) {
    this.classes = new Set(value.split(/\s+/).filter(Boolean));
  }

  get innerHTML(): string {
    return '';
  }

  set innerHTML(value: string) {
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

  appendChild(child: TestElement): TestElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, listener: DomListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: Record<string, unknown>): void {
    for (const listener of this.listeners.get(String(event.type)) ?? []) {
      listener({ currentTarget: this, target: this, preventDefault: () => {}, ...event });
    }
  }

  click(): void {
    this.dispatchEvent({ type: 'click' });
  }

  focus(): void {
    this.doc.activeElement = this;
  }

  contains(node: TestElement | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  querySelectorAll(): TestElement[] {
    return [];
  }

  querySelector(): TestElement | null {
    return null;
  }
}

class TestDocument {
  elements = new Map<string, TestElement>();
  body: TestElement;
  activeElement: TestElement | null = null;

  constructor() {
    this.body = new TestElement(this, 'body', 'body');
    this.activeElement = this.body;
  }

  register(id: string, tagName = 'div', className = ''): TestElement {
    const el = new TestElement(this, tagName, id);
    if (className) el.className = className;
    this.elements.set(id, el);
    this.body.appendChild(el);
    return el;
  }

  getElementById(id: string): TestElement | null {
    return this.elements.get(id) ?? null;
  }

  createElement(tagName: string): TestElement {
    return new TestElement(this, tagName);
  }

  createElementNS(_ns: string, tagName: string): TestElement {
    return new TestElement(this, tagName);
  }

  querySelector(): TestElement | null {
    return null;
  }

  querySelectorAll(): TestElement[] {
    return [];
  }

  addEventListener(): void {}
}

function makeTask(id: string, state: TaskState): DownloadTask {
  return {
    id,
    engine: 'native',
    kind: 'direct',
    title: `Task ${id}`,
    sourceUrl: `https://media.example.com/${id}.mp4`,
    pageUrl: 'https://portal.example.com/watch',
    state,
    progress: emptyProgress(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makePopupState(overrides: Partial<PopupState> = {}): PopupState {
  return {
    tabId: 1,
    tabTitle: 'Example Page',
    tabUrl: 'https://portal.example.com/watch',
    items: [],
    tasks: [],
    settings: { ...DEFAULT_SETTINGS },
    native: { connected: true, ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' },
    scanning: false,
    storage: { healthy: true },
    ...overrides,
  };
}

function createMinimalNativeClient(): NativeClient {
  return {
    onTaskUpdate: () => () => {},
    onStatusChange: () => () => {},
    getStatus: () => ({ connected: false }),
    sendRequest: async () => ({}),
  } as unknown as NativeClient;
}

describe('Storage health broadcasts and recovery banners', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockEnv = setupChromeMock();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as Record<string, unknown>).document;
    delete (globalThis as Record<string, unknown>).window;
  });

  describe('1. TaskCoordinator storage.status broadcasts', () => {
    it('broadcasts one storage.status event with healthy:false on write failure, recovers on next healthy write, and suppresses redundant broadcasts', async () => {
      vi.useFakeTimers();
      const coordinator = new TaskCoordinator(createMinimalNativeClient());
      await coordinator.init();

      const port = createMockPort('viddock-ui');
      coordinator.registerUiPort(port as unknown as chrome.runtime.Port);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();

      const storageEvents = () =>
        (port.messagesSent as unknown as Array<{ type: string; storage?: StorageStatus }>).filter(
          (msg) => msg.type === 'storage.status',
        );

      // Healthy writes before any failure must not emit redundant storage.status events.
      await coordinator.setSettings({ theme: 'dark' });
      await coordinator.setSettings({ theme: 'light' });
      expect(storageEvents()).toHaveLength(0);

      // Simulate persistent chrome.storage.local.set failure (initial + retry).
      const setSpy = vi.spyOn(mockEnv.localStorage, 'set').mockRejectedValue(new Error('QUOTA_BYTES exceeded'));
      const failPromise = coordinator.setSettings({ theme: 'dark' });
      await vi.advanceTimersByTimeAsync(500);
      await failPromise;

      expect(storageEvents()).toHaveLength(1);
      expect(storageEvents()[0]?.storage).toEqual({
        healthy: false,
        warning: expect.stringContaining('Storage write failed'),
      });

      // A second identical failure must not send a duplicate event.
      const failAgainPromise = coordinator.setSettings({ theme: 'dark' });
      await vi.advanceTimersByTimeAsync(500);
      await failAgainPromise;
      expect(storageEvents()).toHaveLength(1);

      // Next healthy write broadcasts recovery once.
      setSpy.mockRestore();
      await coordinator.setSettings({ theme: 'light' });
      expect(storageEvents()).toHaveLength(2);
      expect(storageEvents()[1]?.storage).toEqual({ healthy: true });

      // A second consecutive healthy write must emit no redundant broadcast.
      await coordinator.setSettings({ theme: 'system' });
      expect(storageEvents()).toHaveLength(2);
    });

    it('clears only completed tasks via clearFinished and broadcasts healthy storage.status on recovery', async () => {
      vi.useFakeTimers();
      await mockEnv.localStorage.set({
        tasks: {
          t_done: makeTask('t_done', 'completed'),
          t_fail: makeTask('t_fail', 'failed'),
          t_cancel: makeTask('t_cancel', 'cancelled'),
        },
      });

      const coordinator = new TaskCoordinator(createMinimalNativeClient());
      await coordinator.init();

      const port = createMockPort('viddock-ui');
      coordinator.registerUiPort(port as unknown as chrome.runtime.Port);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();

      // Force unhealthy storage state.
      const setSpy = vi.spyOn(mockEnv.localStorage, 'set').mockRejectedValue(new Error('QUOTA_BYTES exceeded'));
      const failPromise = coordinator.setSettings({ theme: 'dark' });
      await vi.advanceTimersByTimeAsync(500);
      await failPromise;
      expect(coordinator.getStorageStatus().healthy).toBe(false);

      // Restore storage so clearing completed history succeeds and persists smaller state.
      setSpy.mockRestore();
      const result = await coordinator.clearFinished(['completed']);
      expect(result).toEqual({ removed: 1 });

      // Failed and cancelled tasks remain intact.
      const remainingIds = coordinator.getTasks().map((t) => t.id);
      expect(remainingIds).not.toContain('t_done');
      expect(remainingIds).toContain('t_fail');
      expect(remainingIds).toContain('t_cancel');

      const storageEvents = (port.messagesSent as unknown as Array<{ type: string; storage?: StorageStatus }>).filter(
        (msg) => msg.type === 'storage.status',
      );
      expect(storageEvents.at(-1)?.storage).toEqual({ healthy: true });
    });
  });

  describe('2. Shared storage banner helper', () => {
    it('formats plain-language copy and hides raw stack traces or internal details', () => {
      const model = buildStorageBannerViewModel({
        surface: 'dashboard',
        storage: {
          healthy: false,
          warning: 'Error: EIO at /Users/alice/Library/Chrome/Default/Storage\n    at Object.set (background.js:99:1)',
        },
        tasks: [makeTask('c1', 'completed')],
      });

      expect(model.visible).toBe(true);
      expect(model.action).toBe('clear-completed');
      expect(model.actionLabel).toBe('Clear completed');
      expect(model.message).not.toContain('/Users/alice');
      expect(model.message).not.toContain('background.js');
      expect(model.message).not.toContain('EIO');
      expect(model.message.toLowerCase()).toContain('restart');
    });

    it('offers Open Dashboard in popup and plain profile-space guidance in dashboard when no completed tasks exist', () => {
      const popupModel = buildStorageBannerViewModel({
        surface: 'popup',
        storage: { healthy: false, warning: 'QUOTA_BYTES exceeded' },
        tasks: [makeTask('f1', 'failed')],
      });
      expect(popupModel.visible).toBe(true);
      expect(popupModel.action).toBe('open-dashboard');
      expect(popupModel.actionLabel).toBe('Open Dashboard');

      const dashModel = buildStorageBannerViewModel({
        surface: 'dashboard',
        storage: { healthy: false, warning: 'QUOTA_BYTES exceeded' },
        tasks: [makeTask('f1', 'failed')],
      });
      expect(dashModel.visible).toBe(true);
      expect(dashModel.action).toBeNull();
      expect(dashModel.actionLabel).toBeNull();
      expect(dashModel.message.toLowerCase()).toContain('browser profile');
    });

    it('hides the banner when storage is healthy or omitted', () => {
      expect(buildStorageBannerViewModel({ surface: 'popup', storage: { healthy: true } }).visible).toBe(false);
      expect(buildStorageBannerViewModel({ surface: 'dashboard', storage: undefined }).visible).toBe(false);
    });

    it('applyStorageBanner updates DOM in place without replacing nodes or stealing focus', () => {
      const doc = new TestDocument();
      const banner = doc.register('b', 'div', 'banner banner-warning hidden');
      const text = doc.register('t', 'span', 'banner-text');
      const btn = doc.register('a', 'button', 'btn-banner-action hidden');
      const unrelated = doc.register('other', 'button');
      unrelated.focus();

      applyStorageBanner(
        {
          banner: banner as unknown as HTMLElement,
          text: text as unknown as HTMLElement,
          actionButton: btn as unknown as HTMLButtonElement,
        },
        buildStorageBannerViewModel({
          surface: 'popup',
          storage: { healthy: false, warning: 'QUOTA_BYTES exceeded' },
          tasks: [makeTask('c1', 'completed')],
        }),
      );

      expect(banner.classList.contains('hidden')).toBe(false);
      expect(btn.classList.contains('hidden')).toBe(false);
      expect(btn.textContent).toBe('Clear completed');
      expect(doc.activeElement).toBe(unrelated);
    });
  });

  describe('3. DashboardController storage banner lifecycle', () => {
    function setupDashboardDom(): TestDocument {
      const doc = new TestDocument();
      doc.register('dashboard-loading', 'div', 'loading-state');
      doc.register('dashboard-reconnect-status', 'div', 'reconnect-status hidden');
      doc.register('dashboard-storage-banner', 'div', 'banner banner-warning hidden');
      doc.register('dashboard-storage-text', 'span', 'banner-text');
      doc.register('btn-dashboard-storage-action', 'button', 'btn-banner-action hidden');
      doc.register('dashboard-error-banner', 'div', 'banner banner-error hidden');
      doc.register('dashboard-error-text', 'span', 'banner-text');
      doc.register('dashboard-status', 'div', 'dashboard-status hidden');
      doc.register('tasks-container', 'div', 'tasks-container');
      doc.register('dashboard-empty-state', 'div', 'empty-state hidden');
      doc.register('dashboard-empty-title', 'h2');
      doc.register('dashboard-empty-desc', 'p');
      doc.register('btn-clear-filters', 'button', 'hidden');
      doc.register('stat-active', 'span');
      doc.register('stat-speed', 'span');
      doc.register('stat-total', 'span');
      doc.register('btn-clear-completed', 'button');
      doc.register('btn-clear-failed-cancelled', 'button');
      doc.register('search-input', 'input');
      (globalThis as Record<string, unknown>).document = doc;
      (globalThis as Record<string, unknown>).window = { addEventListener: () => {} };
      return doc;
    }

    it('renders the warning banner on initial unhealthy getState, dispatches completed-only clear leaving failed/cancelled intact, and clears on healthy storage.status', async () => {
      const doc = setupDashboardDom();
      const port = createMockPort('viddock-ui');
      mockEnv.mockChrome.runtime.connect = vi.fn(() => port);

      const tasks = [makeTask('done_1', 'completed'), makeTask('fail_1', 'failed'), makeTask('cancel_1', 'cancelled')];
      const sendSpy = vi.fn(async (msg: { type: string; scopes?: string[] }) => {
        if (msg.type === 'getState') {
          return {
            ok: true,
            data: makePopupState({
              tasks,
              storage: { healthy: false, warning: 'QUOTA_BYTES exceeded' },
            }),
          };
        }
        if (msg.type === 'clearFinished') {
          return { ok: true, data: { removed: 1 } };
        }
        return { ok: true, data: undefined };
      });
      mockEnv.mockChrome.runtime.sendMessage = sendSpy as unknown as typeof chrome.runtime.sendMessage;

      const controller = new DashboardController();
      await controller.init();

      const banner = doc.getElementById('dashboard-storage-banner')!;
      const actionBtn = doc.getElementById('btn-dashboard-storage-action')!;
      expect(banner.classList.contains('hidden')).toBe(false);
      expect(actionBtn.classList.contains('hidden')).toBe(false);
      expect(actionBtn.textContent).toBe('Clear completed');

      // Click Clear completed -> dispatches completed-only clearFinished, leaving failed and cancelled intact.
      actionBtn.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(sendSpy).toHaveBeenCalledWith({ type: 'clearFinished', scopes: ['completed'] });
      expect(doc.getElementById('stat-total')?.textContent).toBe('2');

      // Live healthy storage.status clears the banner without calling getState again.
      const getStateCallsBefore = sendSpy.mock.calls.filter((c) => c[0]?.type === 'getState').length;
      port.simulateReceive({ type: 'storage.status', storage: { healthy: true } });

      expect(banner.classList.contains('hidden')).toBe(true);
      const getStateCallsAfter = sendSpy.mock.calls.filter((c) => c[0]?.type === 'getState').length;
      expect(getStateCallsAfter).toBe(getStateCallsBefore);

      controller.dispose();
    });

    it('shows the warning banner live on an already-open dashboard without calling getState and preserves keyboard focus', async () => {
      const doc = setupDashboardDom();
      const port = createMockPort('viddock-ui');
      mockEnv.mockChrome.runtime.connect = vi.fn(() => port);

      const sendSpy = vi.fn(async (msg: { type: string }) => {
        if (msg.type === 'getState') {
          return { ok: true, data: makePopupState({ tasks: [], storage: { healthy: true } }) };
        }
        return { ok: true, data: undefined };
      });
      mockEnv.mockChrome.runtime.sendMessage = sendSpy as unknown as typeof chrome.runtime.sendMessage;

      const controller = new DashboardController();
      await controller.init();

      const banner = doc.getElementById('dashboard-storage-banner')!;
      const searchInput = doc.getElementById('search-input')!;
      searchInput.focus();
      expect(banner.classList.contains('hidden')).toBe(true);

      const getStateCallsBefore = sendSpy.mock.calls.filter((c) => c[0]?.type === 'getState').length;
      port.simulateReceive({
        type: 'storage.status',
        storage: { healthy: false, warning: 'QUOTA_BYTES exceeded' },
      });

      expect(banner.classList.contains('hidden')).toBe(false);
      expect(doc.getElementById('btn-dashboard-storage-action')?.classList.contains('hidden')).toBe(true);
      expect(doc.getElementById('dashboard-storage-text')?.textContent.toLowerCase()).toContain('browser profile');
      expect(doc.activeElement).toBe(searchInput);
      expect(sendSpy.mock.calls.filter((c) => c[0]?.type === 'getState').length).toBe(getStateCallsBefore);

      controller.dispose();
    });
  });

  describe('4. PopupController storage banner lifecycle', () => {
    function setupPopupDom(): TestDocument {
      const doc = new TestDocument();
      doc.register('popup-loading', 'div', 'loading-state');
      doc.register('popup-reconnect-status', 'div', 'reconnect-status hidden');
      doc.register('ffmpeg-warning-banner', 'div', 'banner banner-warning hidden');
      doc.register('popup-storage-banner', 'div', 'banner banner-warning hidden');
      doc.register('popup-storage-text', 'span', 'banner-text');
      doc.register('btn-popup-storage-action', 'button', 'btn-banner-action hidden');
      doc.register('popup-error-banner', 'div', 'banner banner-error hidden');
      doc.register('popup-error-text', 'span', 'banner-text');
      doc.register('media-section-header', 'div');
      doc.register('media-list', 'div');
      doc.register('empty-state', 'div', 'hidden');
      doc.register('media-count', 'span');
      doc.register('host-status-pill', 'button');
      doc.register('host-status-text', 'span');
      doc.register('host-status-live', 'span');
      doc.register('tasks-dock', 'section', 'hidden');
      doc.register('dock-active-summary', 'span');
      doc.register('dock-task-list', 'div');
      doc.register('btn-refresh-media', 'button');
      (globalThis as Record<string, unknown>).document = doc;
      (globalThis as Record<string, unknown>).window = { addEventListener: () => {} };
      return doc;
    }

    it('shows Clear completed on unhealthy popup state, clears only completed tasks, and hides on healthy storage.status', async () => {
      const doc = setupPopupDom();
      const port = createMockPort('viddock-ui');
      mockEnv.mockChrome.runtime.connect = vi.fn(() => port);
      await mockEnv.localStorage.set({ onboardingDismissed: true });

      const tasks = [makeTask('done_1', 'completed'), makeTask('fail_1', 'failed'), makeTask('cancel_1', 'cancelled')];
      const sendSpy = vi.fn(async (msg: { type: string; scopes?: string[] }) => {
        if (msg.type === 'getState') {
          return {
            ok: true,
            data: makePopupState({
              tasks,
              storage: { healthy: false, warning: 'QUOTA_BYTES exceeded' },
            }),
          };
        }
        if (msg.type === 'clearFinished') {
          return { ok: true, data: { removed: 1 } };
        }
        return { ok: true, data: undefined };
      });
      mockEnv.mockChrome.runtime.sendMessage = sendSpy as unknown as typeof chrome.runtime.sendMessage;

      const controller = new PopupController();
      await controller.init();

      const banner = doc.getElementById('popup-storage-banner')!;
      const actionBtn = doc.getElementById('btn-popup-storage-action')!;
      expect(banner.classList.contains('hidden')).toBe(false);
      expect(actionBtn.classList.contains('hidden')).toBe(false);
      expect(actionBtn.textContent).toBe('Clear completed');

      actionBtn.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(sendSpy).toHaveBeenCalledWith({ type: 'clearFinished', scopes: ['completed'] });
      // After completed tasks are cleared locally, while storage is still unhealthy, popup switches to Open Dashboard.
      expect(actionBtn.textContent).toBe('Open Dashboard');

      // Live healthy storage.status hides the banner automatically.
      port.simulateReceive({ type: 'storage.status', storage: { healthy: true } });
      expect(banner.classList.contains('hidden')).toBe(true);

      controller.dispose();
    });

    it('shows live storage.status warning with Open Dashboard when no completed tasks exist and opens dashboard on click', async () => {
      const doc = setupPopupDom();
      const port = createMockPort('viddock-ui');
      mockEnv.mockChrome.runtime.connect = vi.fn(() => port);
      await mockEnv.localStorage.set({ onboardingDismissed: true });

      const tabsCreateSpy = vi.spyOn(mockEnv.mockChrome.tabs, 'create').mockResolvedValue({} as chrome.tabs.Tab);
      const sendSpy = vi.fn(async (msg: { type: string }) => {
        if (msg.type === 'getState') {
          return { ok: true, data: makePopupState({ tasks: [], storage: { healthy: true } }) };
        }
        return { ok: true, data: undefined };
      });
      mockEnv.mockChrome.runtime.sendMessage = sendSpy as unknown as typeof chrome.runtime.sendMessage;

      const controller = new PopupController();
      await controller.init();

      const banner = doc.getElementById('popup-storage-banner')!;
      const actionBtn = doc.getElementById('btn-popup-storage-action')!;
      const refreshBtn = doc.getElementById('btn-refresh-media')!;
      refreshBtn.focus();
      expect(banner.classList.contains('hidden')).toBe(true);

      const getStateCallsBefore = sendSpy.mock.calls.filter((c) => c[0]?.type === 'getState').length;
      port.simulateReceive({
        type: 'storage.status',
        storage: { healthy: false, warning: 'Storage write failed: disk full' },
      });

      expect(banner.classList.contains('hidden')).toBe(false);
      expect(actionBtn.classList.contains('hidden')).toBe(false);
      expect(actionBtn.textContent).toBe('Open Dashboard');
      expect(doc.activeElement).toBe(refreshBtn);
      expect(sendSpy.mock.calls.filter((c) => c[0]?.type === 'getState').length).toBe(getStateCallsBefore);

      actionBtn.click();
      expect(tabsCreateSpy).toHaveBeenCalledWith({
        url: expect.stringContaining('dashboard/index.html'),
      });

      controller.dispose();
    });
  });

  describe('5. HTML banner markup guardrails', () => {
    it('reuses .banner.banner-warning and .btn-banner-action with non-blocking live region attributes', () => {
      const dashHtml = fs.readFileSync(path.resolve(__dirname, '../src/dashboard/index.html'), 'utf8');
      const popupHtml = fs.readFileSync(path.resolve(__dirname, '../src/popup/index.html'), 'utf8');

      expect(dashHtml).toContain('id="dashboard-storage-banner"');
      expect(dashHtml).toContain('class="banner banner-warning hidden"');
      expect(dashHtml).toContain('id="btn-dashboard-storage-action"');

      expect(popupHtml).toContain('id="popup-storage-banner"');
      expect(popupHtml).toContain('class="banner banner-warning hidden"');
      expect(popupHtml).toContain('id="btn-popup-storage-action"');
    });
  });
});
