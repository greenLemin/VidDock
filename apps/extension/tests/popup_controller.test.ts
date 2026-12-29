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
  checked?: boolean;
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
  if (sel.startsWith('.')) {
    return sel
      .slice(1)
      .split('.')
      .every((c) => el.classList.contains(c));
  }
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

  it('migrates quality, subtitle, layout, and unchecked batch state when a single Mediasite item becomes grouped', async () => {
    const controller = new PopupController();
    const sendSpy = vi
      .spyOn(chrome.runtime, 'sendMessage')
      .mockResolvedValue({ ok: true, data: { taskId: 'task-1' } } as never);

    const makeCameraItem = (groupId?: string): MediaItem => ({
      id: 'ms-cam',
      tabId: 1,
      pageUrl: 'https://mediasite.example.edu/Mediasite/Play/pres-1',
      url: 'https://cdn.example.edu/cam/master.m3u8',
      kind: 'hls',
      source: 'mediasite',
      ...(groupId ? { groupId } : {}),
      title: 'CS101 Lecture 1 - Primary video',
      trackLabel: 'Camera',
      hasVideo: true,
      hasAudio: true,
      qualities: [
        { id: 'q1080', label: '1080p', height: 1080, ref: 'https://cdn.example.edu/cam/1080.m3u8' },
        { id: 'q720', label: '720p', height: 720, ref: 'https://cdn.example.edu/cam/720.m3u8' },
      ],
      audioTracks: [],
      subtitles: [
        { id: 'sub-en', label: 'English', language: 'en', format: 'vtt', url: 'https://cdn.example.edu/en.vtt' },
        { id: 'sub-es', label: 'Spanish', language: 'es', format: 'vtt', url: 'https://cdn.example.edu/es.vtt' },
      ],
      detectedAt: Date.now(),
    });

    const otherItem: MediaItem = {
      id: 'other-1',
      tabId: 1,
      pageUrl: 'https://mediasite.example.edu/Mediasite/Play/pres-1',
      url: 'https://cdn.example.edu/other.mp4',
      kind: 'direct',
      source: 'network',
      title: 'Intro Clip',
      hasVideo: true,
      hasAudio: true,
      qualities: [{ id: 'q0', label: 'Default', ref: 'https://cdn.example.edu/other.mp4' }],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };

    const internal = controller as unknown as {
      state: Partial<PopupState>;
      renderMediaList: (force?: boolean) => void;
      selectedQualities: Map<string, string>;
      selectedSubtitles: Map<string, string>;
      selectedLayouts: Map<string, string>;
      selectedItemIds: Set<string>;
      unselectedItemIds: Set<string>;
    };

    internal.state = {
      items: [makeCameraItem(), otherItem],
      tasks: [],
      native: { connected: true, version: '1.0.0', ffmpeg: '/usr/bin/ffmpeg' },
      settings: {
        preferredQuality: 'best',
        subtitleMode: 'all',
        dualStreamLayout: 'side-by-side',
      } as unknown as PopupState['settings'],
    };

    internal.renderMediaList(true);

    const mediaList = elements.get('media-list')!;
    const singleCard = mediaList.querySelector('[data-item-id="ms-cam"]')!;
    expect(singleCard).not.toBeNull();

    // Choose non-default quality, subtitle, layout, and uncheck batch checkbox under item.id
    const qualitySelect = singleCard.querySelector('[data-focus-key="quality"]')!;
    qualitySelect.value = 'q720';
    qualitySelect.dispatchEvent({ type: 'change' });

    const subtitleSelect = singleCard.querySelector('[data-focus-key="subtitle"]')!;
    subtitleSelect.value = 'sub-en';
    subtitleSelect.dispatchEvent({ type: 'change' });

    const pipBtn = singleCard.querySelector('[data-layout="pip"]')!;
    pipBtn.click!();

    const checkbox = singleCard.querySelector('.media-select-checkbox')!;
    checkbox.checked = false;
    checkbox.dispatchEvent({ type: 'change' });

    expect(internal.selectedQualities.get('ms-cam')).toBe('q720');
    expect(internal.selectedSubtitles.get('ms-cam')).toBe('sub-en');
    expect(internal.selectedLayouts.get('ms-cam')).toBe('pip');
    expect(internal.unselectedItemIds.has('ms-cam')).toBe(true);

    // Late slides stream arrives and both streams now share groupId 'pres-1'
    const slidesItem: MediaItem = {
      id: 'ms-slides',
      tabId: 1,
      pageUrl: 'https://mediasite.example.edu/Mediasite/Play/pres-1',
      url: 'https://cdn.example.edu/slides/master.m3u8',
      kind: 'hls',
      source: 'mediasite',
      groupId: 'pres-1',
      title: 'CS101 Lecture 1 - Slides',
      trackLabel: 'Slides',
      hasVideo: true,
      hasAudio: false,
      qualities: [{ id: 'q1080', label: '1080p', height: 1080, ref: 'https://cdn.example.edu/slides/1080.m3u8' }],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };

    internal.state = {
      ...internal.state,
      items: [makeCameraItem('pres-1'), slidesItem, otherItem],
    };
    internal.renderMediaList(true);

    // Member keys were migrated to groupId and removed
    expect(internal.selectedQualities.has('ms-cam')).toBe(false);
    expect(internal.selectedSubtitles.has('ms-cam')).toBe(false);
    expect(internal.selectedLayouts.has('ms-cam')).toBe(false);
    expect(internal.unselectedItemIds.has('ms-cam')).toBe(false);
    expect(internal.selectedQualities.get('pres-1')).toBe('q720');
    expect(internal.selectedSubtitles.get('pres-1')).toBe('sub-en');
    expect(internal.selectedLayouts.get('pres-1')).toBe('pip');
    expect(internal.unselectedItemIds.has('pres-1')).toBe(true);
    expect(internal.selectedItemIds.has('pres-1')).toBe(false);

    const groupCard = mediaList.querySelector('.mediasite-card')!;
    expect(groupCard).not.toBeNull();
    expect(groupCard.querySelector('.media-select-checkbox')?.checked).toBe(false);
    expect(
      groupCard
        .querySelector('[data-focus-key="quality"]')
        ?.querySelectorAll('option')
        .find((opt) => opt.selected)?.value,
    ).toBe('q720');
    expect(
      groupCard
        .querySelector('[data-focus-key="subtitle"]')
        ?.querySelectorAll('option')
        .find((opt) => opt.selected)?.value,
    ).toBe('sub-en');
    expect(groupCard.querySelector('.segment-btn.active')?.getAttribute('data-layout')).toBe('pip');

    // Batch downloadAll respects unchecked group and only downloads other-1
    await controller.downloadAll();
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'startDownload',
        params: expect.objectContaining({ itemId: 'other-1' }),
      }),
    );

    // Direct Download Presentation click sends migrated quality, subtitle, and layout
    sendSpy.mockClear();
    const downloadBtn = groupCard.querySelector('button.btn-primary')!;
    downloadBtn.click!();
    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    expect(sendSpy).toHaveBeenCalledWith({
      type: 'startDownload',
      params: expect.objectContaining({
        itemId: 'ms-cam',
        qualityId: 'q720',
        selectedQuality: 'q720',
        layout: 'pip',
        selectedSubtitles: 'sub-en',
        subtitleIds: ['sub-en'],
      }),
    });

    controller.dispose();
  });

  it('preserves existing groupId choices, prefers primaryItem, keeps mixed batch selections checked, and validates migrated subtitles', async () => {
    const controller = new PopupController();
    const sendSpy = vi
      .spyOn(chrome.runtime, 'sendMessage')
      .mockResolvedValue({ ok: true, data: { taskId: 'task-2' } } as never);

    const primaryVideo: MediaItem = {
      id: 'ms-primary',
      tabId: 1,
      pageUrl: 'https://mediasite.example.edu/Mediasite/Play/pres-2',
      url: 'https://cdn.example.edu/p/master.m3u8',
      kind: 'hls',
      source: 'mediasite',
      groupId: 'pres-2',
      title: 'Biology - Primary video',
      hasVideo: true,
      hasAudio: true,
      qualities: [
        { id: 'q1080', label: '1080p', height: 1080, ref: 'https://cdn.example.edu/p/1080.m3u8' },
        { id: 'q720', label: '720p', height: 720, ref: 'https://cdn.example.edu/p/720.m3u8' },
      ],
      audioTracks: [],
      subtitles: [
        { id: 'sub-en', label: 'English', language: 'en', format: 'vtt', url: 'https://cdn.example.edu/en.vtt' },
      ],
      detectedAt: Date.now(),
    };

    const secondaryAudio: MediaItem = {
      id: 'ms-secondary',
      tabId: 1,
      pageUrl: 'https://mediasite.example.edu/Mediasite/Play/pres-2',
      url: 'https://cdn.example.edu/s/master.m3u8',
      kind: 'hls',
      source: 'mediasite',
      groupId: 'pres-2',
      title: 'Biology - Audio',
      hasVideo: false,
      hasAudio: true,
      qualities: [{ id: 'q720', label: '720p', height: 720, ref: 'https://cdn.example.edu/s/720.m3u8' }],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };

    const internal = controller as unknown as {
      state: Partial<PopupState>;
      renderMediaList: (force?: boolean) => void;
      downloadMediasiteGroup: (groupId: string, items: MediaItem[]) => Promise<{ ok: boolean; error?: string }>;
      selectedQualities: Map<string, string>;
      selectedSubtitles: Map<string, string>;
      selectedLayouts: Map<string, string>;
      selectedItemIds: Set<string>;
      unselectedItemIds: Set<string>;
    };

    internal.state = {
      items: [secondaryAudio, primaryVideo],
      tasks: [],
      native: { connected: true, version: '1.0.0', ffmpeg: '/usr/bin/ffmpeg' },
      settings: {
        preferredQuality: 'best',
        subtitleMode: 'all',
        dualStreamLayout: 'side-by-side',
      } as unknown as PopupState['settings'],
    };

    // Group already has layout 'separate'; secondary has 'pip'; primary has quality 'q720' vs secondary 'q1080';
    // primary has stale subtitle track ID 'sub-fr' absent from primaryItem.subtitles;
    // primary is checked while secondary is unchecked -> group should remain selected.
    internal.selectedLayouts.set('pres-2', 'separate');
    internal.selectedLayouts.set('ms-secondary', 'pip');
    internal.selectedQualities.set('ms-primary', 'q720');
    internal.selectedQualities.set('ms-secondary', 'q1080');
    internal.selectedSubtitles.set('ms-primary', 'sub-fr');
    internal.selectedItemIds.add('ms-primary');
    internal.unselectedItemIds.add('ms-secondary');

    internal.renderMediaList(true);

    // Existing groupId layout is preserved; primaryItem quality wins; mixed batch selection stays selected
    expect(internal.selectedLayouts.get('pres-2')).toBe('separate');
    expect(internal.selectedQualities.get('pres-2')).toBe('q720');
    expect(internal.selectedItemIds.has('pres-2')).toBe(true);
    expect(internal.unselectedItemIds.has('pres-2')).toBe(false);

    // Missing subtitle track ID 'sub-fr' falls back to defaultSubtitleSelection ('all') and clears stale entry
    const mediaList = elements.get('media-list')!;
    const groupCard = mediaList.querySelector('.mediasite-card')!;
    expect(
      groupCard
        .querySelector('[data-focus-key="subtitle"]')
        ?.querySelectorAll('option')
        .find((opt) => opt.selected)?.value,
    ).toBe('all');
    expect(internal.selectedSubtitles.has('pres-2')).toBe(false);

    // 'none' remains valid even when subtitles list is empty
    internal.selectedSubtitles.set('pres-2', 'none');
    await internal.downloadMediasiteGroup('pres-2', [secondaryAudio, { ...primaryVideo, subtitles: [] }]);
    expect(sendSpy).toHaveBeenCalledWith({
      type: 'startDownload',
      params: expect.objectContaining({
        itemId: 'ms-primary',
        qualityId: 'q720',
        selectedSubtitles: 'none',
        subtitleIds: [],
      }),
    });

    controller.dispose();
  });

  it('clears stale Mediasite group quality after manifest enrichment and when a late video stream replaces primaryItem', async () => {
    const controller = new PopupController();
    const sendSpy = vi
      .spyOn(chrome.runtime, 'sendMessage')
      .mockResolvedValue({ ok: true, data: { taskId: 'task-3' } } as never);

    const internal = controller as unknown as {
      state: Partial<PopupState>;
      renderMediaList: (force?: boolean) => void;
      downloadMediasiteGroup: (groupId: string, items: MediaItem[]) => Promise<{ ok: boolean; error?: string }>;
      selectedQualities: Map<string, string>;
    };

    // Scenario 1: Placeholder quality 'best' becomes stale after HLS manifest enrichment
    const enrichedVideo: MediaItem = {
      id: 'ms-vid',
      tabId: 1,
      pageUrl: 'https://mediasite.example.edu/Mediasite/Play/pres-3',
      url: 'https://cdn.example.edu/v/master.m3u8',
      kind: 'hls',
      source: 'mediasite',
      groupId: 'pres-3',
      title: 'Physics Lecture',
      hasVideo: true,
      hasAudio: true,
      qualities: [
        { id: 'q1080', label: '1080p', height: 1080, ref: 'https://cdn.example.edu/v/1080.m3u8' },
        { id: 'q720', label: '720p', height: 720, ref: 'https://cdn.example.edu/v/720.m3u8' },
      ],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };

    internal.state = {
      items: [enrichedVideo],
      tasks: [],
      native: { connected: true, version: '1.0.0', ffmpeg: '/usr/bin/ffmpeg' },
      settings: { preferredQuality: 720 } as PopupState['settings'],
    };
    internal.selectedQualities.set('pres-3', 'best');

    internal.renderMediaList(true);

    const mediaList = elements.get('media-list')!;
    const groupCard = mediaList.querySelector('.mediasite-card')!;
    expect(
      groupCard
        .querySelector('[data-focus-key="quality"]')
        ?.querySelectorAll('option')
        .find((opt) => opt.selected)?.value,
    ).toBe('q720');
    expect(internal.selectedQualities.has('pres-3')).toBe(false);

    // Re-seed stale 'best' and verify downloadMediasiteGroup also reconciles before sending
    internal.selectedQualities.set('pres-3', 'best');
    await internal.downloadMediasiteGroup('pres-3', [enrichedVideo]);
    expect(internal.selectedQualities.has('pres-3')).toBe(false);
    expect(sendSpy).toHaveBeenCalledWith({
      type: 'startDownload',
      params: expect.objectContaining({
        itemId: 'ms-vid',
        qualityId: 'q720',
        selectedQuality: 'q720',
      }),
    });

    // Scenario 2: Late video stream replaces audio-only primaryItem
    sendSpy.mockClear();
    const audioOnlyItem: MediaItem = {
      id: 'ms-audio',
      tabId: 1,
      pageUrl: 'https://mediasite.example.edu/Mediasite/Play/pres-4',
      url: 'https://cdn.example.edu/a/audio.m3u8',
      kind: 'hls',
      source: 'mediasite',
      groupId: 'pres-4',
      title: 'Chemistry Lecture - Audio',
      hasVideo: false,
      hasAudio: true,
      qualities: [{ id: 'audio-0', label: 'Audio 128k', ref: 'https://cdn.example.edu/a/audio.m3u8' }],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };

    internal.state = {
      items: [audioOnlyItem],
      tasks: [],
      native: { connected: true, version: '1.0.0', ffmpeg: '/usr/bin/ffmpeg' },
      settings: { preferredQuality: 'best' } as PopupState['settings'],
    };
    internal.selectedQualities.set('pres-4', 'audio-0');
    internal.renderMediaList(true);
    expect(internal.selectedQualities.get('pres-4')).toBe('audio-0');

    const lateVideoItem: MediaItem = {
      id: 'ms-late-video',
      tabId: 1,
      pageUrl: 'https://mediasite.example.edu/Mediasite/Play/pres-4',
      url: 'https://cdn.example.edu/v/video.m3u8',
      kind: 'hls',
      source: 'mediasite',
      groupId: 'pres-4',
      title: 'Chemistry Lecture - Primary video',
      hasVideo: true,
      hasAudio: false,
      qualities: [
        { id: 'q1080', label: '1080p', height: 1080, ref: 'https://cdn.example.edu/v/1080.m3u8' },
        { id: 'q480', label: '480p', height: 480, ref: 'https://cdn.example.edu/v/480.m3u8' },
      ],
      audioTracks: [],
      subtitles: [],
      detectedAt: Date.now(),
    };

    internal.state = {
      ...internal.state,
      items: [audioOnlyItem, lateVideoItem],
    };
    internal.renderMediaList(true);

    const updatedCard = mediaList.querySelector('.mediasite-card')!;
    expect(
      updatedCard
        .querySelector('[data-focus-key="quality"]')
        ?.querySelectorAll('option')
        .find((opt) => opt.selected)?.value,
    ).toBe('q1080');
    expect(internal.selectedQualities.has('pres-4')).toBe(false);

    await internal.downloadMediasiteGroup('pres-4', [audioOnlyItem, lateVideoItem]);
    expect(sendSpy).toHaveBeenCalledWith({
      type: 'startDownload',
      params: expect.objectContaining({
        itemId: 'ms-late-video',
        qualityId: 'q1080',
        selectedQuality: 'q1080',
      }),
    });

    controller.dispose();
  });
});
