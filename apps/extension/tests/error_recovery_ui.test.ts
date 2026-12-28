import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, MediaItem, PopupState } from '@viddock/shared';
import { DashboardController, getHumanReadableErrorMessage } from '../src/dashboard/index.ts';
import { PopupController } from '../src/popup/index.ts';
import { setupChromeMock } from './mocks/chrome.ts';

interface MockElement {
  id?: string;
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  title: string;
  disabled: boolean;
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
  appendChild: (child: MockElement) => MockElement;
  remove?: () => void;
  querySelector: (sel: string) => MockElement | null;
  querySelectorAll: (sel: string) => MockElement[];
  addEventListener: (event: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (event: { type: string; preventDefault?: () => void }) => void;
}

function createMockElement(id = '', tagName = 'div'): MockElement {
  let classes = new Set<string>();
  const attributes = new Map<string, string>();
  const listeners = new Map<string, ((e?: unknown) => void)[]>();
  const children: MockElement[] = [];
  const style: Record<string, string> = {};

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
    innerHTML: '',
    title: '',
    disabled: false,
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
    appendChild: (child: MockElement) => {
      children.push(child);
      return child;
    },
    querySelector: (sel: string): MockElement | null => {
      const matchSingle = (candidate: MockElement, selector: string): boolean => {
        if (selector === 'button.btn-primary:not(.btn-stop)') {
          return (
            candidate.tagName.toLowerCase() === 'button' &&
            candidate.classList.contains('btn-primary') &&
            !candidate.classList.contains('btn-stop')
          );
        }
        if (selector === 'button.btn-primary') {
          return candidate.tagName.toLowerCase() === 'button' && candidate.classList.contains('btn-primary');
        }
        if (selector.startsWith('.')) return candidate.classList.contains(selector.slice(1));
        if (selector.startsWith('#')) return candidate.id === selector.slice(1);
        return candidate.tagName.toLowerCase() === selector.toLowerCase();
      };
      for (const child of children) {
        if (matchSingle(child, sel)) return child;
        const nested = child.querySelector(sel);
        if (nested) return nested;
      }
      return null;
    },
    querySelectorAll: (sel: string): MockElement[] => {
      const matches: MockElement[] = [];
      for (const child of children) {
        if (sel.startsWith('.') && child.classList.contains(sel.slice(1))) matches.push(child);
        else if (sel.startsWith('#') && child.id === sel.slice(1)) matches.push(child);
        else if (child.tagName.toLowerCase() === sel.toLowerCase()) matches.push(child);
        matches.push(...child.querySelectorAll(sel));
      }
      return matches;
    },
    addEventListener: (event: string, fn: (e?: unknown) => void) => {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    dispatchEvent: (event: { type: string; preventDefault?: () => void }) => {
      const list = listeners.get(event.type) || [];
      for (const fn of list) fn(event);
    },
  };

  return el;
}

describe('TASK-P1-04: Surface Structured Error Codes & Actionable Controls', () => {
  const elements = new Map<string, MockElement>();

  beforeEach(() => {
    elements.clear();
    setupChromeMock();

    const ids = [
      'tasks-summary-dock',
      'dock-task-count',
      'dock-task-speed',
      'dock-progress-fill',
      'dock-view-all',
      'media-list',
      'media-count',
      'empty-state',
      'btn-open-dashboard',
      'btn-open-settings',
      'btn-refresh-media',
      'btn-empty-rescan',
      'onboarding-modal',
      'btn-onboarding-dismiss',
      'link-setup-ffmpeg',
      'host-status-pill',
    ];

    for (const id of ids) {
      elements.set(id, createMockElement(id));
    }

    const mockDocument = {
      getElementById: (id: string) => elements.get(id) || null,
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => createMockElement('', tag),
      addEventListener: () => {},
    };

    (globalThis as unknown as { document: unknown }).document = mockDocument;
  });

  describe('Human-Readable Error Code Messages', () => {
    it('maps all structured error codes to plain-language copy even when raw backend errors are passed', () => {
      expect(getHumanReadableErrorMessage('NO_FFMPEG', 'ffmpeg binary not found in PATH')).toContain(
        'FFmpeg is required',
      );
      expect(
        getHumanReadableErrorMessage('FFMPEG_FAILED', 'FFmpeg failed (exit 1): moov atom not found'),
      ).not.toContain('exit 1');
      expect(
        getHumanReadableErrorMessage('BAD_MEDIA', 'Downloaded video stream is not valid media (ffprobe failed)'),
      ).not.toContain('ffprobe failed');
      expect(getHumanReadableErrorMessage('HTTP_401', 'HTTP 401 Unauthorized')).toContain('Authentication required');
      expect(getHumanReadableErrorMessage('HTTP_403', 'HTTP 403 Forbidden')).toContain('Access forbidden');
      expect(getHumanReadableErrorMessage('SEGMENT_MISSING', 'Segment 3 of 10 is missing (HTTP 404)')).toContain(
        'Stream segment',
      );
      expect(getHumanReadableErrorMessage('DISK_FULL', 'ENOSPC: no space left on device')).toContain(
        'Disk space is full',
      );
      expect(getHumanReadableErrorMessage('PATH_ERROR', 'EACCES: permission denied')).toContain('output folder');
      expect(getHumanReadableErrorMessage('ERROR', 'TypeError: boom\n    at job.ts:10')).not.toContain('TypeError');
      expect(getHumanReadableErrorMessage('UNKNOWN', 'Custom msg')).toBe('Custom msg');
    });
  });

  describe('Dashboard Contextual Error Action Buttons', () => {
    const baseTask: DownloadTask = {
      id: 'task_err_1',
      title: 'Faulty Stream',
      state: 'failed',
      engine: 'native',
      kind: 'hls',
      sourceUrl: 'https://example.com/master.m3u8',
      pageUrl: 'https://example.com/watch?v=123',
      progress: {
        bytesDownloaded: 0,
        bytesPerSec: 0,
        segmentsDone: 0,
        segmentsTotal: 10,
        percent: 0,
        elapsedMs: 5000,
      },
      createdAt: Date.now() - 5000,
      updatedAt: Date.now(),
    };

    it('renders Install FFmpeg button for NO_FFMPEG and navigates to #companion-ffmpeg-setup', () => {
      const dashboard = new DashboardController();
      const card = (dashboard as unknown as { createTaskCard: (t: DownloadTask) => MockElement }).createTaskCard({
        ...baseTask,
        errorCode: 'NO_FFMPEG',
        error: 'ffmpeg not found in PATH',
      });

      const btn = card.querySelector('.btn-error-action');
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe('Install FFmpeg');

      const errText = card.querySelector('.task-error-text');
      expect(errText?.textContent).toContain('FFmpeg is required');
      expect(errText?.textContent).not.toContain('PATH');

      const details = card.querySelector('details');
      expect(details).not.toBeNull();
      expect(details?.getAttribute('open')).toBeNull();
      expect(details?.querySelector('code')?.textContent).toBe('ffmpeg not found in PATH');

      const tabsSpy = vi.spyOn(chrome.tabs, 'create');
      btn?.dispatchEvent({ type: 'click' });
      expect(tabsSpy).toHaveBeenCalledWith({
        url: expect.stringContaining('settings/index.html#companion-ffmpeg-setup'),
      });
      tabsSpy.mockRestore();
    });

    it('renders plain-language message and collapsed technical details for FFMPEG_FAILED and navigates to #companion', () => {
      const dashboard = new DashboardController();
      const card = (dashboard as unknown as { createTaskCard: (t: DownloadTask) => MockElement }).createTaskCard({
        ...baseTask,
        errorCode: 'FFMPEG_FAILED',
        error: 'FFmpeg failed (exit 1): Invalid data found when processing input',
      });

      const errText = card.querySelector('.task-error-text');
      expect(errText?.textContent).toContain('Video processing failed');
      expect(errText?.textContent).not.toContain('exit 1');

      const details = card.querySelector('details');
      expect(details).not.toBeNull();
      expect(details?.querySelector('summary')?.textContent).toBe('Technical details');
      expect(details?.querySelector('code')?.textContent).toContain('FFmpeg failed (exit 1)');

      const btn = card.querySelector('.btn-error-action');
      const tabsSpy = vi.spyOn(chrome.tabs, 'create');
      btn?.dispatchEvent({ type: 'click' });
      expect(tabsSpy).toHaveBeenCalledWith({
        url: expect.stringContaining('settings/index.html#companion'),
      });
      tabsSpy.mockRestore();
    });

    it('renders Reopen Page button for HTTP_401 / HTTP_403 and opens stream pageUrl', () => {
      const dashboard = new DashboardController();
      const card = (dashboard as unknown as { createTaskCard: (t: DownloadTask) => MockElement }).createTaskCard({
        ...baseTask,
        errorCode: 'HTTP_401',
      });

      const btn = card.querySelector('.btn-error-action');
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe('Reopen Page to Refresh Session');

      const tabsSpy = vi.spyOn(chrome.tabs, 'create');
      btn?.dispatchEvent({ type: 'click' });
      expect(tabsSpy).toHaveBeenCalledWith({ url: 'https://example.com/watch?v=123' });
      tabsSpy.mockRestore();
    });

    it('renders Retry Download button for SEGMENT_MISSING and triggers retry action', () => {
      const dashboard = new DashboardController();
      const executeSpy = vi.spyOn(
        dashboard as unknown as { executeAction: (id: string, act: string) => void },
        'executeAction',
      );

      const card = (dashboard as unknown as { createTaskCard: (t: DownloadTask) => MockElement }).createTaskCard({
        ...baseTask,
        errorCode: 'SEGMENT_MISSING',
      });

      const btn = card.querySelector('.btn-error-action');
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe('Retry Download');

      btn?.dispatchEvent({ type: 'click' });
      expect(executeSpy).toHaveBeenCalledWith('task_err_1', 'retry');
      executeSpy.mockRestore();
    });

    it('renders Clean Work Cache button for DISK_FULL, sends cacheClear, and navigates to #companion-cache', async () => {
      const dashboard = new DashboardController();
      const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true });
      const tabsSpy = vi.spyOn(chrome.tabs, 'create');

      const card = (dashboard as unknown as { createTaskCard: (t: DownloadTask) => MockElement }).createTaskCard({
        ...baseTask,
        errorCode: 'DISK_FULL',
      });

      const btn = card.querySelector('.btn-error-action');
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe('Clean Work Cache');

      btn?.dispatchEvent({ type: 'click' });
      await vi.waitFor(() => {
        expect(sendSpy).toHaveBeenCalledWith({ type: 'cacheClear' });
        expect(tabsSpy).toHaveBeenCalledWith({
          url: expect.stringContaining('settings/index.html#companion-cache'),
        });
      });
      sendSpy.mockRestore();
      tabsSpy.mockRestore();
    });

    it('renders Check Output Folder button for PATH_ERROR and navigates to #pref-output-dir', () => {
      const dashboard = new DashboardController();
      const tabsSpy = vi.spyOn(chrome.tabs, 'create');

      const card = (dashboard as unknown as { createTaskCard: (t: DownloadTask) => MockElement }).createTaskCard({
        ...baseTask,
        errorCode: 'PATH_ERROR',
        error: 'EACCES: permission denied',
      });

      const btn = card.querySelector('.btn-error-action');
      expect(btn?.textContent).toBe('Check Output Folder');
      btn?.dispatchEvent({ type: 'click' });
      expect(tabsSpy).toHaveBeenCalledWith({
        url: expect.stringContaining('settings/index.html#pref-output-dir'),
      });
      tabsSpy.mockRestore();
    });
  });

