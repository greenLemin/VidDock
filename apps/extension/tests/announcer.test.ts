import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, MediaItem, PopupState } from '@viddock/shared';
import {
  ASSERTIVE_ANNOUNCER_ID,
  POLITE_ANNOUNCER_ID,
  announceAssertive,
  announcePolite,
  clearAnnouncements,
  initAnnouncer,
} from '../src/ui/announcer.ts';
import { PopupController } from '../src/popup/index.ts';
import { DashboardController } from '../src/dashboard/index.ts';
import { SettingsController } from '../src/settings/index.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface MockElement {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  title: string;
  type: string;
  value: string;
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  tabIndex: number;
  style: Record<string, string>;
  dataset: Record<string, string>;
  children: MockElement[];
  attributes: Map<string, string>;
  listeners: Map<string, ((e?: unknown) => void)[]>;
  parentElement: MockElement | null;
  classList: {
    add: (...tokens: string[]) => void;
    remove: (...tokens: string[]) => void;
    toggle: (token: string, force?: boolean) => boolean;
    contains: (token: string) => boolean;
  };
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  hasAttribute: (name: string) => boolean;
  removeAttribute: (name: string) => void;
  appendChild: (child: MockElement) => MockElement;
  insertBefore: (child: MockElement, ref: MockElement | null) => MockElement;
  removeChild: (child: MockElement) => MockElement;
  remove: () => void;
  querySelector: (sel: string) => MockElement | null;
  querySelectorAll: (sel: string) => MockElement[];
  addEventListener: (event: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (event: { type: string; [key: string]: unknown }) => void;
  click: () => void;
  focus: () => void;
  blur: () => void;
}

