import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, MediaItem, PopupState } from '@viddock/shared';
import { isIndeterminateTask, PopupController, sanitizePosterUrl } from '../src/popup/index.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Minimal deterministic DOM mock with real focus semantics (node environment).
// ---------------------------------------------------------------------------

interface MockClassList {
  add: (...tokens: string[]) => void;
  remove: (...tokens: string[]) => void;
  toggle: (token: string, force?: boolean) => boolean;
  contains: (token: string) => boolean;
}

class MockElement {
  id: string;
  tagName: string;
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, ((event: unknown) => void)[]>();
  style: Record<string, string> = {};
  textContent = '';
  title = '';
  value = '';
  checked = false;
  indeterminate = false;
  disabled = false;
  selected = false;
  src: string | undefined;
  alt = '';
  referrerPolicy: string | undefined;
  loading: string | undefined;
  decoding: string | undefined;
  width = 0;
  height = 0;
  onerror: (() => void) | null = null;
  private classes = new Set<string>();
  private doc: MockDocument;

  constructor(doc: MockDocument, id = '', tagName = 'div') {
    this.doc = doc;
    this.id = id;
    this.tagName = tagName;
  }

  get className(): string {
    return Array.from(this.classes).join(' ');
  }

  set className(value: string) {
    this.classes = new Set(value.split(/\s+/).filter(Boolean));
  }

