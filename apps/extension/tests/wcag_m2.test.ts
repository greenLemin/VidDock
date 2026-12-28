import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, MediaItem, PopupState } from '@viddock/shared';
import { DashboardController } from '../src/dashboard/index.ts';
import { PopupController } from '../src/popup/index.ts';
import { formatAccessibleLabel, setAccessibleButtonLabel } from '../src/ui/a11y.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface MockElement {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  innerHTML?: string;
  title: string;
  src?: string;
  alt?: string;
  type?: string;
  checked?: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  value?: string;
  style: Record<string, string>;
  children: MockElement[];
  attributes: Map<string, string>;
  listeners: Map<string, ((e?: unknown) => void)[]>;
  classList: {
    add: (...tokens: string[]) => void;
    remove: (...tokens: string[]) => void;
    contains: (token: string) => boolean;
  };
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  hasAttribute: (name: string) => boolean;
  removeAttribute: (name: string) => void;
  appendChild: (child: MockElement) => MockElement;
  removeChild: (child: MockElement) => MockElement;
  replaceWith: (newEl: MockElement) => void;
  querySelector: (sel: string) => MockElement | null;
  querySelectorAll: (sel: string) => MockElement[];
  addEventListener: (event: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (event: { type: string; [key: string]: unknown }) => void;
  click?: () => void;
  onerror?: () => void;
  parentElement?: MockElement | null;
}

