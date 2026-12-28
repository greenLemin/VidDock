import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, MediaItem, NativeStatus, PopupState, TaskInfo } from '@viddock/shared';
import { DEFAULT_SETTINGS } from '@viddock/shared';
import { TaskCoordinator } from '../src/background/task_coordinator.ts';
import type { NativeClient, StatusUpdateListener, TaskUpdateListener } from '../src/background/native_client.ts';
import { DashboardController } from '../src/dashboard/index.ts';
import { PopupController } from '../src/popup/index.ts';
import { createMockPort, setupChromeMock } from './mocks/chrome.ts';

/* ------------------------------------------------------------------ */
/* Minimal Fake DOM for Dashboard & Popup tests                       */
/* ------------------------------------------------------------------ */

type Listener = (event: Record<string, unknown>) => void;

class FakeEl {
  tagName: string;
  id = '';
  textContent = '';
  title = '';
  value = '';
  checked = false;
  indeterminate = false;
  disabled = false;
  tabIndex = 0;
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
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
    add: (...tokens: string[]) => tokens.forEach((t) => this.classes.add(t)),
    remove: (...tokens: string[]) => tokens.forEach((t) => this.classes.delete(t)),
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

  appendChild(child: FakeEl): FakeEl {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: Record<string, unknown>): void {
    for (const listener of this.listeners.get(String(event.type)) ?? []) {
      listener({ currentTarget: this, target: this, preventDefault: vi.fn(), ...event });
    }
  }

