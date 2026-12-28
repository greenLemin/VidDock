import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, MediaItem, NativeStatus, PopupState, Quality } from '@viddock/shared';
import { DashboardController } from '../src/dashboard/index.ts';
import { PopupController, defaultSubtitleSelection, selectPreferredQuality } from '../src/popup/index.ts';
import { computeReconnectDelay } from '../src/ui/formatters.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface MockElement {
  id?: string;
  tagName: string;
  className: string;
  textContent: string;
  title: string;
  disabled?: boolean;
  value?: string;
  selected?: boolean;
  style: Record<string, string>;
  children: MockElement[];
  attributes: Map<string, string>;
  listeners: Map<string, ((e?: unknown) => void)[]>;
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
  removeChild: (child: MockElement) => MockElement;
  querySelector: (sel: string) => MockElement | null;
  querySelectorAll: (sel: string) => MockElement[];
  addEventListener: (event: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (event: { type: string; preventDefault?: () => void; [key: string]: unknown }) => void;
  innerHTML: string;
  click?: () => void;
  focus?: () => void;
}

function matchesSelector(el: MockElement, sel: string): boolean {
  if (sel === '*') return true;
  if (sel.includes(':not(')) {
    const m = /^(.*?):not\((.*?)\)$/.exec(sel);
    if (m) {
      const baseSel = m[1]?.trim();
      const notSel = m[2]?.trim();
      if (baseSel && !matchesSelector(el, baseSel)) return false;
      if (notSel && matchesSelector(el, notSel)) return false;
      return true;
    }
  }
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  if (sel.includes('.')) {
    const [tag, ...classes] = sel.split('.');
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    return classes.every((c) => el.classList.contains(c));
  }
  if (sel.startsWith('[') && sel.endsWith(']')) {
    const attrExp = sel.slice(1, -1);
    if (attrExp.includes('=')) {
      const [attrName, rawVal] = attrExp.split('=');
      const val = (rawVal ?? '').replace(/^["']|["']$/g, '');
      return el.getAttribute(attrName ?? '') === val;
    }
    return el.getAttribute(attrExp) !== null;
  }
  return el.tagName.toLowerCase() === sel.toLowerCase();
}

function createMockElement(id = '', tagName = 'div'): MockElement {
  let classes = new Set<string>();
  const attributes = new Map<string, string>();
  const listeners = new Map<string, ((e?: unknown) => void)[]>();
  const children: MockElement[] = [];
  const style: Record<string, string> = {};
  let innerHtml = '';

  const el: MockElement = {
    id,
    tagName,
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val: string) {
      classes = new Set(val.split(/\s+/).filter(Boolean));
    },
    textContent: '',
    title: '',
    style,
    children,
    attributes,
    listeners,
    classList: {
      add: (...tokens: string[]) => tokens.forEach((t) => classes.add(t)),
      remove: (...tokens: string[]) => tokens.forEach((t) => classes.delete(t)),
      toggle: (token: string, force?: boolean) => {
        if (force === true) {
          classes.add(token);
          return true;
        }
        if (force === false) {
          classes.delete(token);
          return false;
        }
        if (classes.has(token)) {
          classes.delete(token);
          return false;
        }
        classes.add(token);
        return true;
      },
      contains: (token: string) => classes.has(token),
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    hasAttribute: (name: string) => attributes.has(name),
    removeAttribute: (name: string) => {
      attributes.delete(name);
    },
    appendChild: (child: MockElement) => {
      children.push(child);
      return child;
    },
    removeChild: (child: MockElement) => {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      return child;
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
    dispatchEvent: (event: { type: string; preventDefault?: () => void; [key: string]: unknown }) => {
      const list = listeners.get(event.type) || [];
      for (const fn of list) fn(event);
    },
    get innerHTML() {
      return innerHtml;
    },
    set innerHTML(val: string) {
      innerHtml = val;
      if (val === '') {
        children.length = 0;
      }
    },
    click: () => {
      el.dispatchEvent({ type: 'click' });
    },
    focus: () => {},
  };

  return el;
}

describe('Popup Controller & Host Warning Tests', () => {
  const elements = new Map<string, MockElement>();
  const docListeners = new Map<string, ((e?: unknown) => void)[]>();

  beforeEach(() => {
    elements.clear();
    docListeners.clear();

    const ids = [
      'popup-root',
      'host-status-pill',
      'host-status-text',
      'host-status-live',
      'popup-loading',
      'popup-error-banner',
      'popup-error-text',
      'btn-popup-retry',
      'popup-reconnect-status',
      'dashboard-loading',
      'dashboard-error-banner',
      'dashboard-error-text',
      'btn-dashboard-retry',
      'dashboard-reconnect-status',
      'tasks-container',
      'dashboard-empty-state',
      'tab-all',
      'tab-active',
      'tab-queued',
      'tab-completed',
      'tab-failed',
      'ffmpeg-warning-banner',
      'link-setup-ffmpeg',
      'btn-open-dashboard',
      'btn-open-settings',
      'btn-refresh-media',
      'btn-empty-rescan',
      'btn-download-all',
      'dock-view-all',
      'media-count',
      'media-list',
      'empty-state',
      'tasks-summary-dock',
      'dock-task-count',
      'dock-task-speed',
      'dock-progress-fill',
      'onboarding-modal',
      'btn-onboarding-dismiss',
    ];

    for (const id of ids) {
      const el = createMockElement(id);
      if (
        id === 'btn-download-all' ||
        id === 'ffmpeg-warning-banner' ||
        id === 'empty-state' ||
        id === 'dashboard-empty-state' ||
        id === 'popup-error-banner' ||
        id === 'popup-reconnect-status' ||
        id === 'dashboard-error-banner' ||
        id === 'dashboard-reconnect-status'
      ) {
        el.classList.add('hidden');
      }
      if (id === 'onboarding-modal') {
        el.classList.add('hidden');
        el.setAttribute('role', 'dialog');
        el.setAttribute('aria-modal', 'true');
      }
      elements.set(id, el);
    }

    for (const filter of ['all', 'active', 'queued', 'completed', 'failed']) {
      elements.get(`tab-${filter}`)?.setAttribute('data-filter', filter);
    }
    elements.get('tasks-container')?.setAttribute('role', 'tabpanel');

    const mockDocument = {
      getElementById: (id: string) => elements.get(id) || null,
      querySelectorAll: (sel: string) => {
        const matches: MockElement[] = [];
        for (const el of elements.values()) {
          if (matchesSelector(el, sel)) matches.push(el);
          matches.push(...el.querySelectorAll(sel));
        }
        return matches;
      },
      querySelector: (sel: string) => {
        for (const el of elements.values()) {
          if (matchesSelector(el, sel)) return el;
          const found = el.querySelector(sel);
          if (found) return found;
        }
        return null;
      },
      createElement: (tag: string) => createMockElement('', tag),
      addEventListener: (event: string, fn: (e?: unknown) => void) => {
        const list = docListeners.get(event) || [];
        list.push(fn);
        docListeners.set(event, list);
      },
      dispatchEvent: (event: { type: string; preventDefault?: () => void; [key: string]: unknown }) => {
        const list = docListeners.get(event.type) || [];
        for (const fn of list) fn(event);
      },
    };

    (globalThis as unknown as { document: unknown }).document = mockDocument;
    setupChromeMock();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders FFmpeg Missing warning pill and displays warning banner when host is connected without FFmpeg', () => {
    const controller = new PopupController();
    const statusWithoutFfmpeg: NativeStatus = {
      connected: true,
      version: '1.0.0',
      platform: 'darwin',
      ffmpeg: undefined,
      ffprobe: undefined,
    };

    controller.renderHostStatus(statusWithoutFfmpeg);

    const pill = elements.get('host-status-pill')!;
    const label = elements.get('host-status-text')!;
    const warningBanner = elements.get('ffmpeg-warning-banner')!;

    expect(pill.classList.contains('status-warning')).toBe(true);
    expect(label.textContent).toBe('FFmpeg Missing');
    expect(warningBanner.classList.contains('hidden')).toBe(false);
    expect(pill.title).toContain('FFmpeg is not installed');
    expect(pill.getAttribute('aria-label')).toContain('FFmpeg missing');
    expect(elements.get('host-status-live')!.textContent).toContain('FFmpeg missing');
  });

  it('renders Host version connected pill and hides warning banner when FFmpeg is present', () => {
    const controller = new PopupController();
    const statusWithFfmpeg: NativeStatus = {
      connected: true,
      version: '1.0.0',
      platform: 'darwin',
      ffmpeg: '/opt/homebrew/bin/ffmpeg',
      ffprobe: '/opt/homebrew/bin/ffprobe',
    };

    controller.renderHostStatus(statusWithFfmpeg);

    const pill = elements.get('host-status-pill')!;
    const label = elements.get('host-status-text')!;
    const warningBanner = elements.get('ffmpeg-warning-banner')!;

    expect(pill.classList.contains('status-connected')).toBe(true);
    expect(label.textContent).toBe('Connected');
    expect(warningBanner.classList.contains('hidden')).toBe(true);
    expect(pill.getAttribute('aria-label')).toContain('Connected (v1.0.0)');
    expect(elements.get('host-status-live')!.textContent).toContain('Connected');
  });

  it('updates the host pill accessible name and live announcement when the state changes', () => {
    const controller = new PopupController();
    controller.renderHostStatus({
      connected: false,
      error: 'Host process not running',
    });

    const pill = elements.get('host-status-pill')!;
    const label = elements.get('host-status-text')!;
    const live = elements.get('host-status-live')!;
    expect(label.textContent).toBe('Offline');
    expect(pill.getAttribute('aria-label')).toContain('Offline');
    expect(live.textContent).toContain('Offline');

    controller.renderHostStatus({
      connected: true,
      version: '2.0.0',
      ffmpeg: '/usr/local/bin/ffmpeg',
      ffprobe: '/usr/local/bin/ffprobe',
    });
    expect(label.textContent).toBe('Connected');
    expect(pill.getAttribute('aria-label')).toContain('Connected (v2.0.0)');
    expect(live.textContent).toContain('Connected, version 2.0.0');
  });

  it('verifies apps/extension/src/popup/index.html includes required warning banner and setup link', () => {
    const htmlPath = path.resolve(__dirname, '../src/popup/index.html');
    const htmlContent = fs.readFileSync(htmlPath, 'utf8');

    expect(htmlContent).toContain('id="ffmpeg-warning-banner"');
    expect(htmlContent).toContain('id="link-setup-ffmpeg"');
    expect(htmlContent).toContain('FFmpeg not found');
  });

  it('shows a loading state then an accessible error banner with Retry when getState fails', async () => {
    const htmlPath = path.resolve(__dirname, '../src/popup/index.html');
    const htmlContent = fs.readFileSync(htmlPath, 'utf8');
    expect(htmlContent).toMatch(/id="popup-error-banner"[^>]*role="alert"/);
    expect(htmlContent).toMatch(/id="popup-loading"[^>]*role="status"/);

    const controller = new PopupController();
    const loading = elements.get('popup-loading')!;
    const errorBanner = elements.get('popup-error-banner')!;
    const errorText = elements.get('popup-error-text')!;
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
    sendSpy.mockRejectedValueOnce(new Error('Background unavailable'));

    await (controller as unknown as { refreshState: () => Promise<void> })['refreshState']();

    expect(loading.classList.contains('hidden')).toBe(true);
    expect(errorBanner.classList.contains('hidden')).toBe(false);
    expect(errorText.textContent).toContain('Background unavailable');

    sendSpy.mockResolvedValueOnce({
      ok: true,
      data: {
        tabId: 1,
        tabTitle: 'Test',
        tabUrl: 'https://example.com',
        items: [],
        tasks: [],
        settings: {},
        native: { connected: false },
        scanning: false,
      },
    } as never);
    await (controller as unknown as { retryLoad: () => Promise<void> })['retryLoad']();

    expect(loading.classList.contains('hidden')).toBe(true);
    expect(errorBanner.classList.contains('hidden')).toBe(true);
  });

  it('shows and clears the Reconnecting status while the popup port is down', async () => {
    vi.useFakeTimers();
    const controller = new PopupController();
    const reconnectStatus = elements.get('popup-reconnect-status')!;
    const connectSpy = vi.spyOn(chrome.runtime, 'connect');

    (controller as unknown as { connectStreamingPort: () => void })['connectStreamingPort']();
    const port = connectSpy.mock.results[0]!.value as unknown as { simulateDisconnect: () => void };
    port.simulateDisconnect();
    expect(reconnectStatus.classList.contains('hidden')).toBe(false);

    await vi.advanceTimersByTimeAsync(500);
    expect(connectSpy).toHaveBeenCalledTimes(2);
    const reconnectedPort = connectSpy.mock.results[1]!.value as unknown as {
      simulateReceive: (msg: unknown) => void;
    };
    reconnectedPort.simulateReceive({ type: 'snapshot', tasks: [] });
    expect(reconnectStatus.classList.contains('hidden')).toBe(true);
    controller.dispose();
  });

  it('polls nativeStatus while open and updates the pill and live region after a host disconnect', async () => {
    vi.useFakeTimers();
    const controller = new PopupController();
    (controller as unknown as { state: Partial<PopupState> }).state = {
      tabId: 1,
      items: [],
      tasks: [],
      native: {
        connected: true,
        version: '1.0.0',
        ffmpeg: '/opt/homebrew/bin/ffmpeg',
        ffprobe: '/opt/homebrew/bin/ffprobe',
      },
    };

    const statusSequence: NativeStatus[] = [
      {
        connected: true,
        version: '1.0.0',
        ffmpeg: '/opt/homebrew/bin/ffmpeg',
        ffprobe: '/opt/homebrew/bin/ffprobe',
      },
      { connected: false, error: 'Host process exited' },
    ];
    let statusCalls = 0;
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string }).type === 'nativeStatus') {
        const data = statusSequence[Math.min(statusCalls, statusSequence.length - 1)]!;
        statusCalls += 1;
        return { ok: true, data } as never;
      }
      return { ok: true } as never;
    });

    const pill = elements.get('host-status-pill')!;
    const label = elements.get('host-status-text')!;
    const live = elements.get('host-status-live')!;

    (controller as unknown as { startNativeStatusPolling: () => void })['startNativeStatusPolling']();
    await vi.advanceTimersByTimeAsync(2000);
    expect(label.textContent).toBe('Connected');
    expect(pill.classList.contains('status-connected')).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);
    expect(label.textContent).toBe('Offline');
    expect(pill.classList.contains('status-disconnected')).toBe(true);
    expect(live.textContent).toContain('Offline');

    controller.dispose();
    const callsAtDispose = statusCalls;
    await vi.advanceTimersByTimeAsync(10000);
    expect(statusCalls).toBe(callsAtDispose);
  });

  it('shows and clears the dashboard getState error banner with Retry', async () => {
    const dashboard = new DashboardController();
    const errorBanner = elements.get('dashboard-error-banner')!;
    const errorText = elements.get('dashboard-error-text')!;
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockRejectedValueOnce(new Error('Service offline'));

    await (dashboard as unknown as { refreshTasks: () => Promise<void> })['refreshTasks']();
    expect(errorBanner.classList.contains('hidden')).toBe(false);
    expect(errorText.textContent).toContain('Service offline');

    sendSpy.mockResolvedValueOnce({ ok: true, data: { tasks: [] } } as never);
    await (dashboard as unknown as { retryLoad: () => Promise<void> })['retryLoad']();
    expect(errorBanner.classList.contains('hidden')).toBe(true);
    dashboard.dispose();
  });

  it('implements the dashboard ARIA tab pattern with roving tabindex', () => {
    const htmlPath = path.resolve(__dirname, '../src/dashboard/index.html');
    const htmlContent = fs.readFileSync(htmlPath, 'utf8');
    expect(htmlContent).toContain('role="tablist"');
    expect(htmlContent).toContain('aria-controls="tasks-container"');
    expect(htmlContent).toMatch(/id="tasks-container"[^>]*role="tabpanel"/);

    const dashboard = new DashboardController();
    const tabs = ['all', 'active', 'queued', 'completed', 'failed'].map((filter) =>
      elements.get(`tab-${filter}`)!,
    ) as unknown as HTMLButtonElement[];

    (
      dashboard as unknown as {
        setFilter: (filter: string, tabs: HTMLButtonElement[]) => void;
      }
    )['setFilter']('failed', tabs);

    expect(tabs[0]!.getAttribute('aria-selected')).toBe('false');
    expect(tabs[4]!.getAttribute('aria-selected')).toBe('true');
    expect((tabs[0] as unknown as { tabIndex: number }).tabIndex).toBe(-1);
    expect((tabs[4] as unknown as { tabIndex: number }).tabIndex).toBe(0);
    expect(elements.get('tasks-container')!.getAttribute('aria-labelledby')).toBe('tab-failed');
  });

  it('hides Pause for active live tasks and keeps only Stop & Save and Cancel', () => {
    const dashboard = new DashboardController();
    const liveTask: DownloadTask = {
      id: 'task-live-actions',
      title: 'Live Campus Broadcast',
      state: 'downloading',
      engine: 'native',
      kind: 'hls',
      sourceUrl: 'https://example.edu/live/master.m3u8',
      pageUrl: 'https://example.edu/live',
      isLive: true,
      progress: {
        bytesDownloaded: 1024,
        bytesPerSec: 512,
        segmentsDone: 1,
        segmentsTotal: 0,
        percent: 10,
        elapsedMs: 2000,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const liveCard = (dashboard as unknown as { createTaskCard: (task: DownloadTask) => MockElement })[
      'createTaskCard'
    ](liveTask);
    const liveLabels = liveCard.querySelectorAll('button').map((button) => button.textContent);
    expect(liveLabels).toContain('Stop & Save');
    expect(liveLabels).toContain('Cancel');
    expect(liveLabels).not.toContain('Pause');

    const downloadCard = (dashboard as unknown as { createTaskCard: (task: DownloadTask) => MockElement })[
      'createTaskCard'
    ]({ ...liveTask, id: 'task-download-actions', isLive: false });
    const downloadLabels = downloadCard.querySelectorAll('button').map((button) => button.textContent);
    expect(downloadLabels).toContain('Pause');
    expect(downloadLabels).toContain('Cancel');
    expect(downloadLabels).not.toContain('Stop & Save');
  });

  it('labels per-card quality and subtitle selects with the media title', () => {
    const controller = new PopupController();
    const item: MediaItem = {
      id: 'labelled-card',
      url: 'https://example.com/video.m3u8',
      pageUrl: 'https://example.com',
      tabId: 1,
      title: 'Accessible Media Title',
      kind: 'hls',
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      qualities: [{ id: 'q720', label: '720p', ref: 'https://example.com/720.m3u8', height: 720 }],
      audioTracks: [],
      subtitles: [{ id: 'en', label: 'English', language: 'en', url: 'https://example.com/en.vtt', format: 'vtt' }],
      detectedAt: Date.now(),
    };

    const card = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement })['createMediaCard'](
      item,
    );

    expect(card.querySelector('select.select-apple')?.getAttribute('aria-label')).toBe(
      'Select quality for Accessible Media Title',
    );
    expect(card.querySelector('select.subtitle-select')?.getAttribute('aria-label')).toBe(
      'Subtitles for Accessible Media Title',
    );
  });

  it('sends subtitleIds for a Mediasite presentation group from the chosen subtitle', async () => {
    const controller = new PopupController();
    const groupId = 'group_subtitles';
    const primary: MediaItem = {
      id: 'group_primary',
      url: 'https://example.com/primary.m3u8',
      pageUrl: 'https://example.com/mediasite',
      tabId: 1,
      title: 'Group Lecture - Primary video',
      kind: 'hls',
      source: 'mediasite',
      groupId,
      hasVideo: true,
      hasAudio: true,
      qualities: [{ id: 'q720', label: '720p', ref: 'https://example.com/720.m3u8', height: 720 }],
      audioTracks: [],
      subtitles: [
        { id: 'en', label: 'English', language: 'en', url: 'https://example.com/en.vtt', format: 'vtt' },
        { id: 'es', label: 'Spanish', language: 'es', url: 'https://example.com/es.vtt', format: 'vtt' },
      ],
      detectedAt: Date.now(),
    };
    const secondary: MediaItem = { ...primary, id: 'group_secondary', title: 'Group Lecture - Slides' };
    (controller as unknown as { state: Partial<PopupState> }).state = {
      items: [primary, secondary],
      tasks: [],
      settings: { subtitleMode: 'separate', preferredQuality: 'best' } as PopupState['settings'],
    };

    const card = (
      controller as unknown as {
        createMediasitePresentationCard: (groupId: string, items: MediaItem[]) => MockElement;
      }
    )['createMediasitePresentationCard'](groupId, [primary, secondary]);

    const subSelect = card.querySelector('select.subtitle-select')!;
    expect(subSelect.getAttribute('aria-label')).toBe('Subtitles for Group Lecture');
    subSelect.value = 'es';
    subSelect.dispatchEvent({ type: 'change' });

    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
    const btn = card.querySelector('button.btn-primary')!;
    btn.dispatchEvent({ type: 'click' });

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith({
        type: 'startDownload',
        params: expect.objectContaining({
          itemId: 'group_primary',
          selectedSubtitles: 'es',
          subtitleIds: ['es'],
        }),
      });
    });
  });

  it('escapes item ids before interpolating them into CSS selectors', async () => {
    const escapeSpy = vi.fn((value: string) => value.replace(/["\\]/g, '\\$&'));
    const globalWithCss = globalThis as unknown as { CSS?: { escape: (value: string) => string } };
    const previousCss = globalWithCss.CSS;
    globalWithCss.CSS = { escape: escapeSpy };
    try {
      const controller = new PopupController();
      const item: MediaItem = {
        id: 'item-"quoted"',
        url: 'https://example.com/video.mp4',
        pageUrl: 'https://example.com',
        tabId: 1,
        title: 'Quoted Id',
        kind: 'direct',
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        qualities: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now(),
      };
      (controller as unknown as { state: Partial<PopupState> }).state = { items: [item], tasks: [] };

      await (controller as unknown as { downloadMediaItem: (item: MediaItem) => Promise<void> })['downloadMediaItem'](
        item,
      );

      expect(escapeSpy).toHaveBeenCalledWith(item.id);
    } finally {
      globalWithCss.CSS = previousCss;
    }
  });

  it('shows #btn-download-all when 2+ media streams are present and queues downloads on click', async () => {
    const controller = new PopupController();
    const btnDownloadAll = elements.get('btn-download-all')!;

    // 1 item: button remains hidden
    const singleItemState: Partial<PopupState> = {
      items: [
        {
          id: 'item-1',
          url: 'https://example.com/stream1.m3u8',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Video 1',
          kind: 'hls',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ],
      tasks: [],
    };
    (controller as unknown as { state: PopupState }).state = singleItemState as PopupState;
    (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

    expect(btnDownloadAll.classList.contains('hidden')).toBe(true);

    // 2 items: button becomes visible
    const multiItemState: Partial<PopupState> = {
      items: [
        {
          id: 'item-1',
          url: 'https://example.com/stream1.m3u8',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Video 1',
          kind: 'hls',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'item-2',
          url: 'https://example.com/stream2.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Video 2',
          kind: 'direct',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ],
      tasks: [],
    };
    (controller as unknown as { state: PopupState }).state = multiItemState as PopupState;
    (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

    expect(btnDownloadAll.classList.contains('hidden')).toBe(false);

    // Click triggers queueing downloads
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
    btnDownloadAll.dispatchEvent({ type: 'click' });

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'startDownload',
          params: expect.objectContaining({ itemId: 'item-1' }),
        }),
      );
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'startDownload',
          params: expect.objectContaining({ itemId: 'item-2' }),
        }),
      );
    });
  });

  it('does not offer Audio Only for a video-only direct file without separate audio tracks', () => {
    const controller = new PopupController();
    const videoItem: MediaItem = {
      id: 'video-stream',
      url: 'https://example.com/video.mp4',
      pageUrl: 'https://example.com',
      tabId: 1,
      title: 'Sample Video Track',
      kind: 'direct',
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      qualities: [
        { id: '1080p', label: '1080p', ref: 'https://example.com/1080p.mp4', height: 1080 },
        { id: '720p', label: '720p', ref: 'https://example.com/720p.mp4', height: 720 },
      ],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };

    const card = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement })['createMediaCard'](
      videoItem,
    );

    const select = card.querySelector('select.select-apple');
    expect(select).not.toBeNull();

    const options = select!.querySelectorAll('option');
    const audioOnlyOpt = options.find((opt) => opt.value === 'audio-only');

    expect(audioOnlyOpt).toBeUndefined();
  });

  it('offers Audio Only when a video item exposes separate audio tracks', () => {
    const controller = new PopupController();
    const item: MediaItem = {
      id: 'video-with-audio-track',
      url: 'https://example.com/master.m3u8',
      pageUrl: 'https://example.com',
      tabId: 1,
      title: 'Video With Separate Audio',
      kind: 'hls',
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      qualities: [{ id: 'q1080', label: '1080p', ref: 'https://example.com/1080.m3u8', height: 1080 }],
      audioTracks: [{ id: 'a1', label: 'English', ref: 'https://example.com/audio.m3u8' }],
      subtitles: [],
      detectedAt: Date.now(),
    };

    const card = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement })['createMediaCard'](
      item,
    );
    const select = card.querySelector('select.select-apple');
    const audioOnlyOpt = select!.querySelectorAll('option').find((opt) => opt.value === 'audio-only');

    expect(audioOnlyOpt).toBeDefined();
    expect(audioOnlyOpt?.textContent).toBe('Audio Only (M4A)');
  });

  it('sends the audio-only selection through qualityId, selectedQuality, and audioOnly', async () => {
    const controller = new PopupController();
    const item: MediaItem = {
      id: 'audio-download-item',
      url: 'https://example.com/master.m3u8',
      pageUrl: 'https://example.com',
      tabId: 1,
      title: 'Lecture With Audio Rendition',
      kind: 'hls',
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      qualities: [{ id: 'q1080', label: '1080p', ref: 'https://example.com/1080.m3u8', height: 1080 }],
      audioTracks: [{ id: 'a1', label: 'English', ref: 'https://example.com/audio.m3u8' }],
      subtitles: [],
      detectedAt: Date.now(),
    };
    (controller as unknown as { state: Partial<PopupState> }).state = {
      items: [item],
      tasks: [],
      settings: {
        preferredQuality: 'best',
        subtitleMode: 'separate',
        dualStreamLayout: 'side-by-side',
      } as PopupState['settings'],
    };

    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
    const card = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement })['createMediaCard'](
      item,
    );
    const select = card.querySelector('select.select-apple')!;
    select.value = 'audio-only';
    select.dispatchEvent({ type: 'change' });

    const btn = card.querySelector('button.btn-primary')!;
    btn.dispatchEvent({ type: 'click' });

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith({
        type: 'startDownload',
        params: expect.objectContaining({
          itemId: 'audio-download-item',
          qualityId: 'audio-only',
          selectedQuality: 'audio-only',
          audioOnly: true,
        }),
      });
    });
  });

  it('offers Audio Only for an item that has no video stream', () => {
    const controller = new PopupController();
    const item: MediaItem = {
      id: 'audio-only-item',
      url: 'https://example.com/podcast.mp3',
      pageUrl: 'https://example.com',
      tabId: 1,
      title: 'Podcast Audio',
      kind: 'direct',
      source: 'network',
      hasVideo: false,
      hasAudio: true,
      qualities: [],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };

    const card = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement })['createMediaCard'](
      item,
    );
    const select = card.querySelector('select.select-apple');
    const audioOnlyOpt = select!.querySelectorAll('option').find((opt) => opt.value === 'audio-only');

    expect(audioOnlyOpt).toBeDefined();
  });

  it('selects the preferred quality with exact, closest-lower, and best-available fallbacks', () => {
    const qualities: Quality[] = [
      { id: 'q1080', label: '1080p', height: 1080, ref: 'a' },
      { id: 'q720', label: '720p', height: 720, ref: 'b' },
      { id: 'q480', label: '480p', height: 480, ref: 'c' },
      { id: 'q360', label: '360p', height: 360, ref: 'd' },
    ];

    expect(selectPreferredQuality(qualities, 'best')?.id).toBe('q1080');
    expect(selectPreferredQuality(qualities, 720)?.id).toBe('q720');
    expect(selectPreferredQuality(qualities, 600)?.id).toBe('q480');
    expect(selectPreferredQuality(qualities, 360)?.id).toBe('q360');
    expect(selectPreferredQuality(qualities, 240)?.id).toBe('q1080');
    expect(selectPreferredQuality([], 720)).toBeUndefined();
    expect(selectPreferredQuality([{ id: 'only', label: 'Default', ref: 'x' }], 1080)?.id).toBe('only');
  });

  it('defaults the subtitle selector from settings and keeps per-item choices across re-renders', () => {
    expect(defaultSubtitleSelection('none')).toBe('none');
    expect(defaultSubtitleSelection('separate')).toBe('all');
    expect(defaultSubtitleSelection('embed')).toBe('all');
    expect(defaultSubtitleSelection(undefined)).toBe('all');

    const controller = new PopupController();
    const item: MediaItem = {
      id: 'subtitle-item',
      url: 'https://example.com/video.m3u8',
      pageUrl: 'https://example.com',
      tabId: 1,
      title: 'Subtitled Video',
      kind: 'hls',
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      qualities: [{ id: 'q720', label: '720p', ref: 'https://example.com/720.m3u8', height: 720 }],
      audioTracks: [],
      subtitles: [{ id: 'en', label: 'English', language: 'en', url: 'https://example.com/en.vtt', format: 'vtt' }],
      detectedAt: Date.now(),
    };
    (controller as unknown as { state: Partial<PopupState> }).state = {
      items: [item],
      tasks: [],
      settings: { subtitleMode: 'none', preferredQuality: 720 } as PopupState['settings'],
    };

    const firstCard = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement })[
      'createMediaCard'
    ](item);
    const firstSelect = firstCard.querySelector('select.subtitle-select')!;
    expect(firstSelect.querySelectorAll('option').find((opt) => opt.selected)?.value).toBe('none');

    firstSelect.value = 'en';
    firstSelect.dispatchEvent({ type: 'change' });

    const secondCard = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement })[
      'createMediaCard'
    ](item);
    const secondSelect = secondCard.querySelector('select.subtitle-select')!;
    expect(secondSelect.querySelectorAll('option').find((opt) => opt.selected)?.value).toBe('en');
  });

  it('applies preferredQuality to the initial quality selector value', () => {
    const controller = new PopupController();
    const item: MediaItem = {
      id: 'quality-item',
      url: 'https://example.com/video.m3u8',
      pageUrl: 'https://example.com',
      tabId: 1,
      title: 'Quality Video',
      kind: 'hls',
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      qualities: [
        { id: 'q1080', label: '1080p', ref: 'a', height: 1080 },
        { id: 'q720', label: '720p', ref: 'b', height: 720 },
        { id: 'q480', label: '480p', ref: 'c', height: 480 },
      ],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };
    (controller as unknown as { state: Partial<PopupState> }).state = {
      items: [item],
      tasks: [],
      settings: { preferredQuality: 720 } as PopupState['settings'],
    };

    const card = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement })['createMediaCard'](
      item,
    );
    const select = card.querySelector('select.select-apple')!;
    expect(select.querySelectorAll('option').find((opt) => opt.selected)?.value).toBe('q720');
  });

  it('computes capped exponential reconnect backoff', () => {
    expect(computeReconnectDelay(0)).toBe(500);
    expect(computeReconnectDelay(1)).toBe(1000);
    expect(computeReconnectDelay(2)).toBe(2000);
    expect(computeReconnectDelay(4)).toBe(5000);
    expect(computeReconnectDelay(99)).toBe(5000);
    expect(computeReconnectDelay(-3)).toBe(500);
  });

  it('reconnects the popup port with exponential backoff and refreshes getState, without duplicate ports', async () => {
    vi.useFakeTimers();
    const controller = new PopupController();
    const connectSpy = vi.spyOn(chrome.runtime, 'connect');
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');

    (controller as unknown as { connectStreamingPort: () => void })['connectStreamingPort']();
    (controller as unknown as { connectStreamingPort: () => void })['connectStreamingPort']();
    expect(connectSpy).toHaveBeenCalledTimes(1);

    const firstPort = connectSpy.mock.results[0]!.value as unknown as { simulateDisconnect: () => void };
    firstPort.simulateDisconnect();

    await vi.advanceTimersByTimeAsync(499);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy).toHaveBeenCalledWith({ type: 'getState' });

    const secondPort = connectSpy.mock.results[1]!.value as unknown as { simulateDisconnect: () => void };
    secondPort.simulateDisconnect();
    await vi.advanceTimersByTimeAsync(999);
    expect(connectSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectSpy).toHaveBeenCalledTimes(3);

    controller.dispose();
  });

  it('clears pending popup reconnect timers on dispose', async () => {
    vi.useFakeTimers();
    const controller = new PopupController();
    const connectSpy = vi.spyOn(chrome.runtime, 'connect');

    (controller as unknown as { connectStreamingPort: () => void })['connectStreamingPort']();
    const port = connectSpy.mock.results[0]!.value as unknown as { simulateDisconnect: () => void };
    port.simulateDisconnect();
    controller.dispose();

    await vi.advanceTimersByTimeAsync(5000);
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  it('dashboard reconnects after disconnect, polls while active, and stops polling when healthy and idle', async () => {
    vi.useFakeTimers();
    const activeTask: DownloadTask = {
      id: 'task-active',
      title: 'Active Download',
      state: 'downloading',
      engine: 'native',
      kind: 'hls',
      sourceUrl: 'https://example.com/master.m3u8',
      pageUrl: 'https://example.com',
      progress: {
        bytesDownloaded: 1024,
        bytesPerSec: 512,
        segmentsDone: 1,
        segmentsTotal: 10,
        percent: 10,
        elapsedMs: 2000,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const sendSpy = vi
      .spyOn(chrome.runtime, 'sendMessage')
      .mockResolvedValue({ ok: true, data: { tasks: [activeTask] } } as never);
    const connectSpy = vi.spyOn(chrome.runtime, 'connect');
    const dashboard = new DashboardController();

    (dashboard as unknown as { connectStreamingPort: () => void })['connectStreamingPort']();
    (dashboard as unknown as { syncPolling: () => void })['syncPolling']();
    const port = connectSpy.mock.results[0]!.value as unknown as { simulateDisconnect: () => void };

    port.simulateDisconnect();
    await vi.advanceTimersByTimeAsync(500);
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy).toHaveBeenCalledWith({ type: 'getState' });

    // With an active task the dashboard continues polling even when the port
    // is healthy, so progress still updates if a port message is missed.
    const beforePoll = sendSpy.mock.calls.filter((call) => (call[0] as { type?: string })?.type === 'getState').length;
    await vi.advanceTimersByTimeAsync(1500);
    const afterPoll = sendSpy.mock.calls.filter((call) => (call[0] as { type?: string })?.type === 'getState').length;
    expect(afterPoll).toBeGreaterThan(beforePoll);

    (dashboard as unknown as { tasks: DownloadTask[] }).tasks = [];
    (dashboard as unknown as { syncPolling: () => void })['syncPolling']();
    const beforeIdle = sendSpy.mock.calls.filter((call) => (call[0] as { type?: string })?.type === 'getState').length;
    await vi.advanceTimersByTimeAsync(3000);
    const afterIdle = sendSpy.mock.calls.filter((call) => (call[0] as { type?: string })?.type === 'getState').length;
    expect(afterIdle).toBe(beforeIdle);

    dashboard.dispose();
  });

  it('verifies #onboarding-modal has role="dialog" and aria-modal="true", and Escape dismisses it', async () => {
    const htmlPath = path.resolve(__dirname, '../src/popup/index.html');
    const htmlContent = fs.readFileSync(htmlPath, 'utf8');

    expect(htmlContent).toMatch(/<div[^>]*id="onboarding-modal"[^>]*role="dialog"/);
    expect(htmlContent).toMatch(/<div[^>]*id="onboarding-modal"[^>]*aria-modal="true"/);

    const modal = elements.get('onboarding-modal')!;
    expect(modal.getAttribute('role')).toBe('dialog');
    expect(modal.getAttribute('aria-modal')).toBe('true');

    const controller = new PopupController();
    (controller as unknown as { bindStaticEvents: () => void })['bindStaticEvents']();

    // Modal is initially shown
    modal.classList.remove('hidden');
    expect(modal.classList.contains('hidden')).toBe(false);

    // Escape dismisses modal
    let defaultPrevented = false;
    (globalThis as unknown as { document: { dispatchEvent: (e: unknown) => void } }).document.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      preventDefault: () => {
        defaultPrevented = true;
      },
    });

    await vi.waitFor(() => {
      expect(modal.classList.contains('hidden')).toBe(true);
    });
    expect(defaultPrevented).toBe(true);

    const stored = await chrome.storage.local.get('hasSeenOnboarding');
    expect(stored.hasSeenOnboarding).toBe(true);
  });

  describe('Non-live media card task state synchronization', () => {
    const makeVodItem = (overrides: Partial<MediaItem> = {}): MediaItem => ({
      id: 'vod-1',
      url: 'https://cdn.example.com/lecture/master.m3u8',
      pageUrl: 'https://example.com/watch/1',
      tabId: 1,
      title: 'Intro to Algorithms',
      kind: 'hls',
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      qualities: [
        { id: 'q1080', label: '1080p', ref: 'https://cdn.example.com/lecture/1080.m3u8', height: 1080 },
        { id: 'q720', label: '720p', ref: 'https://cdn.example.com/lecture/720.m3u8', height: 720 },
      ],
      audioTracks: [],
      subtitles: [],
      detectedAt: 1000,
      ...overrides,
    });

    const makeMediasiteGroup = (): MediaItem[] => [
      {
        id: 'ms-cam',
        url: 'https://mediasite.edu/stream/camera.m3u8',
        pageUrl: 'https://mediasite.edu/play/pres-1',
        tabId: 1,
        title: 'CS101 Lecture 4 - Primary video',
        kind: 'hls',
        source: 'mediasite',
        groupId: 'pres-1',
        trackLabel: 'Camera',
        hasVideo: true,
        hasAudio: true,
        qualities: [{ id: 'q0', label: '720p', ref: 'https://mediasite.edu/stream/camera.m3u8', height: 720 }],
        audioTracks: [],
        subtitles: [],
        detectedAt: 1000,
      },
      {
        id: 'ms-slides',
        url: 'https://mediasite.edu/stream/slides.m3u8',
        pageUrl: 'https://mediasite.edu/play/pres-1',
        tabId: 1,
        title: 'CS101 Lecture 4 - Slides',
        kind: 'hls',
        source: 'mediasite',
        groupId: 'pres-1',
        trackLabel: 'Slides',
        hasVideo: true,
        hasAudio: false,
        qualities: [{ id: 'q0', label: '720p', ref: 'https://mediasite.edu/stream/slides.m3u8', height: 720 }],
        audioTracks: [],
        subtitles: [],
        detectedAt: 1001,
      },
    ];

    const makeTask = (overrides: Partial<DownloadTask> = {}): DownloadTask => ({
      id: 'task-1',
      title: 'Intro to Algorithms',
      state: 'queued',
      engine: 'native',
      kind: 'hls',
      sourceUrl: 'https://cdn.example.com/lecture/master.m3u8',
      pageUrl: 'https://example.com/watch/1',
      progress: {
        bytesDownloaded: 0,
        bytesPerSec: 0,
        segmentsDone: 0,
        segmentsTotal: 100,
        percent: 0,
        elapsedMs: 0,
      },
      createdAt: 1000,
      updatedAt: 1000,
      ...overrides,
    });

    it('renders queued, downloading, processing, paused, failed, completed, and cancelled states on VOD cards', () => {
      const controller = new PopupController();
      const item = makeVodItem();
      const setTasks = (tasks: DownloadTask[]) => {
        (controller as unknown as { state: Partial<PopupState> }).state = {
          tabId: 1,
          items: [item],
          tasks,
          native: { connected: true, version: '2.0.0', ffmpegAvailable: true } as NativeStatus,
          settings: {
            preferredQuality: 'best',
            subtitleMode: 'separate',
            dualStreamLayout: 'side-by-side',
          } as PopupState['settings'],
        };
      };
      const renderCard = () =>
        (controller as unknown as { createMediaCard: (m: MediaItem) => MockElement })['createMediaCard'](item);

      // Queued
      setTasks([makeTask({ state: 'queued' })]);
      let btn = renderCard().querySelector('button.card-task-btn')!;
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe('Queued');
      expect(btn.getAttribute('data-task-state')).toBe('queued');

      // Downloading with rounded percent
      setTasks([
        makeTask({
          state: 'downloading',
          progress: {
            bytesDownloaded: 4200,
            totalBytes: 10000,
            bytesPerSec: 500,
            segmentsDone: 42,
            segmentsTotal: 100,
            percent: 42.4,
            elapsedMs: 1000,
          },
        }),
      ]);
      btn = renderCard().querySelector('button.card-task-btn')!;
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe('Downloading 42%');

      // Processing
      setTasks([makeTask({ state: 'processing' })]);
      btn = renderCard().querySelector('button.card-task-btn')!;
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe('Processing...');

      // Paused
      setTasks([makeTask({ state: 'paused' })]);
      btn = renderCard().querySelector('button.card-task-btn')!;
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe('Paused');

      // Failed
      setTasks([makeTask({ state: 'failed', error: 'Network reset' })]);
      btn = renderCard().querySelector('button.card-task-btn--failed')!;
      expect(btn.disabled).toBeFalsy();
      expect(btn.textContent).toBe('Retry Download');
      expect(btn.title).toBe('Network reset');

      // Completed
      setTasks([makeTask({ state: 'completed' })]);
      const completedCard = renderCard();
      const badge = completedCard.querySelector('.card-task-status--completed')!;
      const redownloadBtn = completedCard.querySelector('button.card-task-redownload')!;
      expect(badge.textContent).toBe('Downloaded');
      expect(redownloadBtn.disabled).toBeFalsy();
      expect(redownloadBtn.textContent).toBe('Download Again');

      // Cancelled returns to default Download Video button
      setTasks([makeTask({ state: 'cancelled' })]);
      const cancelledCard = renderCard();
      expect(cancelledCard.querySelector('.card-task-btn')).toBeNull();
      expect(cancelledCard.querySelector('.card-task-completed-row')).toBeNull();
      const defaultBtn = cancelledCard.querySelector('button.btn-primary')!;
      expect(defaultBtn.disabled).toBeFalsy();
      expect(defaultBtn.innerHTML).toContain('Download Video');
    });

    it('matches tasks by request.tracks[].url and ranks active > queued > paused > failed > completed and newest updatedAt', () => {
      const controller = new PopupController();
      const item = makeVodItem();
      const setTasks = (tasks: DownloadTask[]) => {
        (controller as unknown as { state: Partial<PopupState> }).state = {
          tabId: 1,
          items: [item],
          tasks,
          native: { connected: true, version: '2.0.0', ffmpegAvailable: true } as NativeStatus,
          settings: {
            preferredQuality: 'best',
            subtitleMode: 'separate',
            dualStreamLayout: 'side-by-side',
          } as PopupState['settings'],
        };
      };
      const renderCard = () =>
        (controller as unknown as { createMediaCard: (m: MediaItem) => MockElement })['createMediaCard'](item);

      // Match via request.tracks[].url even when sourceUrl differs
      setTasks([
        makeTask({
          id: 'track-match',
          sourceUrl: 'https://cdn.example.com/other/manifest.m3u8',
          state: 'downloading',
          progress: {
            bytesDownloaded: 500,
            totalBytes: 1000,
            bytesPerSec: 100,
            segmentsDone: 5,
            segmentsTotal: 10,
            percent: 50,
            elapsedMs: 1000,
          },
          request: {
            taskId: 'track-match',
            title: item.title,
            fileName: 'intro',
            container: 'mp4',
            tracks: [{ type: 'hls', url: item.url }],
            subtitles: [],
            subtitleMode: 'none',
            headers: {},
            options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 500 },
          },
        }),
      ]);
      expect(renderCard().querySelector('button.card-task-btn')?.textContent).toBe('Downloading 50%');

      // Priority ranking: active beats newer failed/completed/cancelled tasks
      setTasks([
        makeTask({ id: 't-cancelled', state: 'cancelled', updatedAt: 9000 }),
        makeTask({ id: 't-completed', state: 'completed', updatedAt: 8000 }),
        makeTask({ id: 't-failed', state: 'failed', updatedAt: 7000 }),
        makeTask({ id: 't-paused', state: 'paused', updatedAt: 6000 }),
        makeTask({ id: 't-queued', state: 'queued', updatedAt: 5000 }),
        makeTask({
          id: 't-active',
          state: 'downloading',
          updatedAt: 4000,
          progress: {
            bytesDownloaded: 150,
            totalBytes: 1000,
            bytesPerSec: 50,
            segmentsDone: 1,
            segmentsTotal: 10,
            percent: 15,
            elapsedMs: 1000,
          },
        }),
      ]);
      expect(renderCard().querySelector('button.card-task-btn')?.getAttribute('data-task-id')).toBe('t-active');

      // Tie-breaker: newest updatedAt wins within the same priority
      setTasks([
        makeTask({ id: 't-fail-old', state: 'failed', error: 'Old error', updatedAt: 1000 }),
        makeTask({ id: 't-fail-new', state: 'failed', error: 'New error', updatedAt: 2000 }),
      ]);
      const retryBtn = renderCard().querySelector('button.card-task-btn--failed')!;
      expect(retryBtn.getAttribute('data-task-id')).toBe('t-fail-new');
      expect(retryBtn.title).toBe('New error');
    });

    it('matches Mediasite presentation cards across bundled request.tracks and separate layout child tasks', () => {
      const controller = new PopupController();
      const groupItems = makeMediasiteGroup();
      const setTasks = (tasks: DownloadTask[]) => {
        (controller as unknown as { state: Partial<PopupState> }).state = {
          tabId: 1,
          items: groupItems,
          tasks,
          native: { connected: true, version: '2.0.0', ffmpegAvailable: true } as NativeStatus,
          settings: {
            preferredQuality: 'best',
            subtitleMode: 'separate',
            dualStreamLayout: 'side-by-side',
          } as PopupState['settings'],
        };
      };
      const renderMediasiteCard = () =>
        (
          controller as unknown as {
            createMediasitePresentationCard: (groupId: string, items: MediaItem[]) => MockElement;
          }
        )['createMediasitePresentationCard']('pres-1', groupItems);

      // Separate layout: camera completed, slides failed -> failed surfaces over completed
      setTasks([
        makeTask({
          id: 'ms-cam-task',
          sourceUrl: groupItems[0]!.url,
          state: 'completed',
          updatedAt: 5000,
        }),
        makeTask({
          id: 'ms-slides-task',
          sourceUrl: groupItems[1]!.url,
          state: 'failed',
          error: 'Slides segment 404',
          updatedAt: 4000,
        }),
      ]);
      const failedBtn = renderMediasiteCard().querySelector('button.card-task-btn--failed')!;
      expect(failedBtn.textContent).toBe('Retry Download');
      expect(failedBtn.getAttribute('data-task-id')).toBe('ms-slides-task');

      // Bundled layout: matched by request.tracks[].url
      setTasks([
        makeTask({
          id: 'ms-bundled-task',
          sourceUrl: 'https://mediasite.edu/play/pres-1',
          state: 'downloading',
          progress: {
            bytesDownloaded: 630,
            totalBytes: 1000,
            bytesPerSec: 120,
            segmentsDone: 63,
            segmentsTotal: 100,
            percent: 63,
            elapsedMs: 1000,
          },
          request: {
            taskId: 'ms-bundled-task',
            title: 'CS101 Lecture 4',
            fileName: 'cs101',
            container: 'mp4',
            tracks: [
              { type: 'hls', url: groupItems[0]!.url },
              { type: 'hls', url: groupItems[1]!.url },
            ],
            subtitles: [],
            subtitleMode: 'none',
            headers: {},
            options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 500 },
          },
        }),
      ]);
      const activeBtn = renderMediasiteCard().querySelector('button.card-task-btn')!;
      expect(activeBtn.disabled).toBe(true);
      expect(activeBtn.textContent).toBe('Downloading 63%');
    });

    it('updates cards live across snapshot, task.update, and task.remove port events and clears Queued in VidDock', async () => {
      const controller = new PopupController();
      const item = makeVodItem();
      const sendSpy = vi
        .spyOn(chrome.runtime, 'sendMessage')
        .mockResolvedValue({ ok: true, data: { taskId: 'task-live-sync' } } as never);
      const connectSpy = vi.spyOn(chrome.runtime, 'connect');

      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [item],
        tasks: [],
        native: { connected: true, version: '2.0.0', ffmpegAvailable: true } as NativeStatus,
        settings: {
          preferredQuality: 'best',
          subtitleMode: 'separate',
          dualStreamLayout: 'side-by-side',
        } as PopupState['settings'],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();
      (controller as unknown as { connectStreamingPort: () => void })['connectStreamingPort']();

      const port = connectSpy.mock.results[0]!.value as unknown as { simulateReceive: (msg: unknown) => void };
      const mediaList = elements.get('media-list')!;

      // Click Download Video -> temporarily shows Queued in VidDock
      const initialBtn = mediaList.querySelector('button.btn-primary')!;
      await (controller as unknown as { downloadMediaItem: (m: MediaItem, c?: MockElement) => Promise<void> })[
        'downloadMediaItem'
      ](item, mediaList.querySelector('.media-card')!);
      expect(initialBtn.textContent).toBe('Queued in VidDock');
      expect(sendSpy).toHaveBeenCalled();

      // Background publishes task.update (queued) -> clears Queued in VidDock and shows Queued
      port.simulateReceive({
        type: 'task.update',
        task: makeTask({ id: 'task-live-sync', state: 'queued', updatedAt: 2000 }),
      });
      expect(mediaList.querySelector('button.card-task-btn')?.textContent).toBe('Queued');

      // Background publishes task.update (downloading 42%)
      port.simulateReceive({
        type: 'task.update',
        task: makeTask({
          id: 'task-live-sync',
          state: 'downloading',
          updatedAt: 3000,
          progress: {
            bytesDownloaded: 420,
            totalBytes: 1000,
            bytesPerSec: 100,
            segmentsDone: 42,
            segmentsTotal: 100,
            percent: 42,
            elapsedMs: 1000,
          },
        }),
      });
      expect(mediaList.querySelector('button.card-task-btn')?.textContent).toBe('Downloading 42%');

      // Background publishes snapshot (completed)
      port.simulateReceive({
        type: 'snapshot',
        tasks: [makeTask({ id: 'task-live-sync', state: 'completed', updatedAt: 4000 })],
      });
      expect(mediaList.querySelector('.card-task-status--completed')?.textContent).toBe('Downloaded');

      // Background publishes task.remove -> card returns to default Download Video button
      port.simulateReceive({ type: 'task.remove', taskId: 'task-live-sync' });
      expect(mediaList.querySelector('.card-task-completed-row')).toBeNull();
      expect(mediaList.querySelector('button.btn-primary')?.innerHTML).toContain('Download Video');

      controller.dispose();
    });

    it('dispatches taskAction retry on failed cards and starts re-download on completed cards', async () => {
      const controller = new PopupController();
      const item = makeVodItem();
      const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true } as never);

      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [item],
        tasks: [makeTask({ id: 'failed-task-42', state: 'failed', error: 'Connection lost' })],
        native: { connected: true, version: '2.0.0', ffmpegAvailable: true } as NativeStatus,
        settings: {
          preferredQuality: 'best',
          subtitleMode: 'separate',
          dualStreamLayout: 'side-by-side',
        } as PopupState['settings'],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const mediaList = elements.get('media-list')!;
      const retryBtn = mediaList.querySelector('button.card-task-btn--failed')!;
      retryBtn.click?.();

      await vi.waitFor(() => {
        expect(sendSpy).toHaveBeenCalledWith({
          type: 'taskAction',
          taskId: 'failed-task-42',
          action: 'retry',
        });
      });

      // Completed card re-download button dispatches startDownload
      sendSpy.mockClear();
      (controller as unknown as { state: Partial<PopupState> }).state.tasks = [
        makeTask({ id: 'done-task-1', state: 'completed' }),
      ];
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const redownloadBtn = mediaList.querySelector('button.card-task-redownload')!;
      redownloadBtn.click?.();

      await vi.waitFor(() => {
        expect(sendSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'startDownload',
            params: expect.objectContaining({ itemId: item.id }),
          }),
        );
      });

      controller.dispose();
    });

    it('skips DOM rebuilds for unrelated tasks and sub-percent ticks, and preserves focus across real state updates', () => {
      const controller = new PopupController();
      const item = makeVodItem();
      const connectSpy = vi.spyOn(chrome.runtime, 'connect');

      (controller as unknown as { state: Partial<PopupState> }).state = {
        tabId: 1,
        items: [item],
        tasks: [
          makeTask({
            id: 'task-1',
            state: 'downloading',
            progress: {
              bytesDownloaded: 421,
              totalBytes: 1000,
              bytesPerSec: 100,
              segmentsDone: 42,
              segmentsTotal: 100,
              percent: 42.1,
              elapsedMs: 1000,
            },
          }),
        ],
        native: { connected: true, version: '2.0.0', ffmpegAvailable: true } as NativeStatus,
        settings: {
          preferredQuality: 'best',
          subtitleMode: 'separate',
          dualStreamLayout: 'side-by-side',
        } as PopupState['settings'],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();
      (controller as unknown as { connectStreamingPort: () => void })['connectStreamingPort']();

      const port = connectSpy.mock.results[0]!.value as unknown as { simulateReceive: (msg: unknown) => void };
      const mediaList = elements.get('media-list')!;
      const initialCard = mediaList.querySelector('.media-card')!;

      // Unrelated task update must not rebuild the card DOM
      port.simulateReceive({
        type: 'task.update',
        task: makeTask({
          id: 'unrelated-task',
          sourceUrl: 'https://other.example.com/different.m3u8',
          state: 'downloading',
          progress: {
            bytesDownloaded: 500,
            totalBytes: 1000,
            bytesPerSec: 100,
            segmentsDone: 50,
            segmentsTotal: 100,
            percent: 50,
            elapsedMs: 1000,
          },
        }),
      });
      expect(mediaList.querySelector('.media-card')).toBe(initialCard);

      // Sub-percent tick (42.1 -> 42.4 rounds to 42) must not rebuild the card DOM
      port.simulateReceive({
        type: 'task.update',
        task: makeTask({
          id: 'task-1',
          state: 'downloading',
          progress: {
            bytesDownloaded: 424,
            totalBytes: 1000,
            bytesPerSec: 100,
            segmentsDone: 42,
            segmentsTotal: 100,
            percent: 42.4,
            elapsedMs: 1000,
          },
        }),
      });
      expect(mediaList.querySelector('.media-card')).toBe(initialCard);

      // Real state update (42% -> 43%) rebuilds DOM and restores focus on the quality selector
      const bodyEl = createMockElement('body', 'body');
      const qualitySelect = mediaList.querySelector('select.select-apple')!;
      const doc = (globalThis as unknown as { document: Record<string, unknown> }).document;
      doc.body = bodyEl;
      doc.activeElement = qualitySelect;

      // Simulate browser losing focus to body when mediaList.innerHTML is cleared
      const origInnerHtmlDesc = Object.getOwnPropertyDescriptor(mediaList, 'innerHTML')!;
      Object.defineProperty(mediaList, 'innerHTML', {
        get: () => origInnerHtmlDesc.get!.call(mediaList),
        set: (val: string) => {
          origInnerHtmlDesc.set!.call(mediaList, val);
          if (val === '') doc.activeElement = bodyEl;
        },
        configurable: true,
      });

      const origCreateElement = doc.createElement as (tag: string) => MockElement;
      doc.createElement = (tag: string) => {
        const el = origCreateElement(tag);
        el.focus = () => {
          doc.activeElement = el;
        };
        return el;
      };

      port.simulateReceive({
        type: 'task.update',
        task: makeTask({
          id: 'task-1',
          state: 'downloading',
          progress: {
            bytesDownloaded: 430,
            totalBytes: 1000,
            bytesPerSec: 100,
            segmentsDone: 43,
            segmentsTotal: 100,
            percent: 43.2,
            elapsedMs: 1000,
          },
        }),
      });

      const rebuiltSelect = mediaList.querySelector('select.select-apple')!;
      expect(rebuiltSelect).not.toBe(qualitySelect);
      expect(doc.activeElement).toBe(rebuiltSelect);
      expect(mediaList.querySelector('button.card-task-btn')?.textContent).toBe('Downloading 43%');

      controller.dispose();
    });
  });
});