function matchesSelector(el: MockElement, sel: string): boolean {
  const notMatch = sel.match(/^(.*):not\(\.([^)]+)\)$/);
  if (notMatch) {
    const [, baseSel, excludedClass] = notMatch;
    if (el.classList.contains(excludedClass!)) return false;
    return matchesSelector(el, baseSel!);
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
      const val = rawVal?.replace(/["']/g, '');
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
    parentElement: null,
    classList: {
      add: (...tokens: string[]) => tokens.forEach((t) => classes.add(t)),
      remove: (...tokens: string[]) => tokens.forEach((t) => classes.delete(t)),
      contains: (token: string) => classes.has(token),
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    hasAttribute: (name: string) => attributes.has(name),
    removeAttribute: (name: string) => {
      attributes.delete(name);
    },
    appendChild: (child: MockElement) => {
      child.parentElement = el;
      children.push(child);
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
    replaceWith: (newEl: MockElement) => {
      if (!el.parentElement) return;
      const parent = el.parentElement;
      const idx = parent.children.indexOf(el);
      if (idx >= 0) {
        parent.children.splice(idx, 1, newEl);
        newEl.parentElement = parent;
        el.parentElement = null;
      }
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
      for (const fn of list) fn(event);
    },
    click: () => {
      el.dispatchEvent({ type: 'click' });
    },
  };

  return el;
}

describe('Milestone 2: WCAG 2.2 AA Accessibility & Visual Polish', () => {
  let elements: Map<string, MockElement>;
  let docListeners: Map<string, ((e?: unknown) => void)[]>;

  beforeEach(() => {
    elements = new Map();
    docListeners = new Map();

    const ids = [
      'host-status-pill',
      'host-status-text',
      'ffmpeg-warning-banner',
      'link-setup-ffmpeg',
      'btn-open-dashboard',
      'btn-open-settings',
      'btn-refresh-media',
      'btn-empty-rescan',
      'btn-download-all',
      'chk-select-all',
      'select-all-container',
      'select-all-text',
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
        id === 'select-all-container' ||
        id === 'onboarding-modal'
      ) {
        el.classList.add('hidden');
      }
      elements.set(id, el);
    }

    // Add progress-track container inside dock
    const dockEl = elements.get('tasks-summary-dock')!;
    const trackEl = createMockElement('', 'div');
    trackEl.className = 'progress-track';
    trackEl.appendChild(elements.get('dock-progress-fill')!);
    dockEl.appendChild(trackEl);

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
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. Semantic Headings & ARIA Live Regions
  // =========================================================================
  describe('Semantic HTML & ARIA Live Regions', () => {
    it('verifies popup/index.html begins with an accessible h1 brand title', () => {
      const htmlPath = path.resolve(__dirname, '../src/popup/index.html');
      const htmlContent = fs.readFileSync(htmlPath, 'utf8');

      expect(htmlContent).toMatch(/<h1[^>]*class="brand-title"[^>]*>VidDock<\/h1>/);
      expect(htmlContent).toContain('<h2 class="section-title">');
    });

    it('verifies #media-count has aria-live="polite" and role="status"', () => {
      const htmlPath = path.resolve(__dirname, '../src/popup/index.html');
      const htmlContent = fs.readFileSync(htmlPath, 'utf8');

      expect(htmlContent).toMatch(/<span[^>]*id="media-count"[^>]*aria-live="polite"[^>]*role="status"/);
    });

    it('verifies popup dock progress track has role="progressbar" and aria attributes', () => {
      const htmlPath = path.resolve(__dirname, '../src/popup/index.html');
      const htmlContent = fs.readFileSync(htmlPath, 'utf8');

      expect(htmlContent).toMatch(/<div[^>]*class="progress-track"[^>]*role="progressbar"/);
      expect(htmlContent).toContain('aria-valuemin="0"');
      expect(htmlContent).toContain('aria-valuemax="100"');
    });

    it('verifies dashboard empty state uses h2 heading', () => {
      const htmlPath = path.resolve(__dirname, '../src/dashboard/index.html');
      const htmlContent = fs.readFileSync(htmlPath, 'utf8');

      expect(htmlContent).toContain('<h1 class="header-title">VidDock</h1>');
      expect(htmlContent).toMatch(/<h2[^>]*class="empty-state-title"[^>]*>No Download Tasks Found<\/h2>/);
    });

    it('verifies settings native companion setup heading uses h3', () => {
      const htmlPath = path.resolve(__dirname, '../src/settings/index.html');
      const htmlContent = fs.readFileSync(htmlPath, 'utf8');

      expect(htmlContent).toContain('<h3>Native Companion Setup</h3>');
    });
  });

  // =========================================================================
  // 2. Keyboard Accessibility & Shortcuts (WCAG 2.1.4)
  // =========================================================================
  describe('Keyboard Accessibility & Character Key Shortcuts', () => {
    it('ignores single key "r" without Alt modifier for rescan', () => {
      const controller = new PopupController();
      (controller as unknown as { bindStaticEvents: () => void })['bindStaticEvents']();

      const refreshSpy = vi.spyOn(controller as unknown as { rescanMedia: () => void }, 'rescanMedia');

      // Press bare "r"
      (globalThis as unknown as { document: { dispatchEvent: (e: unknown) => void } }).document.dispatchEvent({
        type: 'keydown',
        key: 'r',
        altKey: false,
        metaKey: false,
      });

      expect(refreshSpy).not.toHaveBeenCalled();
    });

    it('triggers rescan when Alt+R is pressed', () => {
      const controller = new PopupController();
      (controller as unknown as { bindStaticEvents: () => void })['bindStaticEvents']();

      let clicked = false;
      const refreshBtn = elements.get('btn-refresh-media')!;
      refreshBtn.click = () => {
        clicked = true;
      };

      (globalThis as unknown as { document: { dispatchEvent: (e: unknown) => void } }).document.dispatchEvent({
        type: 'keydown',
        key: 'r',
        altKey: true,
        metaKey: false,
      });

      expect(clicked).toBe(true);
    });

    it('ignores AltGr+R (altKey + ctrlKey) on international keyboards without triggering rescan', () => {
      const controller = new PopupController();
      (controller as unknown as { bindStaticEvents: () => void })['bindStaticEvents']();

      let clicked = false;
      const refreshBtn = elements.get('btn-refresh-media')!;
      refreshBtn.click = () => {
        clicked = true;
      };

      (globalThis as unknown as { document: { dispatchEvent: (e: unknown) => void } }).document.dispatchEvent({
        type: 'keydown',
        key: 'r',
        altKey: true,
        ctrlKey: true,
        metaKey: false,
      });

      expect(clicked).toBe(false);
    });

    it('verifies token chips in settings/index.html have role="button" and tabindex="0"', () => {
      const htmlPath = path.resolve(__dirname, '../src/settings/index.html');
      const htmlContent = fs.readFileSync(htmlPath, 'utf8');

      expect(htmlContent).toMatch(/<span[^>]*class="token-chip"[^>]*role="button"[^>]*tabindex="0"/);
      expect(htmlContent).toContain('aria-label="Insert title token"');
    });

    it('verifies user-select is enabled on popup body and media text elements', () => {
      const popupCssPath = path.resolve(__dirname, '../src/popup/style.css');
      const popupCss = fs.readFileSync(popupCssPath, 'utf8');

      // body should NOT have user-select: none
      expect(popupCss).not.toMatch(/body\s*\{[^}]*user-select:\s*none;/);

      // media-title and media-duration should have user-select: text
      expect(popupCss).toMatch(/\.media-title\s*\{[^}]*user-select:\s*text;/);
      expect(popupCss).toMatch(/\.media-duration\s*\{[^}]*user-select:\s*text;/);
    });
  });

  // =========================================================================
  // 3. Media Poster Thumbnails & Fallbacks
  // =========================================================================
  describe('Media Poster Thumbnail Rendering', () => {
    it('renders video poster thumbnail in media card when posterUrl or thumbnail is present', () => {
      const controller = new PopupController();
      const mediaList = elements.get('media-list')!;

      const itemWithPoster: MediaItem = {
        id: 'poster-1',
        url: 'https://example.com/video.mp4',
        pageUrl: 'https://example.com',
        tabId: 1,
        title: 'Video With Poster',
        kind: 'direct',
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        thumbnail: 'https://example.com/poster.jpg',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now(),
      };

      (controller as unknown as { state: Partial<PopupState> }).state = {
        items: [itemWithPoster],
        tasks: [],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const card = mediaList.children[0];
      expect(card).toBeDefined();

      const thumb = card?.querySelector('.media-thumbnail');
      expect(thumb).not.toBeNull();
      expect(thumb?.src).toBe('https://example.com/poster.jpg');
    });

    it('falls back gracefully to video SVG icon when thumbnail fails to load', () => {
      const controller = new PopupController();
      const mediaList = elements.get('media-list')!;

      const itemWithBrokenPoster: MediaItem = {
        id: 'poster-broken',
        url: 'https://example.com/video.mp4',
        pageUrl: 'https://example.com',
        tabId: 1,
        title: 'Broken Poster Video',
        kind: 'direct',
        source: 'dom',
        hasVideo: true,
        hasAudio: true,
        thumbnail: 'https://example.com/404.jpg',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now(),
      };

      (controller as unknown as { state: Partial<PopupState> }).state = {
        items: [itemWithBrokenPoster],
        tasks: [],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const card = mediaList.children[0]!;
      const img = card.querySelector('.media-thumbnail')!;
      expect(img).not.toBeNull();

      // Trigger onerror on image
      img.onerror?.();

      const fallback = card.querySelector('.media-thumbnail-fallback');
      expect(fallback).not.toBeNull();
    });
  });

  // =========================================================================
  // 4. Batch Multi-Select Checkboxes & Dynamic Actions
  // =========================================================================
  describe('Batch Multi-Selection & Dynamic Actions', () => {
    it('renders multi-select checkboxes on downloadable cards and shows Select All toggle', () => {
      const controller = new PopupController();
      const btnDownloadAll = elements.get('btn-download-all')!;
      const selectAllContainer = elements.get('select-all-container')!;
      const mediaList = elements.get('media-list')!;

      const items: MediaItem[] = [
        {
          id: 'batch-1',
          url: 'https://example.com/1.m3u8',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Batch Item 1',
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
          id: 'batch-2',
          url: 'https://example.com/2.m3u8',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Batch Item 2',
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
          id: 'batch-3',
          url: 'https://example.com/3.m3u8',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Batch Item 3',
          kind: 'hls',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];

      (controller as unknown as { state: Partial<PopupState> }).state = {
        items,
        tasks: [],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      expect(selectAllContainer.classList.contains('hidden')).toBe(false);
      expect(btnDownloadAll.classList.contains('hidden')).toBe(false);
      expect(btnDownloadAll.textContent).toBe('Download All');

      // Verify each card contains a checkbox
      const checkboxes = mediaList.querySelectorAll('.media-select-checkbox');
      expect(checkboxes.length).toBe(3);
      expect(checkboxes.every((cb) => cb.checked === true)).toBe(true);
    });

    it('updates button to "Download Selected (N)" when a subset of items is selected', () => {
      const controller = new PopupController();
      const btnDownloadAll = elements.get('btn-download-all')!;
      const mediaList = elements.get('media-list')!;

      const items: MediaItem[] = [
        {
          id: 'item-a',
          url: 'https://example.com/a.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item A',
          kind: 'direct',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'item-b',
          url: 'https://example.com/b.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item B',
          kind: 'direct',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];

      (controller as unknown as { state: Partial<PopupState> }).state = {
        items,
        tasks: [],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const checkboxes = mediaList.querySelectorAll('.media-select-checkbox');
      expect(checkboxes.length).toBe(2);

      // Uncheck first checkbox
      const firstCb = checkboxes[0]!;
      firstCb.checked = false;
      firstCb.dispatchEvent({ type: 'change' });

      expect(btnDownloadAll.textContent).toBe('Download Selected (1)');
      expect(btnDownloadAll.disabled).toBe(false);
    });

    it('queues only the selected items when Download Selected is triggered', async () => {
      const controller = new PopupController();
      const btnDownloadAll = elements.get('btn-download-all')!;
      const mediaList = elements.get('media-list')!;

      const items: MediaItem[] = [
        {
          id: 'item-x',
          url: 'https://example.com/x.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item X',
          kind: 'direct',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'item-y',
          url: 'https://example.com/y.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item Y',
          kind: 'direct',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];

      (controller as unknown as { state: Partial<PopupState> }).state = {
        items,
        tasks: [],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const checkboxes = mediaList.querySelectorAll('.media-select-checkbox');

      // Uncheck item-y
      const cbY = checkboxes[1]!;
      cbY.checked = false;
      cbY.dispatchEvent({ type: 'change' });

      const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
      btnDownloadAll.dispatchEvent({ type: 'click' });

      await vi.waitFor(() => {
        // item-x was selected and should be queued
        expect(sendSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'startDownload',
            params: expect.objectContaining({ itemId: 'item-x' }),
          }),
        );
        // item-y was unselected and should NOT be queued
        expect(sendSpy).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'startDownload',
            params: expect.objectContaining({ itemId: 'item-y' }),
          }),
        );
      });
    });

    it('toggles all checkboxes when Select All is switched', () => {
      const controller = new PopupController();
      const mediaList = elements.get('media-list')!;
      const btnDownloadAll = elements.get('btn-download-all')!;

      const items: MediaItem[] = [
        {
          id: 'item-1',
          url: 'https://example.com/1.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item 1',
          kind: 'direct',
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
          url: 'https://example.com/2.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item 2',
          kind: 'direct',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];

      (controller as unknown as { state: Partial<PopupState> }).state = {
        items,
        tasks: [],
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      // Deselect all
      controller.toggleSelectAll(false);
      let checkboxes = mediaList.querySelectorAll('.media-select-checkbox');
      expect(checkboxes.every((cb) => cb.checked === false)).toBe(true);
      expect(btnDownloadAll.disabled).toBe(true);
      expect(btnDownloadAll.textContent).toBe('Download Selected (0)');

      // Select all
      controller.toggleSelectAll(true);
      checkboxes = mediaList.querySelectorAll('.media-select-checkbox');
      expect(checkboxes.every((cb) => cb.checked === true)).toBe(true);
      expect(btnDownloadAll.disabled).toBe(false);
      expect(btnDownloadAll.textContent).toBe('Download All');
    });

    it('aborts downloadAll when 0 items are selected (queues zero items)', async () => {
      const controller = new PopupController();
      const items: MediaItem[] = [
        {
          id: 'item-1',
          url: 'https://example.com/1.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item 1',
          kind: 'direct',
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
          url: 'https://example.com/2.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item 2',
          kind: 'direct',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];
      (controller as unknown as { state: Partial<PopupState> }).state = { items, tasks: [] };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      // Deselect all
      controller.toggleSelectAll(false);

      const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');
      await controller.downloadAll();

      const queued = sendSpy.mock.calls.filter((c) => (c[0] as { type?: string })?.type === 'startDownload');
      expect(queued.length).toBe(0);

      const btnDownloadAll = elements.get('btn-download-all')!;
      expect(btnDownloadAll.disabled).toBe(true);
      expect(btnDownloadAll.textContent).toBe('Download Selected (0)');
    });

    it('locks download button and rejects re-entrant calls while downloadAll is awaiting', async () => {
      const controller = new PopupController();
      const items: MediaItem[] = [
        {
          id: 'item-1',
          url: 'https://example.com/1.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item 1',
          kind: 'direct',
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
          url: 'https://example.com/2.mp4',
          pageUrl: 'https://example.com',
          tabId: 1,
          title: 'Item 2',
          kind: 'direct',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];
      (controller as unknown as { state: Partial<PopupState> }).state = { items, tasks: [] };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const pendingResolvers: ((val: unknown) => void)[] = [];
      let inFlight = true;
      vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(() => {
        if (inFlight) {
          return new Promise((resolve) => {
            pendingResolvers.push(resolve);
          });
        }
        return Promise.resolve({ ok: true, data: { taskId: 't1' } });
      });

      const btnDownloadAll = elements.get('btn-download-all')!;

      // Start downloadAll (in flight)
      const downloadPromise = controller.downloadAll();
      expect(btnDownloadAll.disabled).toBe(true);
      expect(btnDownloadAll.textContent).toBe('Downloading...');

      // Background update occurs while downloading
      controller.updateBatchSelectionUI();
      // Button must remain disabled and in Downloading... state
      expect(btnDownloadAll.disabled).toBe(true);
      expect(btnDownloadAll.textContent).toBe('Downloading...');

      // Re-entrant invocation does not trigger extra downloads
      const secondPromise = controller.downloadAll();
      await secondPromise;

      inFlight = false;
      pendingResolvers.forEach((r) => r({ ok: true, data: { taskId: 't1' } }));
      await downloadPromise;
    });

    it('prevents newly detected media from auto-selecting after user deselects all', () => {
      const controller = new PopupController();
      const mediaList = elements.get('media-list')!;
      const btnDownloadAll = elements.get('btn-download-all')!;

      const item1: MediaItem = {
        id: 'item-1',
        url: 'https://example.com/1.mp4',
        pageUrl: 'https://example.com',
        tabId: 1,
        title: 'Item 1',
        kind: 'direct',
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        qualities: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now(),
      };
      const item2: MediaItem = {
        id: 'item-2',
        url: 'https://example.com/2.mp4',
        pageUrl: 'https://example.com',
        tabId: 1,
        title: 'Item 2',
        kind: 'direct',
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        qualities: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now(),
      };

      (controller as unknown as { state: Partial<PopupState> }).state = { items: [item1, item2], tasks: [] };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      // Deselect all
      controller.toggleSelectAll(false);

      // New item detected
      const item3: MediaItem = {
        id: 'item-3',
        url: 'https://example.com/3.mp4',
        pageUrl: 'https://example.com',
        tabId: 1,
        title: 'Item 3',
        kind: 'direct',
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        qualities: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now(),
      };
      (controller as unknown as { state: Partial<PopupState> }).state = { items: [item1, item2, item3], tasks: [] };
      mediaList.children.length = 0;
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const checkboxes = mediaList.querySelectorAll('.media-select-checkbox');
      expect(checkboxes.length).toBe(3);
      // All 3 checkboxes must remain unchecked!
      expect(checkboxes.every((cb) => cb.checked === false)).toBe(true);
      expect(btnDownloadAll.disabled).toBe(true);
      expect(btnDownloadAll.textContent).toBe('Download Selected (0)');
    });
  });

  // =========================================================================
  // 5. WCAG 2.2 SC 2.5.3 Label in Name Regression Guard
  // =========================================================================
  describe('WCAG 2.2 SC 2.5.3 Label in Name', () => {
    function normalizeLabelText(raw: string): string {
      return raw
        .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/[→←↑↓]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
    }

    function getVisibleButtonText(button: MockElement): string {
      const source = button.textContent.trim() ? button.textContent : button.innerHTML || '';
      return normalizeLabelText(source);
    }

    function assertButtonLabelInName(button: MockElement): void {
      const ariaLabel = button.getAttribute('aria-label');
      if (ariaLabel === null) return;
      const visible = getVisibleButtonText(button);
      if (!visible) return;
      expect(normalizeLabelText(ariaLabel).startsWith(visible)).toBe(true);
    }

    function makeItem(overrides: Partial<MediaItem> = {}): MediaItem {
      return {
        id: 'item-1',
        url: 'https://example.com/video.m3u8',
        pageUrl: 'https://example.com/watch',
        tabId: 1,
        title: 'Lecture 01',
        kind: 'hls',
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        qualities: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now(),
        ...overrides,
      };
    }

    function makeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
      return {
        id: 'task-1',
        title: 'Weekly Seminar',
        state: 'downloading',
        engine: 'native',
        kind: 'hls',
        sourceUrl: 'https://example.com/video.m3u8',
        pageUrl: 'https://example.com/watch',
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
        ...overrides,
      };
    }

    it('formats and applies accessible button labels per WCAG Techniques G208 and G211', () => {
      expect(formatAccessibleLabel('Stop & Save', 'Live Event')).toBe('Stop & Save: Live Event');
      expect(formatAccessibleLabel('Download All')).toBe('Download All');
      expect(formatAccessibleLabel('Download All', '   ')).toBe('Download All');

      const btn = createMockElement('test-btn', 'button');
      setAccessibleButtonLabel(btn, 'Stop & Save', 'Live Event');
      expect(btn.getAttribute('aria-label')).toBe('Stop & Save: Live Event');

      setAccessibleButtonLabel(btn, 'Stopping...');
      expect(btn.getAttribute('aria-label')).toBeNull();
    });

    it('ensures static Popup HTML controls satisfy SC 2.5.3 Label in Name', () => {
      const htmlPath = path.resolve(__dirname, '../src/popup/index.html');
      const htmlContent = fs.readFileSync(htmlPath, 'utf8');

      const downloadAllMatch = htmlContent.match(/<button[^>]*id="btn-download-all"[^>]*>/);
      expect(downloadAllMatch).not.toBeNull();
      expect(downloadAllMatch![0]).not.toContain('aria-label=');

      const dockViewAllMatch = htmlContent.match(/<button[^>]*id="dock-view-all"[^>]*>([\s\S]*?)<\/button>/);
      expect(dockViewAllMatch).not.toBeNull();
      const ariaMatch = dockViewAllMatch![0].match(/aria-label="([^"]+)"/);
      expect(ariaMatch).not.toBeNull();
      expect(normalizeLabelText(ariaMatch![1]!).startsWith(normalizeLabelText(dockViewAllMatch![1]!))).toBe(true);
    });

    it('ensures all Popup buttons across batch, video, live, companion-missing, and transition states satisfy SC 2.5.3', async () => {
      const controller = new PopupController();
      const mediaList = elements.get('media-list')!;
      const btnDownloadAll = elements.get('btn-download-all')!;
      const dock = elements.get('tasks-summary-dock')!;

      // 1. Batch selection, video download, live recording, and active live stop in card + dock
      const vodItem = makeItem({ id: 'vod-1', title: 'VOD Lecture' });
      const liveReadyItem = makeItem({ id: 'live-ready', title: 'Town Hall', isLive: true });
      const liveActiveItem = makeItem({
        id: 'live-active',
        url: 'https://example.com/active-live.m3u8',
        title: 'Keynote Stream',
        isLive: true,
      });
      const activeLiveTask = makeTask({
        id: 'task-live-1',
        title: 'Keynote Stream',
        state: 'downloading',
        isLive: true,
        sourceUrl: liveActiveItem.url,
      });

      (controller as unknown as { state: Partial<PopupState> }).state = {
        items: [vodItem, liveReadyItem, liveActiveItem],
        tasks: [activeLiveTask],
        native: { connected: true, version: '1.0.0', ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' },
      };
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();
      (controller as unknown as { renderTasksDock: (force?: boolean) => void })['renderTasksDock'](true);

      expect(btnDownloadAll.textContent).toBe('Download All');
      expect(btnDownloadAll.getAttribute('aria-label')).toBeNull();
      assertButtonLabelInName(btnDownloadAll);

      const popupButtons = [...mediaList.querySelectorAll('button'), ...dock.querySelectorAll('button')];
      expect(popupButtons.length).toBeGreaterThanOrEqual(4);
      for (const btn of popupButtons) {
        assertButtonLabelInName(btn);
      }

      const cardStopBtn = mediaList.querySelector('.btn-stop-live')!;
      expect(cardStopBtn.textContent).toBe('Stop & Save');
      expect(cardStopBtn.getAttribute('aria-label')).toBe('Stop & Save: Keynote Stream');

      const dockStopBtn = dock.querySelector('.dock-stop-btn')!;
      expect(dockStopBtn.textContent).toBe('Stop & Save');
      expect(dockStopBtn.getAttribute('aria-label')).toBe('Stop & Save: Keynote Stream');

      // Clicking Stop & Save transitions to Stopping... and clears stale aria-label
      vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true, data: { taskId: 'task-live-2' } });
      cardStopBtn.dispatchEvent({ type: 'click' });
      expect(cardStopBtn.textContent).toBe('Stopping...');
      expect(cardStopBtn.getAttribute('aria-label')).toBeNull();
      assertButtonLabelInName(cardStopBtn);

      dockStopBtn.dispatchEvent({ type: 'click' });
      expect(dockStopBtn.textContent).toBe('Stopping...');
      expect(dockStopBtn.getAttribute('aria-label')).toBeNull();
      assertButtonLabelInName(dockStopBtn);

      // Clicking Download Video transitions to Queued in VidDock and clears stale aria-label
      const vodCard = mediaList.children[0]!;
      const vodBtn = vodCard.querySelector('button.btn-primary')!;
      expect(vodBtn.getAttribute('aria-label')).toBe('Download Video: VOD Lecture');
      await (
        controller as unknown as { downloadMediaItem: (item: MediaItem, card?: MockElement) => Promise<void> }
      ).downloadMediaItem(vodItem, vodCard);
      expect(vodBtn.textContent).toBe('Queued in VidDock');
      expect(vodBtn.getAttribute('aria-label')).toBeNull();
      assertButtonLabelInName(vodBtn);

      // 2. Companion missing state (regular media + Mediasite presentation)
      mediaList.children.length = 0;
      const mediasiteItem = makeItem({
        id: 'ms-1',
        title: 'Mediasite Lecture',
        source: 'mediasite',
        groupId: 'ms-group-1',
      });
      (controller as unknown as { state: Partial<PopupState> }).state = {
        items: [vodItem, mediasiteItem],
        tasks: [],
        native: { connected: false, error: 'Host not installed' },
      };
      (controller as unknown as { lastMediaSignature: string }).lastMediaSignature = '';
      (controller as unknown as { renderMediaList: () => void })['renderMediaList']();

      const companionButtons = mediaList.querySelectorAll('button.btn-primary');
      expect(companionButtons.length).toBe(2);
      for (const btn of companionButtons) {
        expect(btn.textContent).toBe('Install companion to download');
        expect(btn.getAttribute('aria-label')).toBe('Install companion to download: open VidDock settings');
        assertButtonLabelInName(btn);
      }
    });

    it('ensures all Dashboard task action buttons across all states satisfy SC 2.5.3', () => {
      const dashboard = new DashboardController();
      const createCard = (task: DownloadTask) =>
        (dashboard as unknown as { createTaskCard: (t: DownloadTask) => MockElement }).createTaskCard(task);

      const taskVariants: DownloadTask[] = [
        makeTask({ id: 't-active', title: 'Active VOD', state: 'downloading', isLive: false }),
        makeTask({ id: 't-active-live', title: 'Active Live', state: 'downloading', isLive: true }),
        makeTask({ id: 't-paused', title: 'Paused VOD', state: 'paused', isLive: false }),
        makeTask({ id: 't-paused-live', title: 'Paused Live', state: 'paused', isLive: true }),
        makeTask({ id: 't-queued', title: 'Queued VOD', state: 'queued', interrupted: false }),
        makeTask({ id: 't-interrupted', title: 'Interrupted VOD', state: 'queued', interrupted: true }),
        makeTask({ id: 't-completed', title: 'Done VOD', state: 'completed', outputPath: '/tmp/done.mp4' }),
        makeTask({ id: 't-failed', title: 'Failed VOD', state: 'failed' }),
        makeTask({ id: 't-cancelled', title: 'Cancelled VOD', state: 'cancelled' }),
      ];

      const cards = taskVariants.map(createCard);
      for (const card of cards) {
        const buttons = card.querySelectorAll('button');
        expect(buttons.length).toBeGreaterThan(0);
        for (const btn of buttons) {
          assertButtonLabelInName(btn);
        }
      }

      // Explicit checks for the three Dashboard buttons fixed by SC 2.5.3
      const activeLiveStop = cards[1]!.querySelector('.btn-stop')!;
      expect(activeLiveStop.textContent).toBe('Stop & Save');
      expect(activeLiveStop.getAttribute('aria-label')).toBe('Stop & Save: Active Live');

      const pausedLiveRetry = cards[3]!.querySelector('[data-action="retry"]')!;
      expect(pausedLiveRetry.textContent).toBe('Start New');
      expect(pausedLiveRetry.getAttribute('aria-label')).toBe('Start New: live capture for Paused Live');

      const queuedStart = cards[4]!.querySelector('.btn-start')!;
      expect(queuedStart.textContent).toBe('Start Now');
      expect(queuedStart.getAttribute('aria-label')).toBe('Start Now: Queued VOD');

      const interruptedStart = cards[5]!.querySelector('.btn-start')!;
      expect(interruptedStart.textContent).toBe('Start Now');
      expect(interruptedStart.getAttribute('aria-label')).toBe(
        'Start Now: resume interrupted download Interrupted VOD',
      );
    });
  });
});