function matchesSelector(el: MockElement, sel: string): boolean {
  const trimmed = sel.trim();
  if (trimmed.includes(' ')) {
    const parts = trimmed.split(/\s+/);
    const last = parts[parts.length - 1]!;
    if (!matchesSelector(el, last)) return false;
    let ancestor = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (ancestor && !matchesSelector(ancestor, parts[i]!)) {
        ancestor = ancestor.parentElement;
      }
      if (!ancestor) return false;
      ancestor = ancestor.parentElement;
    }
    return true;
  }
  if (trimmed.includes(':not(')) {
    const match = trimmed.match(/^(.*):not\(([^)]+)\)$/);
    if (match) {
      const [, base, excluded] = match;
      return (!base || matchesSelector(el, base)) && !matchesSelector(el, excluded!);
    }
  }
  if (trimmed.startsWith('#')) return el.id === trimmed.slice(1);
  if (trimmed.startsWith('.')) {
    const classes = trimmed.slice(1).split('.');
    return classes.every((c) => el.classList.contains(c));
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const attrExp = trimmed.slice(1, -1);
    if (attrExp.includes('=')) {
      const idx = attrExp.indexOf('=');
      const attrName = attrExp.slice(0, idx);
      const val = attrExp.slice(idx + 1).replace(/^["']|["']$/g, '');
      return el.getAttribute(attrName) === val;
    }
    return el.hasAttribute(attrExp);
  }
  if (trimmed.includes('.')) {
    const [tag, ...classes] = trimmed.split('.');
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    return classes.every((c) => el.classList.contains(c));
  }
  return el.tagName.toLowerCase() === trimmed.toLowerCase();
}

function createMockElement(id = '', tagName = 'div'): MockElement {
  let classes = new Set<string>();
  const attributes = new Map<string, string>();
  const listeners = new Map<string, ((e?: unknown) => void)[]>();
  const children: MockElement[] = [];
  let innerHtmlValue = '';

  const el: MockElement = {
    id,
    tagName: tagName.toUpperCase(),
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val: string) {
      classes = new Set(val.split(/\s+/).filter(Boolean));
    },
    textContent: '',
    get innerHTML() {
      return innerHtmlValue;
    },
    set innerHTML(val: string) {
      innerHtmlValue = val;
      if (val === '') {
        for (const child of children) child.parentElement = null;
        children.length = 0;
      }
    },
    title: '',
    type: '',
    value: '',
    checked: false,
    indeterminate: false,
    disabled: false,
    tabIndex: 0,
    style: {},
    dataset: {},
    children,
    attributes,
    listeners,
    parentElement: null,
    classList: {
      add: (...tokens: string[]) => tokens.forEach((t) => classes.add(t)),
      remove: (...tokens: string[]) => tokens.forEach((t) => classes.delete(t)),
      toggle: (token: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(token)) {
            classes.delete(token);
            return false;
          }
          classes.add(token);
          return true;
        }
        if (force) classes.add(token);
        else classes.delete(token);
        return force;
      },
      contains: (token: string) => classes.has(token),
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => {
      attributes.set(name, value);
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        el.dataset[key] = value;
      }
    },
    hasAttribute: (name: string) => attributes.has(name),
    removeAttribute: (name: string) => {
      attributes.delete(name);
    },
    appendChild: (child: MockElement) => {
      if (child.parentElement) {
        child.parentElement.removeChild(child);
      }
      child.parentElement = el;
      children.push(child);
      return child;
    },
    insertBefore: (child: MockElement, ref: MockElement | null) => {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = el;
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx >= 0) children.splice(idx, 0, child);
      else children.push(child);
      return child;
    },
    removeChild: (child: MockElement) => {
      const idx = children.indexOf(child);
      if (idx >= 0) {
        children.splice(idx, 1);
        child.parentElement = null;
      }
      return child;
    },
    remove: () => {
      el.parentElement?.removeChild(el);
    },
    querySelector: (sel: string): MockElement | null => {
      for (const child of children) {
        if (matchesSelector(child, sel)) return child;
        const nested = child.querySelector(sel);
        if (nested) return nested;
      }
      return null;
    },
    querySelectorAll: (sel: string): MockElement[] => {
      const matches: MockElement[] = [];
      for (const child of children) {
        if (matchesSelector(child, sel)) matches.push(child);
        matches.push(...child.querySelectorAll(sel));
      }
      return matches;
    },
    addEventListener: (event: string, fn: (e?: unknown) => void) => {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    dispatchEvent: (event: { type: string; [key: string]: unknown }) => {
      const list = listeners.get(event.type) || [];
      for (const fn of list) fn({ currentTarget: el, target: el, ...event });
    },
    click: () => {
      el.dispatchEvent({ type: 'click' });
    },
    focus: () => {
      (globalThis.document as unknown as { activeElement: MockElement | null }).activeElement = el;
    },
    blur: () => {
      const doc = globalThis.document as unknown as { activeElement: MockElement | null };
      if (doc.activeElement === el) doc.activeElement = null;
    },
  };

  return el;
}

function createMockDocument() {
  const body = createMockElement('body', 'body');
  const documentElement = createMockElement('html', 'html');
  documentElement.appendChild(body);
  const byId = new Map<string, MockElement>();
  const docListeners = new Map<string, ((e?: unknown) => void)[]>();

  const register = (id: string, tag = 'div', parent: MockElement = body): MockElement => {
    const el = createMockElement(id, tag);
    byId.set(id, el);
    parent.appendChild(el);
    return el;
  };

  const doc = {
    body,
    documentElement,
    activeElement: null as MockElement | null,
    getElementById: (id: string): MockElement | null => {
      const registered = byId.get(id);
      if (registered) return registered;
      return body.querySelector(`#${id}`);
    },
    querySelector: (sel: string): MockElement | null => body.querySelector(sel),
    querySelectorAll: (sel: string): MockElement[] => body.querySelectorAll(sel),
    createElement: (tag: string): MockElement => createMockElement('', tag),
    addEventListener: (event: string, fn: (e?: unknown) => void) => {
      const list = docListeners.get(event) || [];
      list.push(fn);
      docListeners.set(event, list);
    },
    dispatchEvent: (event: { type: string; [key: string]: unknown }) => {
      const list = docListeners.get(event.type) || [];
      for (const fn of list) fn(event);
    },
  };

  (globalThis as unknown as { document: unknown }).document = doc;
  return { doc, body, register };
}

function makeMediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'media-1',
    url: 'https://example.com/video.m3u8',
    pageUrl: 'https://example.com/watch',
    tabId: 1,
    title: 'Sample Video',
    kind: 'hls',
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    qualities: [{ id: '1080p', label: '1080p', height: 1080, ref: 'https://example.com/1080p.m3u8' }],
    audioTracks: [],
    subtitles: [],
    detectedAt: Date.now(),
    ...overrides,
  };
}

function makeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    title: 'Lecture Recording',
    kind: 'hls',
    engine: 'native',
    state: 'downloading',
    sourceUrl: 'https://example.com/video.m3u8',
    pageUrl: 'https://example.com/watch',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    progress: {
      percent: 25,
      bytesDownloaded: 1024 * 1024,
      totalBytes: 4 * 1024 * 1024,
      bytesPerSec: 256 * 1024,
      segmentsDone: 1,
      segmentsTotal: 4,
      elapsedMs: 1000,
    },
    ...overrides,
  };
}

describe('Shared Live-Region Announcer (WCAG 2.2 SC 4.1.3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setupChromeMock();
  });

  afterEach(() => {
    clearAnnouncements();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. Core announcer.ts utility
  // =========================================================================
  describe('announcer.ts utility', () => {
    it('mounts permanent polite and assertive .sr-only regions without .hidden or aria-hidden', () => {
      const { doc } = createMockDocument();
      const nodes = initAnnouncer();

      expect(nodes).not.toBeNull();
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;
      const assertive = doc.getElementById(ASSERTIVE_ANNOUNCER_ID)!;

      expect(polite).toBe(nodes!.polite);
      expect(assertive).toBe(nodes!.assertive);

      expect(polite.classList.contains('sr-only')).toBe(true);
      expect(polite.classList.contains('hidden')).toBe(false);
      expect(polite.getAttribute('role')).toBe('status');
      expect(polite.getAttribute('aria-live')).toBe('polite');
      expect(polite.getAttribute('aria-atomic')).toBe('true');
      expect(polite.hasAttribute('aria-hidden')).toBe(false);

      expect(assertive.classList.contains('sr-only')).toBe(true);
      expect(assertive.classList.contains('hidden')).toBe(false);
      expect(assertive.getAttribute('role')).toBe('alert');
      expect(assertive.getAttribute('aria-live')).toBe('assertive');
      expect(assertive.getAttribute('aria-atomic')).toBe('true');
      expect(assertive.hasAttribute('aria-hidden')).toBe(false);

      // Idempotent initialization does not duplicate nodes
      const second = initAnnouncer();
      expect(second!.polite).toBe(polite);
      expect(second!.assertive).toBe(assertive);
      expect(doc.body.children.filter((c) => c.id === POLITE_ANNOUNCER_ID)).toHaveLength(1);
      expect(doc.body.children.filter((c) => c.id === ASSERTIVE_ANNOUNCER_ID)).toHaveLength(1);
    });

    it('clears and re-writes identical messages on the next animation frame', () => {
      const { doc } = createMockDocument();
      initAnnouncer();
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;
      const assertive = doc.getElementById(ASSERTIVE_ANNOUNCER_ID)!;

      announcePolite('Rescan complete. 2 media streams detected.');
      expect(polite.textContent).toBe('Rescan complete. 2 media streams detected.');

      // Repeating identical message clears immediately and rewrites on next frame
      announcePolite('Rescan complete. 2 media streams detected.');
      expect(polite.textContent).toBe('');

      vi.advanceTimersByTime(20);
      expect(polite.textContent).toBe('Rescan complete. 2 media streams detected.');

      // Assertive channel behaves independently and also re-announces identical errors
      announceAssertive('Connection test failed: Timeout');
      expect(assertive.textContent).toBe('Connection test failed: Timeout');
      announceAssertive('Connection test failed: Timeout');
      expect(assertive.textContent).toBe('');
      vi.advanceTimersByTime(20);
      expect(assertive.textContent).toBe('Connection test failed: Timeout');
    });

    it('debounces rapid announcements when debounceMs is provided', () => {
      const { doc } = createMockDocument();
      initAnnouncer();
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;

      announcePolite('Showing 5 downloads.', { debounceMs: 350 });
      vi.advanceTimersByTime(150);
      announcePolite('Showing 2 downloads.', { debounceMs: 350 });
      vi.advanceTimersByTime(200);
      // Only 200ms elapsed since second call; should still be empty
      expect(polite.textContent).toBe('');

      vi.advanceTimersByTime(150);
      expect(polite.textContent).toBe('Showing 2 downloads.');
    });
  });

  // =========================================================================
  // 2. HTML Guardrails: Decoupled .hidden banners
  // =========================================================================
  describe('HTML .hidden banner decoupling', () => {
    it('ensures none of the display-none toggled banners carry role="status", role="alert", or aria-live', () => {
      const checks: Array<{ file: string; ids: string[] }> = [
        { file: '../src/popup/index.html', ids: ['popup-error-banner'] },
        { file: '../src/dashboard/index.html', ids: ['dashboard-error-banner', 'dashboard-status'] },
        {
          file: '../src/settings/index.html',
          ids: ['settings-save-toast', 'settings-save-error', 'companion-test-error'],
        },
      ];

      for (const { file, ids } of checks) {
        const html = fs.readFileSync(path.resolve(__dirname, file), 'utf8');
        for (const id of ids) {
          const tagMatch = html.match(new RegExp(`<[^>]*id="${id}"[^>]*>`));
          expect(tagMatch, `Expected element #${id} in ${file}`).not.toBeNull();
          const tag = tagMatch![0];
          expect(tag).not.toMatch(/role="(alert|status)"/);
          expect(tag).not.toMatch(/aria-live=/);
        }
      }
    });
  });

  // =========================================================================
  // 3. Popup announcements
  // =========================================================================
  describe('Popup announcements', () => {
    function setupPopupDom() {
      const env = createMockDocument();
      const ids = [
        'host-status-pill',
        'host-status-text',
        'host-status-live',
        'ffmpeg-warning-banner',
        'popup-loading',
        'popup-reconnect-status',
        'popup-error-banner',
        'popup-error-text',
        'media-section-header',
        'media-count',
        'media-list',
        'empty-state',
        'select-all-container',
        'chk-select-all',
        'btn-download-all',
        'btn-refresh-media',
        'btn-empty-rescan',
        'tasks-summary-dock',
        'dock-task-count',
        'dock-task-detail',
        'dock-task-speed',
        'dock-progress-fill',
        'dock-view-all',
      ];
      for (const id of ids) {
        const tag = id.startsWith('btn-') || id === 'dock-view-all' ? 'button' : 'div';
        const el = env.register(id, tag);
        if (id === 'popup-error-banner' || id === 'empty-state' || id === 'tasks-summary-dock') {
          el.classList.add('hidden');
        }
      }
      const dock = env.doc.getElementById('tasks-summary-dock')!;
      const dockHeader = createMockElement('', 'div');
      dockHeader.className = 'dock-header';
      dockHeader.appendChild(env.doc.getElementById('dock-view-all')!);
      dock.appendChild(dockHeader);
      const track = createMockElement('', 'div');
      track.className = 'progress-track';
      track.appendChild(env.doc.getElementById('dock-progress-fill')!);
      dock.appendChild(track);

      initAnnouncer();
      return env;
    }

    it('announces polite confirmations for downloadMediaItem (single & live), downloadMediasiteGroup, and downloadAll', async () => {
      const { doc } = setupPopupDom();
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;
      const controller = new PopupController();
      const single = makeMediaItem({ id: 'single-1', title: 'Intro Lecture' });
      const live = makeMediaItem({ id: 'live-1', title: 'Live Keynote', isLive: true });
      const ms1 = makeMediaItem({ id: 'ms-1', title: 'Biology 101', source: 'mediasite', groupId: 'pres-1' });
      const ms2 = makeMediaItem({
        id: 'ms-2',
        title: 'Biology 101 Slides',
        source: 'mediasite',
        groupId: 'pres-1',
        hasVideo: false,
      });

      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [single, live, ms1, ms2],
        tasks: [],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true, data: { taskId: 'task-99' } } as never);

      // Single item
      await (controller as unknown as { downloadMediaItem: (item: MediaItem) => Promise<boolean> })[
        'downloadMediaItem'
      ](single);
      expect(polite.textContent).toBe('Queued Intro Lecture in VidDock.');

      // Live stream item + live stop confirmation
      const liveCard = doc.querySelector('[data-item-id="live-1"]')!;
      await (controller as unknown as { downloadMediaItem: (item: MediaItem, card?: unknown) => Promise<boolean> })[
        'downloadMediaItem'
      ](live, liveCard);
      expect(polite.textContent).toBe('Recording live stream: Live Keynote.');

      const stopBtn = liveCard.querySelector('.btn-stop-live')!;
      expect(stopBtn).not.toBeNull();
      stopBtn.click();
      expect(polite.textContent).toBe('Stopping and saving live recording: Live Keynote.');

      // Mediasite group
      await (
        controller as unknown as {
          downloadMediasiteGroup: (id: string, items: MediaItem[]) => Promise<boolean>;
        }
      )['downloadMediasiteGroup']('pres-1', [ms1, ms2]);
      expect(polite.textContent).toBe('Queued Biology 101 in VidDock.');

      // Batch downloadAll
      await controller.downloadAll();
      expect(polite.textContent).toBe('Queued 3 downloads in VidDock.');
    });

    it('announces assertive errors for download start failures and #popup-error-banner', async () => {
      const { doc } = setupPopupDom();
      const assertive = doc.getElementById(ASSERTIVE_ANNOUNCER_ID)!;
      const controller = new PopupController();
      const item = makeMediaItem({ id: 'err-1', title: 'Protected Stream' });
      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [item],
        tasks: [],
      };

      const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
      sendSpy.mockResolvedValueOnce({ ok: false, error: 'Companion offline' } as never);
      await (controller as unknown as { downloadMediaItem: (i: MediaItem) => Promise<boolean> })['downloadMediaItem'](
        item,
      );
      expect(assertive.textContent).toContain('Failed to start download for Protected Stream: Companion offline');

      sendSpy.mockRejectedValueOnce(new Error('Background crashed'));
      await (controller as unknown as { refreshState: () => Promise<void> })['refreshState']();
      expect(assertive.textContent).toBe('Could not load VidDock: Background crashed');
      expect(doc.getElementById('popup-error-banner')!.classList.contains('hidden')).toBe(false);
    });

    it('announces rescanMedia completion even when the detected stream count is unchanged', async () => {
      const { doc } = setupPopupDom();
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;
      const controller = new PopupController();
      const item = makeMediaItem({ id: 'same-1', title: 'Steady Video' });
      const snapshot: Partial<PopupState> = {
        tabId: 7,
        items: [item],
        tasks: [],
        native: { connected: true, version: '1.0', ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' },
      };

      (controller as unknown as { state: Partial<PopupState> }).state = snapshot;
      (controller as unknown as { render: () => void })['render']();

      vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (msg: unknown) => {
        const typed = msg as { type?: string };
        if (typed.type === 'refresh') return { ok: true };
        if (typed.type === 'getState') return { ok: true, data: snapshot };
        return { ok: true };
      });

      // First rescan with 1 stream
      await (controller as unknown as { rescanMedia: () => Promise<void> })['rescanMedia']();
      await vi.advanceTimersByTimeAsync(350);
      expect(polite.textContent).toBe('Rescan complete. 1 media stream detected.');

      // Second rescan with the exact same 1 stream re-announces on next frame
      await (controller as unknown as { rescanMedia: () => Promise<void> })['rescanMedia']();
      await vi.advanceTimersByTimeAsync(350);
      expect(polite.textContent).toBe('Rescan complete. 1 media stream detected.');
    });

    it('announces high-level dock state transitions without spamming on per-tick speed changes', () => {
      const { doc } = setupPopupDom();
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;
      const assertive = doc.getElementById(ASSERTIVE_ANNOUNCER_ID)!;
      const controller = new PopupController();

      // Initial render (1 active download) should NOT announce
      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [],
        tasks: [
          makeTask({
            id: 't1',
            state: 'downloading',
            progress: {
              percent: 10,
              bytesDownloaded: 100,
              totalBytes: 1000,
              bytesPerSec: 500,
              segmentsDone: 1,
              segmentsTotal: 10,
              elapsedMs: 1000,
            },
          }),
        ],
      };
      (controller as unknown as { renderTasksDock: () => void })['renderTasksDock']();
      expect(polite.textContent).toBe('');
      expect(assertive.textContent).toBe('');

      // Speed/progress tick with same active count should NOT announce
      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [],
        tasks: [
          makeTask({
            id: 't1',
            state: 'downloading',
            progress: {
              percent: 45,
              bytesDownloaded: 450,
              totalBytes: 1000,
              bytesPerSec: 900,
              segmentsDone: 4,
              segmentsTotal: 10,
              elapsedMs: 2000,
            },
          }),
        ],
      };
      (controller as unknown as { renderTasksDock: () => void })['renderTasksDock']();
      expect(polite.textContent).toBe('');
      expect(assertive.textContent).toBe('');

      // Transition to failed announces assertively
      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [],
        tasks: [makeTask({ id: 't1', state: 'failed', error: 'Network error' })],
      };
      (controller as unknown as { renderTasksDock: () => void })['renderTasksDock']();
      expect(assertive.textContent).toBe('1 failed download. Action required.');

      // Transition to all finished announces politely
      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [],
        tasks: [],
      };
      (controller as unknown as { renderTasksDock: () => void })['renderTasksDock']();
      expect(polite.textContent).toBe('All active downloads finished.');
    });
  });

  // =========================================================================
  // 4. Dashboard announcements
  // =========================================================================
  describe('Dashboard announcements', () => {
    function setupDashboardDom() {
      const env = createMockDocument();
      const filterTabs = env.register('filter-tabs', 'div');
      for (const filter of ['all', 'active', 'queued', 'completed', 'failed']) {
        const btn = env.register(`tab-${filter}`, 'button', filterTabs);
        btn.className = filter === 'all' ? 'segment-btn active' : 'segment-btn';
        btn.setAttribute('data-filter', filter);
      }

      env.register('search-input', 'input');
      const sortSelect = env.register('sort-select', 'select');
      sortSelect.value = 'newest';
      env.register('stat-active', 'span');
      env.register('stat-speed', 'span');
      env.register('stat-total', 'span');
      env.register('btn-clear-completed', 'button');
      env.register('btn-clear-failed-cancelled', 'button');
      env.register('dashboard-loading', 'div');
      env.register('dashboard-reconnect-status', 'div').classList.add('hidden');
      env.register('dashboard-error-banner', 'div').classList.add('hidden');
      env.register('dashboard-error-text', 'span');
      env.register('dashboard-status', 'div').classList.add('hidden');
      env.register('tasks-container', 'div');
      env.register('dashboard-empty-state', 'div').classList.add('hidden');
      env.register('dashboard-empty-title', 'h2');
      env.register('dashboard-empty-desc', 'p');
      env.register('btn-clear-filters', 'button').classList.add('hidden');

      initAnnouncer();
      return env;
    }

    it('debounces search announcements and announces filter counts and zero-match empty states', () => {
      const { doc } = setupDashboardDom();
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;
      const controller = new DashboardController();
      (controller as unknown as { bindEvents: () => void })['bindEvents']();

      const tasks: DownloadTask[] = [
        makeTask({ id: 't1', title: 'Alpha Lecture', state: 'completed' }),
        makeTask({ id: 't2', title: 'Beta Tutorial', state: 'downloading' }),
      ];

      // Background snapshot applyTasks must NOT announce filter counts
      (controller as unknown as { applyTasks: (t: DownloadTask[]) => void })['applyTasks'](tasks);
      expect(polite.textContent).toBe('');

      // Clicking a filter tab announces immediately
      doc.getElementById('tab-completed')!.click();
      expect(polite.textContent).toBe('Showing 1 completed download.');

      // Switching to a filter with 0 matches announces empty state
      doc.getElementById('tab-failed')!.click();
      expect(polite.textContent).toBe('No downloads match your search or filter.');

      // Reset back to All
      doc.getElementById('tab-all')!.click();
      expect(polite.textContent).toBe('Showing 2 downloads.');

      // Typing in search input debounces announcement by 350ms
      const searchInput = doc.getElementById('search-input')!;
      searchInput.value = 'alpha';
      searchInput.dispatchEvent({ type: 'input' });
      expect(polite.textContent).toBe('Showing 2 downloads.');

      vi.advanceTimersByTime(350);
      expect(polite.textContent).toBe('Showing 1 download.');

      // Zero-match search announces empty state after debounce
      searchInput.value = 'nonexistent-video';
      searchInput.dispatchEvent({ type: 'input' });
      vi.advanceTimersByTime(350);
      expect(polite.textContent).toBe('No downloads match your search or filter.');
    });

    it('announces showStatus and #dashboard-error-banner via the shared announcer without mutating banner roles', async () => {
      const { doc } = setupDashboardDom();
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;
      const assertive = doc.getElementById(ASSERTIVE_ANNOUNCER_ID)!;
      const statusEl = doc.getElementById('dashboard-status')!;
      const controller = new DashboardController();

      (controller as unknown as { showStatus: (msg: string, kind?: 'success' | 'error') => void })['showStatus'](
        'Removed 2 finished downloads.',
        'success',
      );
      expect(polite.textContent).toBe('Removed 2 finished downloads.');
      expect(statusEl.hasAttribute('role')).toBe(false);
      expect(statusEl.hasAttribute('aria-live')).toBe(false);

      (controller as unknown as { showStatus: (msg: string, kind?: 'success' | 'error') => void })['showStatus'](
        'Could not clear downloads.',
        'error',
      );
      expect(assertive.textContent).toBe('Could not clear downloads.');
      expect(statusEl.hasAttribute('role')).toBe(false);
      expect(statusEl.hasAttribute('aria-live')).toBe(false);

      vi.spyOn(chrome.runtime, 'sendMessage').mockRejectedValueOnce(new Error('Service worker offline'));
      await (controller as unknown as { refreshTasks: () => Promise<void> })['refreshTasks']();
      expect(assertive.textContent).toBe('Could not load downloads: Service worker offline');
    });

    it('announces newly failed tasks once assertively without replaying historic errors on load or tab switch', () => {
      const { doc } = setupDashboardDom();
      const assertive = doc.getElementById(ASSERTIVE_ANNOUNCER_ID)!;
      const controller = new DashboardController();
      (controller as unknown as { bindEvents: () => void })['bindEvents']();

      const historicFailed = makeTask({
        id: 't-old',
        title: 'Old Failed Video',
        state: 'failed',
        errorCode: 'DISK_FULL',
        error: 'No space left',
      });
      const activeTask = makeTask({ id: 't-live', title: 'Current Lecture', state: 'downloading' });

      // Initial load seeds historic failure silently
      (controller as unknown as { applyTasks: (t: DownloadTask[]) => void })['applyTasks']([
        historicFailed,
        activeTask,
      ]);
      expect(assertive.textContent).toBe('');

      // Active task transitions to failed -> announced once assertively
      const newlyFailed = { ...activeTask, state: 'failed' as const, errorCode: 'HTTP_403', error: 'Forbidden' };
      (controller as unknown as { applyTasks: (t: DownloadTask[]) => void })['applyTasks']([
        historicFailed,
        newlyFailed,
      ]);
      expect(assertive.textContent).toContain('Download failed for Current Lecture:');

      // Clear assertive region and switch filter tabs -> must NOT replay old errors
      clearAnnouncements();
      doc.getElementById('tab-failed')!.click();
      doc.getElementById('tab-all')!.click();
      doc.getElementById('tab-failed')!.click();
      expect(assertive.textContent).toBe('');

      // Subsequent poll with identical failure must NOT replay
      (controller as unknown as { applyTasks: (t: DownloadTask[]) => void })['applyTasks']([
        historicFailed,
        newlyFailed,
      ]);
      expect(assertive.textContent).toBe('');
    });
  });

  // =========================================================================
  // 5. Settings announcements
  // =========================================================================
  describe('Settings announcements', () => {
    function setupSettingsDom() {
      const env = createMockDocument();
      const ids = [
        'settings-save-toast',
        'settings-save-error',
        'settings-save-error-text',
        'settings-loading',
        'settings-error-banner',
        'settings-error-text',
        'companion-test-error',
        'companion-test-error-text',
        'diag-extension-id',
        'companion-help-ext-id',
        'companion-install-cmd',
        'btn-copy-extension-id',
        'btn-copy-install-cmd',
        'btn-clear-cache',
        'diag-cache-size',
      ];
      for (const id of ids) {
        const tag = id.startsWith('btn-') ? 'button' : 'div';
        const el = env.register(id, tag);
        if (id === 'settings-save-toast' || id === 'settings-save-error' || id === 'companion-test-error') {
          el.classList.add('hidden');
        }
      }
      env.doc.getElementById('companion-install-cmd')!.textContent = './scripts/install-macos.sh test-ext-id';
      env.doc.getElementById('btn-clear-cache')!.textContent = 'Clear Cache';

      Object.defineProperty(globalThis, 'navigator', {
        value: {
          clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
          userAgent: 'Macintosh',
        },
        configurable: true,
      });

      initAnnouncer();
      return env;
    }

    it('announces copy buttons, clear cache outcomes, save toast/error, and companion test error', async () => {
      const { doc } = setupSettingsDom();
      (chrome.runtime as { id?: string }).id = 'test-extension-id';
      const polite = doc.getElementById(POLITE_ANNOUNCER_ID)!;
      const assertive = doc.getElementById(ASSERTIVE_ANNOUNCER_ID)!;
      const controller = new SettingsController();
      (controller as unknown as { bindEvents: () => void })['bindEvents']();
      controller.renderExtensionId();

      // Copy Extension ID
      doc.getElementById('btn-copy-extension-id')!.click();
      await Promise.resolve();
      expect(polite.textContent).toBe('Extension ID copied to clipboard.');

      // Copy Install Command
      doc.getElementById('btn-copy-install-cmd')!.click();
      await Promise.resolve();
      expect(polite.textContent).toBe('Companion install command copied to clipboard.');

      // Clear Cache success
      const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
      sendSpy.mockResolvedValueOnce({ ok: true, data: { removed: 3, freedBytes: 1024 } } as never);
      const clearBtn = doc.getElementById('btn-clear-cache')!;
      clearBtn.click();
      expect(polite.textContent).toBe('Clearing temporary cache...');
      await vi.advanceTimersByTimeAsync(0);
      expect(polite.textContent).toBe('Temporary cache cleared.');

      // Reset disabled state for next click
      await vi.advanceTimersByTimeAsync(1600);
      clearBtn.disabled = false;

      // Clear Cache error response
      sendSpy.mockResolvedValueOnce({ ok: false, error: 'Host busy' } as never);
      clearBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(assertive.textContent).toBe('Error clearing temporary cache: Host busy');

      await vi.advanceTimersByTimeAsync(1600);
      clearBtn.disabled = false;

      // Clear Cache rejection
      sendSpy.mockRejectedValueOnce(new Error('Disconnected'));
      clearBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(assertive.textContent).toBe('Failed to clear temporary cache.');

      // showSaveToast
      (controller as unknown as { showSaveToast: () => void })['showSaveToast']();
      expect(polite.textContent).toBe('Settings saved.');

      // showSaveError
      (controller as unknown as { showSaveError: (msg: string) => void })['showSaveError']('Quota exceeded');
      expect(assertive.textContent).toBe('Could not save settings: Quota exceeded Your change was reverted.');

      // setCompanionTestError
      (controller as unknown as { setCompanionTestError: (msg: string | null) => void })['setCompanionTestError'](
        'Host unreachable',
      );
      expect(assertive.textContent).toBe('Connection test failed: Host unreachable');
    });
  });
});