  click(): void {
    this.dispatchEvent({ type: 'click' });
  }

  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const visit = (el: FakeEl) => {
      for (const child of el.children) {
        if (matches(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matches(el: FakeEl, selector: string): boolean {
  const trimmed = selector.trim();
  const notMatch = /:not\(([^)]*)\)/.exec(trimmed);
  if (notMatch) {
    const base = trimmed.replace(notMatch[0], '');
    return matches(el, base) && !matches(el, notMatch[1] ?? '');
  }
  const attr = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(trimmed);
  if (attr) {
    const v = el.getAttribute(attr[1]!);
    return attr[2] === undefined ? v !== null : v === attr[2];
  }
  if (trimmed.startsWith('#')) return el.id === trimmed.slice(1);
  if (trimmed.startsWith('.'))
    return trimmed
      .slice(1)
      .split('.')
      .every((c) => el.classList.contains(c));
  const [tag, ...classes] = trimmed.split('.');
  if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  return classes.every((c) => el.classList.contains(c));
}

class FakeDoc {
  elements = new Map<string, FakeEl>();
  body = new FakeEl('body');
  activeElement: FakeEl = this.body;
  scrollingElement = { scrollTop: 0 };

  createElement(tag: string): FakeEl {
    return new FakeEl(tag);
  }

  getElementById(id: string): FakeEl | null {
    return this.elements.get(id) ?? null;
  }

  register(id: string, tag = 'div'): FakeEl {
    const el = new FakeEl(tag, id);
    this.elements.set(id, el);
    return el;
  }

  querySelectorAll(selector: string): FakeEl[] {
    return this.body.querySelectorAll(selector);
  }

  querySelector(selector: string): FakeEl | null {
    return this.body.querySelector(selector);
  }

  addEventListener(): void {}
}

class StubNativeClient {
  private status: NativeStatus = {
    connected: true,
    version: '1.1.0',
    ffmpeg: '/usr/bin/ffmpeg',
    ffprobe: '/usr/bin/ffprobe',
  };
  private statusListeners = new Set<StatusUpdateListener>();
  private taskListeners = new Set<TaskUpdateListener>();

  getStatus(): NativeStatus {
    return { ...this.status };
  }

  onStatusChange(fn: StatusUpdateListener): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  onTaskUpdate(fn: TaskUpdateListener): () => void {
    this.taskListeners.add(fn);
    return () => this.taskListeners.delete(fn);
  }

  sendRequest = vi.fn().mockResolvedValue({ ok: true });

  emitStatus(next: NativeStatus): void {
    this.status = next;
    for (const fn of this.statusListeners) fn(next);
  }

  emitTask(task: TaskInfo): void {
    for (const fn of this.taskListeners) fn(task);
  }
}

function makeTask(over: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    title: 'Lecture 1',
    state: 'queued',
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/stream.m3u8',
    pageUrl: 'https://example.edu/watch',
    qualityLabel: '1080p',
    progress: {
      bytesDownloaded: 0,
      totalBytes: 10_000,
      bytesPerSec: 0,
      segmentsDone: 0,
      segmentsTotal: 10,
      percent: 0,
      elapsedMs: 0,
    },
    createdAt: 1_000,
    updatedAt: 2_000,
    ...over,
  };
}

function makeMediaItem(over: Partial<MediaItem> & Pick<MediaItem, 'id'>): MediaItem {
  return {
    tabId: 1,
    kind: 'hls',
    url: `https://example.edu/${over.id}.m3u8`,
    title: `Stream ${over.id}`,
    pageUrl: 'https://example.edu/watch',
    qualities: [{ id: 'q0', label: '1080p', height: 1080, ref: `https://example.edu/${over.id}.m3u8` }],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: 1_000,
    ...over,
  };
}

beforeEach(() => {
  setupChromeMock();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* 1. TaskCoordinator: snapshot.native & native.status broadcasts     */
/* ------------------------------------------------------------------ */

describe('TaskCoordinator live native status over viddock-ui port', () => {
  it('includes native status in snapshot and broadcasts native.status on disconnect and reconnect', async () => {
    const client = new StubNativeClient();
    const coordinator = new TaskCoordinator(client as unknown as NativeClient);
    await coordinator.init();

    const portA = createMockPort('viddock-ui');
    const portB = createMockPort('viddock-ui');
    coordinator.registerUiPort(portA as unknown as chrome.runtime.Port);
    coordinator.registerUiPort(portB as unknown as chrome.runtime.Port);

    await vi.waitFor(() => {
      const snapA = (portA.messagesSent as unknown as Array<{ type: string; native?: NativeStatus }>).find(
        (m) => m.type === 'snapshot',
      );
      expect(snapA).toBeDefined();
      expect(snapA?.native).toEqual(client.getStatus());
    });

    // Disconnect companion -> broadcast native.status to all connected ports
    const offlineStatus: NativeStatus = { connected: false, error: 'Native host exited' };
    client.emitStatus(offlineStatus);

    const offlineMsgsA = (portA.messagesSent as unknown as Array<{ type: string; native?: NativeStatus }>).filter(
      (m) => m.type === 'native.status',
    );
    const offlineMsgsB = (portB.messagesSent as unknown as Array<{ type: string; native?: NativeStatus }>).filter(
      (m) => m.type === 'native.status',
    );
    expect(offlineMsgsA).toHaveLength(1);
    expect(offlineMsgsA[0]!.native).toEqual(offlineStatus);
    expect(offlineMsgsB).toHaveLength(1);
    expect(offlineMsgsB[0]!.native).toEqual(offlineStatus);

    // Reconnect companion -> broadcast connected status
    const onlineStatus: NativeStatus = {
      connected: true,
      version: '1.1.0',
      ffmpeg: '/usr/bin/ffmpeg',
      ffprobe: '/usr/bin/ffprobe',
    };
    client.emitStatus(onlineStatus);

    const statusMsgsA = (portA.messagesSent as unknown as Array<{ type: string; native?: NativeStatus }>).filter(
      (m) => m.type === 'native.status',
    );
    expect(statusMsgsA).toHaveLength(2);
    expect(statusMsgsA[1]!.native).toEqual(onlineStatus);
  });
});

/* ------------------------------------------------------------------ */
/* 2. DashboardController: live companion status & interrupted cards  */
/* ------------------------------------------------------------------ */

describe('DashboardController companion status and interrupted task UX', () => {
  function setupDashboardDom(): FakeDoc {
    const doc = new FakeDoc();
    (globalThis as unknown as { document: unknown }).document = doc;
    (globalThis as unknown as { window: unknown }).window = {
      scrollY: 0,
      scrollTo: vi.fn(),
      confirm: vi.fn(() => true),
      addEventListener: vi.fn(),
    };
    doc.register('tasks-container');
    doc.register('dashboard-empty-state').classList.add('hidden');
    doc.register('dashboard-empty-title', 'h2');
    doc.register('dashboard-empty-desc', 'p');
    doc.register('btn-clear-filters', 'button');
    doc.register('btn-clear-completed', 'button');
    doc.register('btn-clear-failed-cancelled', 'button');
    doc.register('dashboard-status');
    doc.register('dashboard-loading');
    doc.register('dashboard-reconnect-status').classList.add('hidden');
    doc.register('dashboard-error-banner').classList.add('hidden');
    doc.register('dashboard-error-text', 'span');
    doc.register('dashboard-host-status-pill', 'button');
    doc.register('dashboard-host-status-text', 'span');
    doc.register('dashboard-host-status-live', 'span');
    const banner = doc.register('dashboard-companion-banner');
    banner.classList.add('hidden');
    doc.register('dashboard-companion-banner-text', 'span');
    doc.register('link-dashboard-companion-setup', 'a');
    return doc;
  }

  it('updates header pill and offline banner immediately via native.status while idle without polling', async () => {
    const doc = setupDashboardDom();
    const uiPort = createMockPort('viddock-ui');
    vi.spyOn(chrome.runtime, 'connect').mockReturnValue(uiPort as unknown as chrome.runtime.Port);
    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({
      ok: true,
      data: {
        tasks: [],
        native: {
          connected: true,
          version: '1.1.0',
          ffmpeg: '/usr/bin/ffmpeg',
          ffprobe: '/usr/bin/ffprobe',
        },
      },
    });

    const controller = new DashboardController();
    await controller.init();

    const pill = doc.getElementById('dashboard-host-status-pill')!;
    const label = doc.getElementById('dashboard-host-status-text')!;
    const banner = doc.getElementById('dashboard-companion-banner')!;

    expect(label.textContent).toBe('Connected');
    expect(pill.classList.contains('status-connected')).toBe(true);
    expect(banner.classList.contains('hidden')).toBe(true);

    // Push disconnect over viddock-ui while idle (no active tasks, polling stopped)
    uiPort.simulateReceive({
      type: 'native.status',
      native: { connected: false, error: 'Host closed' },
    });

    expect(label.textContent).toBe('Offline');
    expect(pill.classList.contains('status-disconnected')).toBe(true);
    expect(banner.classList.contains('hidden')).toBe(false);

    // Clicking the setup link opens settings/index.html#companion-help-box
    const tabsCreateSpy = vi.spyOn(chrome.tabs, 'create');
    doc.getElementById('link-dashboard-companion-setup')!.click();
    expect(tabsCreateSpy).toHaveBeenCalledWith({
      url: expect.stringContaining('settings/index.html#companion-help-box'),
    });

    // Push reconnect over viddock-ui -> banner hides and pill returns to Connected
    uiPort.simulateReceive({
      type: 'native.status',
      native: {
        connected: true,
        version: '1.1.0',
        ffmpeg: '/usr/bin/ffmpeg',
        ffprobe: '/usr/bin/ffprobe',
      },
    });

    expect(label.textContent).toBe('Connected');
    expect(pill.classList.contains('status-connected')).toBe(true);
    expect(banner.classList.contains('hidden')).toBe(true);
    controller.dispose();
  });

  it('renders Interrupted badge, recovery notice, and disables Start Now for native tasks offline', async () => {
    const doc = setupDashboardDom();
    const uiPort = createMockPort('viddock-ui');
    vi.spyOn(chrome.runtime, 'connect').mockReturnValue(uiPort as unknown as chrome.runtime.Port);

    const nativeInterrupted = makeTask({
      id: 't-native',
      title: 'HLS Lecture',
      state: 'queued',
      engine: 'native',
      interrupted: true,
    });
    const chromeQueued = makeTask({
      id: 't-chrome',
      title: 'Direct MP4',
      state: 'queued',
      engine: 'chrome',
      kind: 'direct',
      interrupted: false,
      createdAt: 500,
    });

    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({
      ok: true,
      data: {
        tasks: [nativeInterrupted, chromeQueued],
        native: { connected: false, error: 'Not installed' },
      },
    });

    const controller = new DashboardController();
    await controller.init();

    const container = doc.getElementById('tasks-container')!;
    const cards = container.querySelectorAll('.task-card');
    expect(cards).toHaveLength(2);

    const nativeCard = cards[0]!;
    const interruptedBadge = nativeCard.querySelector('.status-badge-interrupted');
    expect(interruptedBadge).not.toBeNull();
    expect(interruptedBadge!.textContent).toBe('Interrupted');

    const notice = nativeCard.querySelector('.task-interrupted-notice');
    expect(notice).not.toBeNull();
    expect(notice!.textContent.toLowerCase()).toContain('companion disconnected');
    expect(notice!.textContent.toLowerCase()).toContain('start now');

    const nativeStartBtn = nativeCard.querySelector('.btn-start')!;
    expect(nativeStartBtn.disabled).toBe(true);
    expect(nativeStartBtn.title.toLowerCase()).toContain('offline');
    expect(nativeStartBtn.getAttribute('aria-label')?.toLowerCase()).toContain('offline');

    // Chrome queued task is not gated by companion offline state
    const chromeStartBtn = cards[1]!.querySelector('.btn-start')!;
    expect(chromeStartBtn.disabled).toBe(false);

    // When companion reconnects via native.status, native Start Now re-enables
    uiPort.simulateReceive({
      type: 'native.status',
      native: {
        connected: true,
        version: '1.1.0',
        ffmpeg: '/usr/bin/ffmpeg',
        ffprobe: '/usr/bin/ffprobe',
      },
    });

    const updatedNativeStartBtn = container.querySelectorAll('.task-card')[0]!.querySelector('.btn-start')!;
    expect(updatedNativeStartBtn.disabled).toBe(false);
    controller.dispose();
  });
});

/* ------------------------------------------------------------------ */
/* 3. PopupController: unified offline gating & truthful downloadAll  */
/* ------------------------------------------------------------------ */

describe('PopupController offline batch gating and truthful downloadAll outcomes', () => {
  function setupPopupDom(): FakeDoc {
    const doc = new FakeDoc();
    (globalThis as unknown as { document: unknown }).document = doc;
    (globalThis as unknown as { window: unknown }).window = {
      addEventListener: vi.fn(),
    };
    const mediaList = doc.register('media-list');
    doc.body.appendChild(mediaList);
    doc.register('empty-state').classList.add('hidden');
    doc.register('media-count', 'span');
    doc.register('btn-download-all', 'button').classList.add('hidden');
    doc.register('select-all-container').classList.add('hidden');
    doc.register('chk-select-all', 'input');
    doc.register('host-status-pill', 'button');
    doc.register('host-status-text', 'span');
    doc.register('host-status-live', 'span');
    doc.register('ffmpeg-warning-banner').classList.add('hidden');
    return doc;
  }

  function makePopupState(over: Partial<PopupState> = {}): PopupState {
    return {
      tabId: 1,
      tabTitle: 'Lecture Page',
      tabUrl: 'https://example.edu/watch',
      items: [],
      tasks: [],
      settings: { ...DEFAULT_SETTINGS, directViaChrome: true },
      native: { connected: true, version: '1.1.0', ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' },
      scanning: false,
      ...over,
    };
  }

  it('excludes companion-only streams from batch download offline while keeping browser-eligible downloads available', async () => {
    const doc = setupPopupDom();
    const controller = new PopupController();
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true, data: { taskId: 't1' } });

    // Live HLS + DASH + Mediasite presentation while companion is offline -> 0 downloadable
    (controller as unknown as { state: PopupState }).state = makePopupState({
      native: { connected: false, error: 'Offline' },
      items: [
        makeMediaItem({ id: 'hls-live', kind: 'hls', isLive: true }),
        makeMediaItem({ id: 'dash-1', kind: 'dash' }),
        makeMediaItem({ id: 'ms-1', kind: 'hls', source: 'mediasite', groupId: 'pres-1' }),
      ],
    });
    (controller as unknown as { renderMediaList: () => void }).renderMediaList();

    expect(controller.getDownloadableIds()).toEqual([]);
    const btnDownloadAll = doc.getElementById('btn-download-all')!;
    expect(btnDownloadAll.classList.contains('hidden')).toBe(true);
    expect(doc.getElementById('select-all-container')!.classList.contains('hidden')).toBe(true);

    await controller.downloadAll();
    expect(sendSpy).not.toHaveBeenCalled();

    // 2 direct non-live MP4s + 1 browser-eligible VOD HLS + 1 split-audio HLS + 1 direct live while offline
    // -> the 2 direct items and the VOD HLS item are eligible; live and split-audio HLS remain gated
    (controller as unknown as { state: PopupState }).state = makePopupState({
      native: { connected: false, error: 'Offline' },
      settings: { ...DEFAULT_SETTINGS, directViaChrome: true },
      items: [
        makeMediaItem({ id: 'direct-1', kind: 'direct', url: 'https://example.edu/1.mp4' }),
        makeMediaItem({ id: 'direct-2', kind: 'direct', url: 'https://example.edu/2.mp4' }),
        makeMediaItem({ id: 'direct-live', kind: 'direct', isLive: true, url: 'https://example.edu/live.mp4' }),
        makeMediaItem({ id: 'hls-vod', kind: 'hls' }),
        makeMediaItem({
          id: 'hls-split',
          kind: 'hls',
          audioTracks: [{ id: 'a0', label: 'English', ref: 'https://example.edu/audio.m3u8' }],
        }),
      ],
    });
    (controller as unknown as { renderMediaList: () => void }).renderMediaList();

    expect(controller.getDownloadableIds()).toEqual(['direct-1', 'direct-2', 'hls-vod']);
    expect(btnDownloadAll.classList.contains('hidden')).toBe(false);
    expect(btnDownloadAll.disabled).toBe(false);

    // If directViaChrome is false, direct items also need the companion
    (controller as unknown as { state: PopupState }).state = makePopupState({
      native: { connected: false, error: 'Offline' },
      settings: { ...DEFAULT_SETTINGS, directViaChrome: false },
      items: [
        makeMediaItem({ id: 'direct-1', kind: 'direct', url: 'https://example.edu/1.mp4' }),
        makeMediaItem({ id: 'direct-2', kind: 'direct', url: 'https://example.edu/2.mp4' }),
      ],
    });
    (controller as unknown as { renderMediaList: () => void }).renderMediaList();
    expect(controller.getDownloadableIds()).toEqual([]);
    expect(btnDownloadAll.classList.contains('hidden')).toBe(true);
    controller.dispose();
  });

  it('reports exact queued/failed counts or Failed to Queue instead of All Queued when batch items fail', async () => {
    vi.useFakeTimers();
    const doc = setupPopupDom();
    const controller = new PopupController();
    const btnDownloadAll = doc.getElementById('btn-download-all')!;

    (controller as unknown as { state: PopupState }).state = makePopupState({
      native: { connected: true, version: '1.1.0', ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' },
      items: [makeMediaItem({ id: 's1', kind: 'hls' }), makeMediaItem({ id: 's2', kind: 'hls' })],
    });
    (controller as unknown as { renderMediaList: () => void }).renderMediaList();

    // Case 1: Total failure
    const sendSpy = vi
      .spyOn(chrome.runtime, 'sendMessage')
      .mockResolvedValueOnce({ ok: false, error: 'Host offline' })
      .mockResolvedValueOnce({ ok: false, error: 'Host offline' });

    await controller.downloadAll();
    expect(btnDownloadAll.textContent).toBe('Failed to Queue');
    expect(btnDownloadAll.textContent).not.toBe('All Queued');

    // Reset timer
    vi.advanceTimersByTime(1100);
    await Promise.resolve();

    // Case 2: Partial failure (1 ok, 1 failed)
    sendSpy
      .mockResolvedValueOnce({ ok: true, data: { taskId: 't-1' } })
      .mockResolvedValueOnce({ ok: false, error: 'Failed to start' });

    await controller.downloadAll();
    expect(btnDownloadAll.textContent).toBe('Queued 1, 1 Failed');
    expect(btnDownloadAll.textContent).not.toBe('All Queued');

    vi.advanceTimersByTime(1100);
    await Promise.resolve();

    // Case 3: All succeed
    sendSpy
      .mockResolvedValueOnce({ ok: true, data: { taskId: 't-2' } })
      .mockResolvedValueOnce({ ok: true, data: { taskId: 't-3' } });

    await controller.downloadAll();
    expect(btnDownloadAll.textContent).toBe('All Queued');
    controller.dispose();
  });
});