  get classList(): MockClassList {
    return {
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
  }

  get innerHTML(): string {
    return '';
  }

  set innerHTML(value: string) {
    if (value === '') this.clearChildren();
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  appendChild(child: MockElement): MockElement {
    child.detach();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: MockElement, reference: MockElement | null): MockElement {
    child.detach();
    child.parentElement = this;
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index >= 0) this.children.splice(index, 0, child);
    else this.children.push(child);
    return child;
  }

  replaceWith(next: MockElement): void {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    next.detach();
    next.parentElement = parent;
    parent.children.splice(index, 1, next);
    this.parentElement = null;
    if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body;
  }

  remove(): void {
    if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body;
    this.detach();
  }

  detach(): void {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  focus(): void {
    this.doc.activeElement = this;
  }

  click(): void {
    this.dispatchEvent({ type: 'click' });
  }

  addEventListener(event: string, listener: (payload: unknown) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  dispatchEvent(event: { type: string; [key: string]: unknown }): void {
    const list = this.listeners.get(event.type) ?? [];
    for (const listener of [...list]) listener(event);
  }

  querySelector(selector: string): MockElement | null {
    return findAll(this, selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MockElement[] {
    return findAll(this, selector);
  }

  private clearChildren(): void {
    const current = this.doc.activeElement;
    if (current && current !== this.doc.body && isDescendantOf(current, this)) {
      this.doc.activeElement = this.doc.body;
    }
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    // A browser clamps scroll when the scrolled content shrinks.
    if (this.parentElement && typeof this.parentElement.style === 'object') {
      (this.parentElement as unknown as { scrollTop: number }).scrollTop = 0;
    }
  }
}

function isDescendantOf(element: MockElement, ancestor: MockElement): boolean {
  let current: MockElement | null = element;
  while (current) {
    if (current === ancestor) return true;
    current = current.parentElement;
  }
  return false;
}

function matchesSimple(element: MockElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  if (trimmed.includes(',')) return trimmed.split(',').some((part) => matchesSimple(element, part));
  const notMatch = /:not\(([^)]*)\)/.exec(trimmed);
  if (notMatch) {
    const base = trimmed.replace(notMatch[0], '');
    return matchesSimple(element, base) && !matchesSimple(element, notMatch[1] ?? '');
  }
  if (trimmed.startsWith('#')) return element.id === trimmed.slice(1);
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const expression = trimmed.slice(1, -1);
    if (expression.includes('=')) {
      const [name, rawValue] = expression.split('=');
      const value = (rawValue ?? '').replace(/^["']|["']$/g, '');
      return element.getAttribute(name ?? '') === value;
    }
    return element.hasAttribute(expression);
  }
  if (trimmed.startsWith('.'))
    return trimmed
      .slice(1)
      .split('.')
      .every((token) => element.classList.contains(token));
  const [tag, ...tokens] = trimmed.split('.');
  if (tag && element.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  return tokens.every((token) => element.classList.contains(token));
}

function findAll(root: MockElement, selector: string): MockElement[] {
  const results: MockElement[] = [];
  for (const child of root.children) {
    if (matchesSimple(child, selector)) results.push(child);
    results.push(...findAll(child, selector));
  }
  return results;
}

class MockDocument {
  body = new MockElement(this, 'body', 'body');
  activeElement: MockElement = this.body;
  private elements = new Map<string, MockElement>();
  private listeners = new Map<string, ((event: unknown) => void)[]>();

  register(element: MockElement): MockElement {
    if (element.id) this.elements.set(element.id, element);
    return element;
  }

  createElement(tagName: string): MockElement {
    return new MockElement(this, '', tagName);
  }

  getElementById(id: string): MockElement | null {
    return this.elements.get(id) ?? null;
  }

  querySelector(selector: string): MockElement | null {
    for (const element of this.elements.values()) {
      if (element !== this.body && matchesSimple(element, selector)) return element;
      const nested = element.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const seen = new Set<MockElement>();
    for (const element of this.elements.values()) {
      if (element === this.body) continue;
      if (matchesSimple(element, selector) && !seen.has(element)) {
        seen.add(element);
        results.push(element);
      }
      for (const nested of element.querySelectorAll(selector)) {
        if (!seen.has(nested)) {
          seen.add(nested);
          results.push(nested);
        }
      }
    }
    return results;
  }

  addEventListener(event: string, listener: (payload: unknown) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  dispatchEvent(event: { type: string; [key: string]: unknown }): void {
    const list = this.listeners.get(event.type) ?? [];
    for (const listener of [...list]) listener(event);
  }
}

interface Page {
  doc: MockDocument;
  root: MockElement;
  header: MockElement;
  main: MockElement;
  modal: MockElement;
  dismissButton: MockElement;
  mediaList: MockElement;
  dock: MockElement;
  progressTrack: MockElement;
}

function createElementWithClass(doc: MockDocument, className: string, tagName = 'div'): MockElement {
  const element = new MockElement(doc, '', tagName);
  element.className = className;
  doc.register(element);
  return element;
}

function buildPage(): Page {
  const doc = new MockDocument();
  const root = doc.register(new MockElement(doc, 'popup-root', 'div'));
  root.className = 'popup-container';

  const header = createElementWithClass(doc, 'popup-header', 'header');
  const main = createElementWithClass(doc, 'popup-main', 'main');
  const dock = doc.register(new MockElement(doc, 'tasks-summary-dock', 'footer'));
  dock.className = 'tasks-summary-dock hidden';
  root.appendChild(header);
  root.appendChild(main);
  root.appendChild(dock);

  const hostPill = doc.register(new MockElement(doc, 'host-status-pill', 'button'));
  hostPill.className = 'status-pill status-connecting';
  const hostText = doc.register(new MockElement(doc, 'host-status-text', 'span'));
  hostPill.appendChild(hostText);
  doc.register(new MockElement(doc, 'host-status-live', 'span'));
  const openDashboard = doc.register(new MockElement(doc, 'btn-open-dashboard', 'button'));
  const openSettings = doc.register(new MockElement(doc, 'btn-open-settings', 'button'));
  header.appendChild(hostPill);
  header.appendChild(openDashboard);
  header.appendChild(openSettings);

  const loading = doc.register(new MockElement(doc, 'popup-loading', 'div'));
  loading.className = 'loading-state';
  const reconnect = doc.register(new MockElement(doc, 'popup-reconnect-status', 'div'));
  reconnect.className = 'reconnect-status hidden';
  const errorBanner = doc.register(new MockElement(doc, 'popup-error-banner', 'div'));
  errorBanner.className = 'banner banner-error hidden';
  const errorText = doc.register(new MockElement(doc, 'popup-error-text', 'span'));
  errorBanner.appendChild(errorText);
  doc.register(new MockElement(doc, 'btn-popup-retry', 'button'));
  doc.register(new MockElement(doc, 'btn-popup-error-dashboard', 'button'));

  const sectionHeader = doc.register(new MockElement(doc, 'media-section-header', 'div'));
  sectionHeader.className = 'section-header';
  const mediaCount = doc.register(new MockElement(doc, 'media-count', 'span'));
  sectionHeader.appendChild(mediaCount);
  const selectAll = doc.register(new MockElement(doc, 'select-all-container', 'label'));
  selectAll.className = 'select-all-container hidden';
  const selectAllCheckbox = doc.register(new MockElement(doc, 'chk-select-all', 'input'));
  selectAll.appendChild(selectAllCheckbox);
  doc.register(new MockElement(doc, 'select-all-text', 'span'));
  const downloadAll = doc.register(new MockElement(doc, 'btn-download-all', 'button'));
  downloadAll.className = 'btn-secondary btn-sm hidden';
  const refresh = doc.register(new MockElement(doc, 'btn-refresh-media', 'button'));
  refresh.className = 'btn-text-action';
  const emptyRescan = doc.register(new MockElement(doc, 'btn-empty-rescan', 'button'));

  const mediaList = doc.register(new MockElement(doc, 'media-list', 'div'));
  mediaList.className = 'media-list';
  const emptyState = doc.register(new MockElement(doc, 'empty-state', 'div'));
  emptyState.className = 'empty-state hidden';
  emptyState.appendChild(emptyRescan);
  main.appendChild(errorBanner);
  main.appendChild(sectionHeader);
  main.appendChild(mediaList);
  main.appendChild(emptyState);
  main.appendChild(selectAll);
  main.appendChild(downloadAll);
  main.appendChild(refresh);

  doc.register(new MockElement(doc, 'ffmpeg-warning-banner', 'div'));
  doc.register(new MockElement(doc, 'link-setup-ffmpeg', 'a'));

  const dockHeader = createElementWithClass(doc, 'dock-header');
  const dockTitle = createElementWithClass(doc, 'dock-title');
  const dockIndicator = doc.register(new MockElement(doc, 'dock-status-indicator', 'span'));
  dockIndicator.className = 'pulse-indicator';
  const dockCount = doc.register(new MockElement(doc, 'dock-task-count', 'span'));
  const dockDetail = doc.register(new MockElement(doc, 'dock-task-detail', 'span'));
  dockDetail.className = 'dock-detail hidden';
  const dockSpeed = doc.register(new MockElement(doc, 'dock-task-speed', 'span'));
  dockTitle.appendChild(dockIndicator);
  dockTitle.appendChild(dockCount);
  dockTitle.appendChild(dockDetail);
  dockTitle.appendChild(dockSpeed);
  const viewAll = doc.register(new MockElement(doc, 'dock-view-all', 'button'));
  dockHeader.appendChild(dockTitle);
  dockHeader.appendChild(viewAll);
  const progressTrack = createElementWithClass(doc, 'progress-track');
  const progressFill = doc.register(new MockElement(doc, 'dock-progress-fill', 'div'));
  progressFill.className = 'progress-fill';
  progressTrack.appendChild(progressFill);
  dock.appendChild(dockHeader);
  dock.appendChild(progressTrack);

  const modal = doc.register(new MockElement(doc, 'onboarding-modal', 'div'));
  modal.className = 'onboarding-overlay hidden';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  const card = createElementWithClass(doc, 'onboarding-card');
  doc.register(new MockElement(doc, 'onboarding-title', 'h2'));
  doc.register(new MockElement(doc, 'onboarding-subtitle', 'p'));
  const dismissButton = doc.register(new MockElement(doc, 'btn-onboarding-dismiss', 'button'));
  dismissButton.className = 'btn-primary onboarding-btn';
  card.appendChild(dismissButton);
  modal.appendChild(card);
  root.appendChild(modal);

  (globalThis as unknown as { document: unknown }).document = doc;
  return { doc, root, header, main, modal, dismissButton, mediaList, dock, progressTrack };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function mediaItem(overrides: Partial<MediaItem> & Pick<MediaItem, 'id'>): MediaItem {
  const { id, ...rest } = overrides;
  return {
    id,
    tabId: 1,
    kind: 'hls',
    url: `https://example.com/${id}/master.m3u8`,
    title: overrides.title ?? `Item ${id}`,
    pageUrl: 'https://example.com/watch',
    qualities: [
      { id: 'q1080', label: '1080p', height: 1080, ref: 'https://example.com/1080.m3u8' },
      { id: 'q720', label: '720p', height: 720, ref: 'https://example.com/720.m3u8' },
    ],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: 1_700_000_000_000,
    ...rest,
  };
}

function downloadTask(overrides: Partial<DownloadTask> & Pick<DownloadTask, 'id' | 'state'>): DownloadTask {
  const { id, state, ...rest } = overrides;
  return {
    id,
    title: overrides.title ?? `Task ${id}`,
    state,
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
      elapsedMs: 1000,
    },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...rest,
  };
}

function popupState(overrides: Partial<PopupState> = {}): PopupState {
  return {
    tabId: 1,
    tabTitle: 'Test page',
    tabUrl: 'https://example.com/watch',
    items: [],
    tasks: [],
    settings: {} as PopupState['settings'],
    native: { connected: false },
    scanning: false,
    ...overrides,
  };
}

interface PopupInternals {
  state: PopupState;
  renderMediaList: (force?: boolean) => void;
  renderTasksDock: (force?: boolean) => void;
  refreshState: () => Promise<void>;
  retryLoad: () => Promise<void>;
  createMediaCard: (item: MediaItem, showSelection?: boolean) => MockElement;
  createMediasitePresentationCard: (groupId: string, items: MediaItem[], showSelection?: boolean) => MockElement;
  bindStaticEvents: () => void;
}

function internals(controller: PopupController): PopupInternals {
  return controller as unknown as PopupInternals;
}

// ---------------------------------------------------------------------------
// WCAG helpers (WCAG 2.1 relative luminance)
// ---------------------------------------------------------------------------

function sRGBtoLin(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const r = sRGBtoLin(parseInt(value.substring(0, 2), 16) / 255);
  const g = sRGBtoLin(parseInt(value.substring(2, 4), 16) / 255);
  const b = sRGBtoLin(parseInt(value.substring(4, 6), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const a = luminance(hexA);
  const b = luminance(hexB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function composite(r: number, g: number, b: number, alpha: number, backgroundHex: string): string {
  const background = backgroundHex.replace('#', '');
  const channels = [r, g, b].map((channel, index) =>
    Math.round(channel * alpha + parseInt(background.substring(index * 2, index * 2 + 2), 16) * (1 - alpha)),
  );
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

function readSource(relativePath: string): string {
  return fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8');
}

function tokenPair(css: string, name: string): [string, string] {
  const match = new RegExp(`--${name}:\\s*light-dark\\(\\s*(#[0-9a-fA-F]{6})\\s*,\\s*(#[0-9a-fA-F]{6})\\s*\\);`).exec(
    css,
  );
  expect(match, `token --${name} must exist`).not.toBeNull();
  return [match![1]!, match![2]!];
}

describe('POPUP-THIRD-PASS: focus preservation, dock truth, dialog a11y, simplification, tokens', () => {
  let page: Page;

  beforeEach(() => {
    page = buildPage();
    setupChromeMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Focus preservation across live re-renders
  // -------------------------------------------------------------------------
  describe('focus preservation across media.detected re-renders', () => {
    it('keeps keyboard focus on the same item quality select after a media update', () => {
      const controller = new PopupController();
      const api = internals(controller);
      api.state = popupState({ items: [mediaItem({ id: 'item-a' })] });
      api.renderMediaList();

      const select = page.mediaList.querySelector('select.select-apple')!;
      expect(select).not.toBeNull();
      select.focus();
      expect(page.doc.activeElement).toBe(select);

      // Simulate a live port message: another stream is detected.
      api.state = popupState({ items: [mediaItem({ id: 'item-a' }), mediaItem({ id: 'item-b' })] });
      api.renderMediaList();

      expect(page.mediaList.children.length).toBe(2);
      const restored = page.doc.activeElement;
      expect(restored).not.toBe(page.doc.body);
      expect(restored.getAttribute('data-focus-key')).toBe('quality');
      expect(restored.getAttribute('data-focus-item')).toBe('item-a');
    });

    it('skips the DOM rebuild when the incoming state is deep-equal to the rendered state', () => {
      const controller = new PopupController();
      const api = internals(controller);
      const state = popupState({ items: [mediaItem({ id: 'item-a' })] });
      api.state = state;
      api.renderMediaList();

      const firstCard = page.mediaList.children[0]!;
      const select = page.mediaList.querySelector('select.select-apple')!;
      select.focus();

      // Identical snapshot: the DOM node and focus must survive untouched.
      api.state = popupState({ items: [mediaItem({ id: 'item-a' })] });
      api.renderMediaList();

      expect(page.mediaList.children[0]).toBe(firstCard);
      expect(page.doc.activeElement).toBe(select);
    });

    it('never steals focus when the focused control lives outside the rebuilt list', () => {
      const controller = new PopupController();
      const api = internals(controller);
      const viewAll = page.doc.getElementById('dock-view-all')!;
      viewAll.focus();

      api.state = popupState({ items: [mediaItem({ id: 'item-a' })] });
      api.renderMediaList();

      expect(page.doc.activeElement).toBe(viewAll);
    });

    it('restores the scroll offset of the media pane across a rebuild', () => {
      const controller = new PopupController();
      const api = internals(controller);
      api.state = popupState({ items: [mediaItem({ id: 'item-a' })] });
      api.renderMediaList();

      (page.main as unknown as { scrollTop: number }).scrollTop = 140;
      api.state = popupState({ items: [mediaItem({ id: 'item-a' }), mediaItem({ id: 'item-b' })] });
      api.renderMediaList();

      expect((page.main as unknown as { scrollTop: number }).scrollTop).toBe(140);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Onboarding dialog accessibility
  // -------------------------------------------------------------------------
  describe('onboarding dialog focus management and inert background', () => {
    it('moves focus into the dialog, inerts the background, and restores the opener on close', async () => {
      const controller = new PopupController();
      const opener = page.doc.getElementById('btn-open-dashboard')!;
      opener.focus();

      await controller.checkOnboarding();
      expect(page.modal.classList.contains('hidden')).toBe(false);
      expect(page.doc.activeElement).toBe(page.dismissButton);
      expect(page.header.getAttribute('inert')).toBe('');
      expect(page.header.getAttribute('aria-hidden')).toBe('true');
      expect(page.main.getAttribute('inert')).toBe('');
      expect(page.modal.hasAttribute('inert')).toBe(false);

      await controller.dismissOnboarding();
      expect(page.modal.classList.contains('hidden')).toBe(true);
      expect(page.header.hasAttribute('inert')).toBe(false);
      expect(page.doc.activeElement).toBe(opener);
    });

    it('traps Tab inside the dialog and closes on Escape', async () => {
      const controller = new PopupController();
      internals(controller).bindStaticEvents();
      await controller.showOnboarding();
      expect(page.doc.activeElement).toBe(page.dismissButton);

      let prevented = false;
      page.doc.dispatchEvent({
        type: 'keydown',
        key: 'Tab',
        shiftKey: false,
        preventDefault: () => {
          prevented = true;
        },
      });
      expect(prevented).toBe(true);
      expect(page.doc.activeElement).toBe(page.dismissButton);

      page.doc.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault: () => {} });
      await vi.waitFor(() => {
        expect(page.modal.classList.contains('hidden')).toBe(true);
      });
      expect(page.header.hasAttribute('inert')).toBe(false);
    });

    it('declares aria-describedby for the subtitle and keeps the card opaque', () => {
      const html = readSource('../src/popup/index.html');
      expect(html).toMatch(/<div[^>]*id="onboarding-modal"[^>]*aria-describedby="onboarding-subtitle"/);
      expect(html).toContain('id="onboarding-subtitle"');

      const css = readSource('../src/popup/style.css');
      expect(css).toMatch(/\.onboarding-card\s*\{[^}]*background:\s*var\(--bg-surface-elevated\);/);
      expect(css).not.toMatch(/\.onboarding-card\s*\{[^}]*background:\s*var\(--bg-surface\);/);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Dock: two-row layout contract + truthful live/unknown progress
  // -------------------------------------------------------------------------
  describe('tasks dock truthfulness', () => {
    it('shows an indeterminate bar (no aria-valuenow) when any active task is live', () => {
      const controller = new PopupController();
      const api = internals(controller);
      const live = downloadTask({
        id: 'task-live',
        state: 'downloading',
        title: 'Live Campus Broadcast',
        isLive: true,
        liveMode: 'until_stopped',
        progress: {
          bytesDownloaded: 432 * 1024 * 1024,
          totalBytes: 0,
          bytesPerSec: 3 * 1024 * 1024,
          segmentsDone: 5,
          segmentsTotal: 0,
          percent: 0,
          elapsedMs: 60_000,
        },
      });
      const vod = downloadTask({
        id: 'task-vod',
        state: 'downloading',
        title: 'Lecture 3',
        progress: {
          bytesDownloaded: 420,
          totalBytes: 1000,
          bytesPerSec: 1024,
          segmentsDone: 1,
          segmentsTotal: 10,
          percent: 42,
          elapsedMs: 1000,
        },
      });
      api.state = popupState({ tasks: [live, vod] });
      api.renderTasksDock(true);

      expect(page.dock.classList.contains('has-live-action')).toBe(true);
      expect(page.doc.getElementById('dock-task-count')!.textContent).toContain('2 Active Downloads');
      expect(page.doc.getElementById('dock-task-speed')!.textContent).not.toContain('%');
      expect(page.progressTrack.getAttribute('aria-valuenow')).toBeNull();
      expect(page.progressTrack.getAttribute('aria-valuetext')).toContain('MB');
      expect(page.progressTrack.classList.contains('indeterminate')).toBe(true);
      const detail = page.doc.getElementById('dock-task-detail')!;
      expect(detail.classList.contains('hidden')).toBe(false);
      expect(detail.textContent).toContain('Capturing');
      expect(page.dock.title).toContain('Live Campus Broadcast');
    });

    it('keeps determinate VOD progress semantics (aria-valuenow present) and shows rounded percentage with speed', () => {
      const controller = new PopupController();
      const api = internals(controller);
      api.state = popupState({
        tasks: [
          downloadTask({
            id: 'task-vod',
            state: 'downloading',
            title: 'Lecture 3',
            progress: {
              bytesDownloaded: 420,
              totalBytes: 1000,
              bytesPerSec: 1024,
              segmentsDone: 1,
              segmentsTotal: 10,
              percent: 42,
              elapsedMs: 1000,
            },
          }),
        ],
      });
      api.renderTasksDock(true);

      const indicator = page.doc.getElementById('dock-status-indicator')!;
      const speed = page.doc.getElementById('dock-task-speed')!;
      expect(page.dock.classList.contains('has-live-action')).toBe(false);
      expect(indicator.classList.contains('failed')).toBe(false);
      expect(indicator.classList.contains('queued')).toBe(false);
      expect(speed.classList.contains('failed')).toBe(false);
      expect(speed.classList.contains('queued')).toBe(false);
      expect(speed.textContent).toMatch(/^42% • /);
      expect(page.dock.title).toContain('Lecture 3: 42%');
      expect(page.progressTrack.getAttribute('aria-valuenow')).toBe('42');
      expect(page.progressTrack.getAttribute('aria-valuetext')).toBe('42% complete');
      expect(page.progressTrack.classList.contains('indeterminate')).toBe(false);
      expect(page.doc.getElementById('dock-task-detail')!.classList.contains('hidden')).toBe(true);
    });

    it('keeps active indicator state on mixed active + failed downloads and clears stale failure classes', () => {
      const controller = new PopupController();
      const api = internals(controller);
      const failed = downloadTask({
        id: 'task-failed',
        state: 'failed',
        title: 'Broken Stream',
        progress: {
          bytesDownloaded: 370,
          totalBytes: 1000,
          bytesPerSec: 0,
          segmentsDone: 3,
          segmentsTotal: 10,
          percent: 37,
          elapsedMs: 1000,
        },
      });
      api.state = popupState({ tasks: [failed] });
      api.renderTasksDock(true);

      const indicator = page.doc.getElementById('dock-status-indicator')!;
      const speed = page.doc.getElementById('dock-task-speed')!;
      expect(indicator.classList.contains('failed')).toBe(true);
      expect(speed.classList.contains('failed')).toBe(true);

      const active = downloadTask({
        id: 'task-active',
        state: 'downloading',
        title: 'Lecture 4',
        progress: {
          bytesDownloaded: 684,
          totalBytes: 1000,
          bytesPerSec: 2 * 1024 * 1024,
          segmentsDone: 7,
          segmentsTotal: 10,
          percent: 68.4,
          elapsedMs: 1000,
        },
      });
      api.state = popupState({ tasks: [active, failed] });
      api.renderTasksDock(true);

      expect(page.doc.getElementById('dock-task-count')!.textContent).toBe('1 Active Download • 1 Failed');
      expect(indicator.classList.contains('failed')).toBe(false);
      expect(indicator.classList.contains('queued')).toBe(false);
      expect(speed.classList.contains('failed')).toBe(false);
      expect(speed.textContent).toMatch(/^68% • /);
      expect(page.dock.classList.contains('has-live-action')).toBe(false);
    });

    it('classifies live and unknown-total tasks as indeterminate', () => {
      expect(isIndeterminateTask(downloadTask({ id: 't1', state: 'downloading', isLive: true }))).toBe(true);
      expect(
        isIndeterminateTask(
          downloadTask({
            id: 't2',
            state: 'downloading',
            progress: {
              bytesDownloaded: 10,
              bytesPerSec: 1,
              segmentsDone: 1,
              segmentsTotal: 0,
              percent: 0,
              elapsedMs: 1,
            },
          }),
        ),
      ).toBe(true);
      expect(
        isIndeterminateTask(
          downloadTask({
            id: 't3',
            state: 'downloading',
            progress: {
              bytesDownloaded: 10,
              totalBytes: 100,
              bytesPerSec: 1,
              segmentsDone: 1,
              segmentsTotal: 10,
              percent: 10,
              elapsedMs: 1,
            },
          }),
        ),
      ).toBe(false);
    });

    it('uses a compact single-row default dock and reserves two-row height only for .has-live-action', () => {
      const html = readSource('../src/popup/index.html');
      expect(html).toContain('id="dock-task-detail"');
      expect(html).toContain('id="dock-status-indicator"');
      const css = readSource('../src/popup/style.css');
      expect(css).not.toMatch(/\.tasks-summary-dock\s*\{[^}]*min-height:\s*84px;/);
      expect(css).toMatch(/\.tasks-summary-dock\.has-live-action\s*\{[^}]*min-height:\s*84px;/);
      expect(css).toMatch(/\.dock-header\s*\{[^}]*flex-wrap:\s*nowrap;/);
      expect(css).toMatch(/\.tasks-summary-dock\.has-live-action\s+\.dock-header\s*\{[^}]*flex-wrap:\s*wrap;/);
      expect(css).toMatch(/\.dock-title\s*\{[^}]*flex:\s*1 1 auto;/);
      expect(css).toMatch(/\.dock-title\s*\{[^}]*white-space:\s*nowrap;/);
      expect(css).toMatch(/\.dock-title\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
      expect(css).toMatch(/\.tasks-summary-dock\.has-live-action\s+\.dock-title\s*\{[^}]*flex:\s*1 0 100%;/);
      expect(css).toMatch(/\.dock-speed\s*\{[^}]*color:\s*var\(--text-secondary\);/);
      expect(css).toMatch(/\.dock-speed\.failed\s*\{[^}]*color:\s*var\(--status-red\);/);
      expect(css).toMatch(/\.dock-speed\.queued\s*\{[^}]*color:\s*var\(--text-secondary\);/);

      const componentsCss = readSource('../src/styles/components.css');
      expect(componentsCss).toMatch(/\.pulse-indicator\.failed\s*\{[^}]*background:\s*var\(--status-red\);/);
      expect(componentsCss).toMatch(/\.pulse-indicator\.failed\s*\{[^}]*animation:\s*none;/);
      expect(componentsCss).toMatch(/\.pulse-indicator\.queued\s*\{[^}]*background:\s*var\(--status-orange\);/);
      expect(componentsCss).toMatch(/\.pulse-indicator\.queued\s*\{[^}]*animation:\s*none;/);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Coherent backend-error surface + honest host pill
  // -------------------------------------------------------------------------
  describe('coherent fatal error surface', () => {
    it('renders one error surface and hides contradictory zero-count/blank body/Connecting pill', async () => {
      const controller = new PopupController();
      const api = internals(controller);
      vi.spyOn(chrome.runtime, 'sendMessage').mockRejectedValueOnce(new Error('Background unavailable'));

      await api.refreshState();

      expect(page.doc.getElementById('popup-error-banner')!.classList.contains('hidden')).toBe(false);
      expect(page.doc.getElementById('popup-error-text')!.textContent).toContain('Background unavailable');
      expect(page.doc.getElementById('media-section-header')!.classList.contains('hidden')).toBe(true);
      expect(page.mediaList.classList.contains('hidden')).toBe(true);
      expect(page.doc.getElementById('empty-state')!.classList.contains('hidden')).toBe(true);
      const pill = page.doc.getElementById('host-status-pill')!;
      expect(pill.classList.contains('status-disconnected')).toBe(true);
      expect(page.doc.getElementById('host-status-text')!.textContent).toBe('Offline');

      const html = readSource('../src/popup/index.html');
      expect(html).toMatch(/id="popup-error-banner"[^>]*role="alert"/);
      expect(html).toContain('id="btn-popup-retry"');
      expect(html).toContain('id="btn-popup-error-dashboard"');
      expect(html).toContain('error-surface-icon');
    });

    it('recovers to a coherent loaded state after Retry', async () => {
      const controller = new PopupController();
      const api = internals(controller);
      vi.spyOn(chrome.runtime, 'sendMessage').mockRejectedValueOnce(new Error('Background unavailable'));
      await api.refreshState();

      vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({
        ok: true,
        data: popupState({
          native: {
            connected: true,
            version: '1.4.0',
            ffmpeg: '/usr/bin/ffmpeg',
            ffprobe: '/usr/bin/ffprobe',
          },
        }),
      } as never);
      await api.retryLoad();

      expect(page.doc.getElementById('popup-error-banner')!.classList.contains('hidden')).toBe(true);
      expect(page.doc.getElementById('media-section-header')!.classList.contains('hidden')).toBe(false);
      expect(page.mediaList.classList.contains('hidden')).toBe(false);
      const pill = page.doc.getElementById('host-status-pill')!;
      expect(pill.classList.contains('status-connected')).toBe(true);
      expect(page.doc.getElementById('host-status-text')!.textContent).toBe('Connected');
    });
  });

  // -------------------------------------------------------------------------
  // 5. Simplification: single-option controls, no-subtitle, one-item flow
  // -------------------------------------------------------------------------
  describe('popup simplification', () => {
    it('hides a single-choice quality select while keeping it addressable in the DOM', () => {
      const controller = new PopupController();
      const single = internals(controller).createMediaCard(
        mediaItem({ id: 'single-quality', qualities: [{ id: 'q0', label: '720p', height: 720, ref: 'x' }] }),
      );
      const wrapper = single.querySelector('.select-wrapper')!;
      expect(wrapper.classList.contains('hidden')).toBe(true);
      expect(single.querySelector('.media-controls-row')!.classList.contains('hidden')).toBe(true);
      // Compatibility: harness/controller lookups still find the select.
      expect(single.querySelector('select.select-apple')).not.toBeNull();

      const multi = internals(controller).createMediaCard(mediaItem({ id: 'multi-quality' }));
      expect(multi.querySelector('.select-wrapper')!.classList.contains('hidden')).toBe(false);
    });

    it('omits the subtitle select when an item exposes no subtitles', () => {
      const controller = new PopupController();
      const api = internals(controller);
      const without = api.createMediaCard(mediaItem({ id: 'no-subs', subtitles: [] }));
      expect(without.querySelector('select.subtitle-select')).toBeNull();

      const withSubs = api.createMediaCard(
        mediaItem({
          id: 'with-subs',
          subtitles: [{ id: 'en', label: 'English', language: 'en', url: 'https://example.com/en.vtt', format: 'vtt' }],
        }),
      );
      expect(withSubs.querySelector('select.subtitle-select')).not.toBeNull();
    });

    it('hides per-card selection controls for a single detected item and restores them for many', () => {
      const controller = new PopupController();
      const api = internals(controller);
      api.state = popupState({ items: [mediaItem({ id: 'only-one' })], native: { connected: true } });
      api.renderMediaList();

      expect(page.mediaList.querySelectorAll('.media-select-checkbox').length).toBe(0);
      expect(page.doc.getElementById('select-all-container')!.classList.contains('hidden')).toBe(true);
      expect(page.doc.getElementById('btn-download-all')!.classList.contains('hidden')).toBe(true);

      api.state = popupState({
        items: [mediaItem({ id: 'one' }), mediaItem({ id: 'two' })],
        native: { connected: true },
      });
      api.renderMediaList();

      expect(page.mediaList.querySelectorAll('.media-select-checkbox').length).toBe(2);
      expect(page.doc.getElementById('select-all-container')!.classList.contains('hidden')).toBe(false);
      expect(page.doc.getElementById('btn-download-all')!.classList.contains('hidden')).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 6. Accessible names, segmented selection state, reduced motion
  // -------------------------------------------------------------------------
  describe('accessible names and motion preferences', () => {
    it('gives repeated per-card actions contextual accessible names', () => {
      const controller = new PopupController();
      const api = internals(controller);
      const item = mediaItem({ id: 'named', title: 'Systems Design Lecture' });
      const card = api.createMediaCard(item);
      expect(card.querySelector('button.btn-primary')!.getAttribute('aria-label')).toBe(
        'Download: Systems Design Lecture',
      );

      const liveCard = api.createMediaCard(mediaItem({ id: 'live-named', title: 'Launch Live', isLive: true }));
      expect(liveCard.querySelector('button.btn-primary')!.getAttribute('aria-label')).toBe(
        'Record live stream: Launch Live',
      );

      const html = readSource('../src/popup/index.html');
      expect(html).toContain('aria-label="Rescan current page"');
      expect(html).toContain('aria-label="Open Download Dashboard"');
    });

    it('exposes segmented capture/layout controls as radio groups with aria-checked state', () => {
      const controller = new PopupController();
      const api = internals(controller);
      const card = api.createMediaCard(mediaItem({ id: 'segmented', title: 'Segmented Live', isLive: true }));

      const group = card.querySelector('.live-mode-control')!;
      expect(group.getAttribute('role')).toBe('radiogroup');
      const dvr = group.querySelectorAll('.segment-btn').find((button) => button.getAttribute('data-mode') === 'dvr')!;
      const duration = group
        .querySelectorAll('.segment-btn')
        .find((button) => button.getAttribute('data-mode') === 'duration')!;
      expect(dvr.getAttribute('role')).toBe('radio');
      expect(dvr.getAttribute('aria-checked')).toBe('true');
      expect(duration.getAttribute('aria-checked')).toBe('false');

      duration.click();
      expect(duration.getAttribute('aria-checked')).toBe('true');
      expect(dvr.getAttribute('aria-checked')).toBe('false');
    });

    it('disables pulse/live/indeterminate animations under prefers-reduced-motion', () => {
      const popupCss = readSource('../src/popup/style.css');
      const componentsCss = readSource('../src/styles/components.css');
      expect(popupCss).toMatch(
        /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.live-dot\s*\{[^}]*animation:\s*none;/,
      );
      expect(componentsCss).toMatch(
        /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.pulse-indicator\s*\{[^}]*animation:\s*none;/,
      );
      expect(componentsCss).toMatch(
        /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.progress-track\.indeterminate \.progress-fill\s*\{[^}]*animation:\s*none;/,
      );
    });
  });

  // -------------------------------------------------------------------------
  // 7. Poster thumbnail URL gate (security defense-in-depth)
  // -------------------------------------------------------------------------
  describe('poster thumbnail URL gate', () => {
    const context = {
      pageUrl: 'https://example.com/watch',
      mediaUrl: 'https://example.com/media/master.m3u8',
    };

    it('accepts https posters only on the item page/media host and http only on http pages', () => {
      expect(sanitizePosterUrl('https://example.com/poster.jpg', context)).toBe('https://example.com/poster.jpg');
      expect(
        sanitizePosterUrl('https://cdn.example.com/poster.jpg', {
          pageUrl: 'https://example.com/watch',
          mediaUrl: 'https://cdn.example.com/media.m3u8',
        }),
      ).toBe('https://cdn.example.com/poster.jpg');
      expect(sanitizePosterUrl('  https://example.com/poster.jpg  ', context)).toBe('https://example.com/poster.jpg');
      // Plain http is rejected on an https page...
      expect(sanitizePosterUrl('http://example.com/poster.jpg', context)).toBeNull();
      // ...and allowed when the page itself is plain http.
      expect(
        sanitizePosterUrl('http://example.com/poster.jpg', {
          pageUrl: 'http://example.com/watch',
          mediaUrl: 'http://example.com/media.m3u8',
        }),
      ).toBe('http://example.com/poster.jpg');

      expect(sanitizePosterUrl('data:image/svg+xml,<svg/>', context)).toBeNull();
      expect(sanitizePosterUrl('javascript:alert(1)', context)).toBeNull();
      expect(sanitizePosterUrl('file:///etc/passwd', context)).toBeNull();
      expect(sanitizePosterUrl('blob:https://example.com/uuid', context)).toBeNull();
      expect(sanitizePosterUrl('not a url', context)).toBeNull();
      expect(sanitizePosterUrl('//cdn.example.com/poster.jpg', context)).toBeNull();
      expect(sanitizePosterUrl('', context)).toBeNull();
      expect(sanitizePosterUrl(undefined, context)).toBeNull();
      expect(sanitizePosterUrl(42, context)).toBeNull();
      // No trusted page/media context means no host can be verified.
      expect(sanitizePosterUrl('https://example.com/poster.jpg')).toBeNull();
    });

    it('rejects cross-origin, private, loopback, link-local and credential-bearing posters', () => {
      const hostile = [
        'https://tracker.example/x.png',
        'https://192.168.1.5/x.png',
        'https://10.0.0.8/x.png',
        'https://172.16.4.4/x.png',
        'https://127.0.0.1/x.png',
        'https://0.0.0.0/x.png',
        'https://169.254.1.1/x.png',
        'https://localhost/x.png',
        'https://app.localhost/x.png',
        'https://[::1]/x.png',
        'https://[fe80::1]/x.png',
        'https://[fd00::1]/x.png',
        'https://user:pass@example.com/x.png',
      ];
      for (const thumbnail of hostile) {
        expect(sanitizePosterUrl(thumbnail, context), thumbnail).toBeNull();
      }
      // Even a same-host private address is refused.
      expect(
        sanitizePosterUrl('https://192.168.1.5/x.png', {
          pageUrl: 'https://192.168.1.5/watch',
          mediaUrl: 'https://192.168.1.5/media.m3u8',
        }),
      ).toBeNull();
    });

    it('renders a same-host https thumbnail with privacy/lazy/decode attributes and SVG fallback on error', () => {
      const controller = new PopupController();
      const card = internals(controller).createMediaCard(
        mediaItem({ id: 'poster-ok', thumbnail: 'https://example.com/poster.jpg' }),
      );
      const img = card.querySelector('.media-thumbnail');
      expect(img).not.toBeNull();
      expect(img!.src).toBe('https://example.com/poster.jpg');
      expect(img!.referrerPolicy).toBe('no-referrer');
      expect(img!.loading).toBe('lazy');
      expect(img!.decoding).toBe('async');
      expect(img!.alt).toContain('Thumbnail for');
      expect(card.querySelector('.media-thumbnail-fallback')).toBeNull();

      img!.onerror?.();
      expect(card.querySelector('.media-thumbnail-fallback')).not.toBeNull();
      expect(card.querySelector('.media-thumbnail')).toBeNull();
    });

    it('never assigns img.src for hostile data:/file:/cross-origin/private posters', () => {
      const controller = new PopupController();
      const api = internals(controller);
      const rejected = [
        'data:image/svg+xml;charset=utf-8,<svg/>',
        'javascript:alert(1)',
        'file:///tmp/poster.jpg',
        'not-a-url',
        'https://tracker.example/x.png',
        'https://127.0.0.1/x.png',
        'https://localhost/x.png',
        'https://192.168.0.10/x.png',
        'https://user:pass@example.com/x.png',
        'http://example.com/plain-http.jpg',
      ];
      for (let index = 0; index < rejected.length; index += 1) {
        const thumbnail = rejected[index]!;
        const card = api.createMediaCard(mediaItem({ id: `bad-poster-${index}`, thumbnail }));
        expect(card.querySelector('.media-thumbnail'), thumbnail).toBeNull();
        expect(card.querySelector('.media-thumbnail-fallback'), thumbnail).not.toBeNull();
      }
    });
  });

  // -------------------------------------------------------------------------
  // 8. WCAG 2.1 AA contrast tokens (computed, not eyeballed)
  // -------------------------------------------------------------------------
  describe('WCAG contrast token fixes', () => {
    it('primary button hover keeps >=4.5:1 white text in both themes', () => {
      const tokens = readSource('../src/styles/tokens.css');
      const [light, dark] = tokenPair(tokens, 'accent-hover');
      expect(light.toLowerCase()).toBe('#005bb5');
      expect(dark.toLowerCase()).toBe('#005bb5');
      expect(contrastRatio('#ffffff', light)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio('#ffffff', dark)).toBeGreaterThanOrEqual(4.5);
    });

    it('danger button hover keeps >=4.5:1 white text in both themes', () => {
      const tokens = readSource('../src/styles/tokens.css');
      const components = readSource('../src/styles/components.css');
      const [light, dark] = tokenPair(tokens, 'danger-hover-bg');
      expect(light.toLowerCase()).toBe('#991b1b');
      expect(dark.toLowerCase()).toBe('#b91c1c');
      expect(contrastRatio('#ffffff', light)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio('#ffffff', dark)).toBeGreaterThanOrEqual(4.5);
      expect(components).toMatch(/\.btn-danger:hover\s*\{[^}]*background:\s*var\(--danger-hover-bg\);/);
      expect(components).not.toMatch(/\.btn-danger:hover\s*\{[^}]*background:\s*var\(--status-red\);/);
    });

    it('placeholder text reaches >=4.5:1 on the input fill in both themes', () => {
      const tokens = readSource('../src/styles/tokens.css');
      const [light, dark] = tokenPair(tokens, 'text-placeholder');
      expect(light.toLowerCase()).toBe('#5f5f63');
      expect(contrastRatio(light, '#f2f2f7')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(dark, '#1c1c1e')).toBeGreaterThanOrEqual(4.5);

      const components = readSource('../src/styles/components.css');
      const glass = readSource('../src/styles/glass.css');
      expect(components).toMatch(/::placeholder\s*\{[^}]*color:\s*var\(--text-placeholder\);/);
      expect(glass).toMatch(/\.glass-input::placeholder\s*\{[^}]*color:\s*var\(--text-placeholder\);/);
    });

    it('form-control boundaries reach >=3:1 against the adjacent card surface', () => {
      const tokens = readSource('../src/styles/tokens.css');
      const match =
        /--border-control:\s*light-dark\(rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\),\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)\);/.exec(
          tokens,
        );
      expect(match).not.toBeNull();
      const lightBorder = composite(
        parseInt(match![1]!, 10),
        parseInt(match![2]!, 10),
        parseInt(match![3]!, 10),
        parseFloat(match![4]!),
        '#f2f2f7',
      );
      const darkBorder = composite(
        parseInt(match![5]!, 10),
        parseInt(match![6]!, 10),
        parseInt(match![7]!, 10),
        parseFloat(match![8]!),
        '#1c1c1e',
      );
      expect(contrastRatio(lightBorder, '#fefefe')).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(darkBorder, '#232325')).toBeGreaterThanOrEqual(3);

      const components = readSource('../src/styles/components.css');
      const popupCss = readSource('../src/popup/style.css');
      expect(components).toMatch(/\.select-apple\s*\{[^}]*border:\s*1px solid var\(--border-control\);/);
      expect(components).toMatch(/\.btn-secondary\s*\{[^}]*border:\s*1px solid var\(--border-control\);/);
      expect(popupCss).toMatch(/\.subtitle-select\s*\{[^}]*border:\s*1px solid var\(--border-control\);/);
    });

    it('onboarding card is opaque so subtitle/feature copy clears 4.5:1', () => {
      const tokens = readSource('../src/styles/tokens.css');
      const [lightSecondary, darkSecondary] = tokenPair(tokens, 'text-secondary');
      expect(contrastRatio(lightSecondary, '#ffffff')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(darkSecondary, '#2c2c2e')).toBeGreaterThanOrEqual(4.5);
      const popupCss = readSource('../src/popup/style.css');
      expect(popupCss).toMatch(/\.onboarding-card\s*\{[^}]*background:\s*var\(--bg-surface-elevated\);/);
    });
  });
});