  describe('Popup Recovery Links & Inline Download Errors', () => {
    const sampleItem: MediaItem = {
      id: 'item_err_1',
      tabId: 1,
      kind: 'hls',
      url: 'https://example.com/master.m3u8',
      title: 'Lecture 1',
      pageUrl: 'https://example.com/watch',
      qualities: [{ id: 'q1', label: '1080p', height: 1080, ref: 'https://example.com/1080.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    it('deep-links #link-setup-ffmpeg to #companion-ffmpeg-setup and #host-status-pill to #companion', () => {
      const controller = new PopupController();
      (controller as unknown as { bindStaticEvents: () => void }).bindStaticEvents();

      const tabsSpy = vi.spyOn(chrome.tabs, 'create');
      elements.get('link-setup-ffmpeg')!.dispatchEvent({ type: 'click', preventDefault: () => {} });
      expect(tabsSpy).toHaveBeenCalledWith({
        url: expect.stringContaining('settings/index.html#companion-ffmpeg-setup'),
      });

      elements.get('host-status-pill')!.dispatchEvent({ type: 'click' });
      expect(tabsSpy).toHaveBeenCalledWith({
        url: expect.stringContaining('settings/index.html#companion'),
      });
      tabsSpy.mockRestore();
    });

    it('renders mapped inline error notice and re-enables button when downloadMediaItem fails', async () => {
      const controller = new PopupController();
      const card = createMockElement('', 'div');
      const btn = createMockElement('', 'button');
      btn.className = 'btn-primary';
      btn.textContent = 'Download Video';
      card.appendChild(btn);

      vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({
        ok: false,
        errorCode: 'NO_FFMPEG',
        error: 'ffmpeg not found in PATH',
      });

      await (
        controller as unknown as { downloadMediaItem: (item: MediaItem, c: MockElement) => Promise<boolean> }
      ).downloadMediaItem(sampleItem, card);

      expect(btn.disabled).toBe(false);
      expect(btn.textContent).toBe('Download Video');

      const notice = card.querySelector('.media-card-error');
      expect(notice).not.toBeNull();
      expect(notice?.querySelector('.media-card-error-text')?.textContent).toContain('FFmpeg is required');
      expect(notice?.querySelector('.media-card-error-text')?.textContent).not.toContain('PATH');

      const actionBtn = notice?.querySelector('.media-card-error-action');
      expect(actionBtn?.textContent).toBe('Install FFmpeg');
      const tabsSpy = vi.spyOn(chrome.tabs, 'create');
      actionBtn?.dispatchEvent({ type: 'click' });
      expect(tabsSpy).toHaveBeenCalledWith({
        url: expect.stringContaining('settings/index.html#companion-ffmpeg-setup'),
      });
      tabsSpy.mockRestore();
    });

    it('renders mapped inline error notice when downloadMediasiteGroup fails or throws', async () => {
      const controller = new PopupController();
      const card = createMockElement('', 'div');
      const btn = createMockElement('', 'button');
      btn.className = 'btn-primary';
      btn.textContent = 'Download Presentation';
      card.appendChild(btn);

      vi.spyOn(chrome.runtime, 'sendMessage').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));

      await (
        controller as unknown as {
          downloadMediasiteGroup: (id: string, items: MediaItem[], c: MockElement) => Promise<boolean>;
        }
      ).downloadMediasiteGroup('pres_1', [sampleItem], card);

      expect(btn.disabled).toBe(false);
      expect(btn.textContent).toBe('Download Presentation');

      const notice = card.querySelector('.media-card-error');
      expect(notice).not.toBeNull();
      expect(notice?.querySelector('.media-card-error-text')?.textContent).toContain('Disk space is full');
      expect(notice?.querySelector('.media-card-error-text')?.textContent).not.toContain('ENOSPC');
      expect(notice?.querySelector('.media-card-error-action')?.textContent).toBe('Clean Work Cache');
    });
  });

  describe('Dashboard Queued Task Actions', () => {
    const queuedTask: DownloadTask = {
      id: 'task_queued_1',
      title: 'Queued Lecture',
      state: 'queued',
      engine: 'native',
      kind: 'hls',
      sourceUrl: 'https://example.com/master.m3u8',
      pageUrl: 'https://example.com/watch',
      progress: {
        bytesDownloaded: 0,
        bytesPerSec: 0,
        segmentsDone: 0,
        segmentsTotal: 10,
        percent: 0,
        elapsedMs: 0,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    it('renders "Start Now" as a secondary action for ordinary queued tasks', () => {
      const dashboard = new DashboardController();
      const card = (dashboard as unknown as { createTaskCard: (task: DownloadTask) => MockElement }).createTaskCard(
        queuedTask,
      );

      const btn = card.querySelector('.btn-start');
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe('Start Now');
      expect(btn?.classList.contains('btn-secondary')).toBe(true);
      expect(btn?.classList.contains('btn-primary')).toBe(false);
    });

    it('keeps "Start Now" primary for interrupted queued task recovery', () => {
      const dashboard = new DashboardController();
      const card = (dashboard as unknown as { createTaskCard: (task: DownloadTask) => MockElement }).createTaskCard({
        ...queuedTask,
        interrupted: true,
      });

      const btn = card.querySelector('.btn-start');
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toBe('Start Now');
      expect(btn?.classList.contains('btn-primary')).toBe(true);
      expect(btn?.getAttribute('aria-label')).toContain('Resume interrupted download');
    });
  });

  describe('Popup Tasks Dock Visibility for Queued and Failed Tasks', () => {
    it('remains visible with the real failed percent instead of a false 100%', () => {
      const controller = new PopupController();
      const mockState: Partial<PopupState> = {
        tasks: [
          {
            id: 'failed_1',
            title: 'Failed Video',
            state: 'failed',
            engine: 'native',
            kind: 'direct',
            sourceUrl: 'https://example.com/1.mp4',
            pageUrl: 'https://example.com',
            progress: {
              bytesDownloaded: 0,
              bytesPerSec: 0,
              segmentsDone: 0,
              segmentsTotal: 10,
              percent: 42,
              elapsedMs: 5000,
            },
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      };

      (controller as unknown as { state: PopupState }).state = mockState as PopupState;
      const dock = elements.get('tasks-summary-dock')!;
      const track = createMockElement('', 'div');
      track.className = 'progress-track';
      dock.appendChild(track);
      (controller as unknown as { renderTasksDock: () => void }).renderTasksDock();

      const countEl = elements.get('dock-task-count')!;
      const speedEl = elements.get('dock-task-speed')!;
      const fillEl = elements.get('dock-progress-fill')!;

      expect(dock.classList.contains('hidden')).toBe(false);
      expect(countEl.textContent).toContain('1 Failed Download');
      expect(speedEl.textContent).toBe('Action Required • 42%');
      expect(fillEl.classList.contains('failed')).toBe(true);
      expect(fillEl.style.width).toBe('42%');
      expect(track.getAttribute('aria-valuenow')).toBe('42');
      expect(track.getAttribute('aria-valuetext')).toBe('Failed at 42%');
    });

    it('remains visible with queued status badge when only queued tasks exist', () => {
      const controller = new PopupController();
      const mockState: Partial<PopupState> = {
        tasks: [
          {
            id: 'queued_1',
            title: 'Queued Video',
            state: 'queued',
            engine: 'native',
            kind: 'direct',
            sourceUrl: 'https://example.com/1.mp4',
            pageUrl: 'https://example.com',
            progress: {
              bytesDownloaded: 0,
              bytesPerSec: 0,
              segmentsDone: 0,
              segmentsTotal: 10,
              percent: 0,
              elapsedMs: 5000,
            },
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      };

      (controller as unknown as { state: PopupState }).state = mockState as PopupState;
      (controller as unknown as { renderTasksDock: () => void }).renderTasksDock();

      const dock = elements.get('tasks-summary-dock')!;
      const countEl = elements.get('dock-task-count')!;
      const speedEl = elements.get('dock-task-speed')!;
      const fillEl = elements.get('dock-progress-fill')!;

      expect(dock.classList.contains('hidden')).toBe(false);
      expect(countEl.textContent).toContain('1 Queued Task');
      expect(speedEl.textContent).toBe('Queued');
      expect(fillEl.style.width).toBe('0%');
    });

    it('hides dock completely when tasks list is empty', () => {
      const controller = new PopupController();
      (controller as unknown as { state: PopupState }).state = { tasks: [] } as unknown as PopupState;
      (controller as unknown as { renderTasksDock: () => void }).renderTasksDock();

      const dock = elements.get('tasks-summary-dock')!;
      expect(dock.classList.contains('hidden')).toBe(true);
    });
  });
});
