import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem, PopupState } from '@viddock/shared';
import { PopupController, sanitizePreviewUrl, validatePreviewUrl } from '../src/popup/index.ts';
import type { HlsPreviewHandle, HlsPreviewOptions } from '../src/popup/hls_preview.ts';
import { setupChromeMock } from './mocks/chrome.ts';

// ---------------------------------------------------------------------------
// Minimal deterministic DOM mock with focus, video lifecycle, and events.
// ---------------------------------------------------------------------------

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
  src = '';
  srcObject: unknown = null;
  alt = '';
  controls = false;
  muted = false;
  defaultMuted = false;
  playsInline = false;
  preload = '';
  error: { code: number } | null = null;
  paused = true;
  pauseCalls = 0;
  loadCalls = 0;
  playCalls = 0;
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

  get classList() {
    return {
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
  }

  get innerHTML(): string {
    return '';
  }

  set innerHTML(value: string) {
    if (value === '') {
      for (const child of this.children) {
        child.parentElement = null;
      }
      this.children.length = 0;
    }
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
    if (name === 'src') {
      this.src = '';
    }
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

  removeChild(child: MockElement): MockElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  remove(): void {
    if (this.doc.activeElement === this) {
      this.doc.activeElement = this.doc.body;
    }
    this.detach();
  }

  detach(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  focus(): void {
    this.doc.activeElement = this;
  }

  click(): void {
    this.dispatchEvent({ type: 'click' });
  }

  pause(): void {
    this.paused = true;
    this.pauseCalls += 1;
  }

  load(): void {
    this.loadCalls += 1;
  }

  play(): Promise<void> {
    this.paused = false;
    this.playCalls += 1;
    return Promise.resolve();
  }

  addEventListener(event: string, listener: (payload: unknown) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  dispatchEvent(event: { type: string; preventDefault?: () => void; [key: string]: unknown }): void {
    const list = this.listeners.get(event.type) ?? [];
    for (const listener of [...list]) listener(event);
  }

  matches(selector: string): boolean {
    if (selector === '*') return true;
    if (selector.includes(':not(')) {
      const m = /^(.*?):not\((.*?)\)$/.exec(selector);
      if (m) {
        const base = m[1]?.trim();
        const notSel = m[2]?.trim();
        if (base && !this.matches(base)) return false;
        if (notSel && this.matches(notSel)) return false;
        return true;
      }
    }
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('[')) {
      const m = /^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(selector);
      if (!m) return false;
      const val = this.getAttribute(m[1]!);
      if (m[2] !== undefined) return val === m[2];
      return val !== null;
    }
    if (selector.startsWith('.')) {
      const parts = selector.slice(1).split('.');
      return parts.every((cls) => this.classes.has(cls));
    }
    if (selector.includes('.')) {
      const [tag, ...classes] = selector.split('.');
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
      return classes.every((cls) => this.classes.has(cls));
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MockDocument {
  body: MockElement;
  activeElement: MockElement | null;
  private elements = new Map<string, MockElement>();
  private listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor() {
    this.body = new MockElement(this, 'body', 'body');
    this.activeElement = this.body;

    const ids = [
      'popup-root',
      'host-status-pill',
      'host-status-text',
      'host-status-live',
      'ffmpeg-warning-banner',
      'link-setup-ffmpeg',
      'popup-loading',
      'popup-reconnect-status',
      'popup-error-banner',
      'popup-error-text',
      'btn-popup-retry',
      'btn-popup-error-dashboard',
      'media-section-header',
      'media-count',
      'select-all-container',
      'chk-select-all',
      'btn-download-all',
      'btn-refresh-media',
      'media-list',
      'empty-state',
      'btn-empty-rescan',
      'tasks-summary-dock',
      'dock-task-count',
      'dock-task-detail',
      'dock-task-speed',
      'dock-progress-fill',
      'dock-view-all',
      'onboarding-modal',
      'btn-onboarding-dismiss',
    ];
    for (const id of ids) {
      const el = new MockElement(this, id);
      if (
        id === 'onboarding-modal' ||
        id === 'empty-state' ||
        id === 'ffmpeg-warning-banner' ||
        id === 'popup-error-banner' ||
        id === 'popup-reconnect-status' ||
        id === 'tasks-summary-dock' ||
        id === 'btn-download-all' ||
        id === 'select-all-container'
      ) {
        el.classList.add('hidden');
      }
      this.elements.set(id, el);
    }
  }

  getElementById(id: string): MockElement | null {
    return this.elements.get(id) ?? null;
  }

  createElement(tag: string): MockElement {
    return new MockElement(this, '', tag);
  }

  querySelector(selector: string): MockElement | null {
    for (const el of this.elements.values()) {
      if (el.matches(selector)) return el;
      const found = el.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    for (const el of this.elements.values()) {
      if (el.matches(selector)) out.push(el);
      out.push(...el.querySelectorAll(selector));
    }
    return out;
  }

  addEventListener(event: string, listener: (payload: unknown) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  dispatchEvent(event: { type: string; key?: string; preventDefault?: () => void }): void {
    const list = this.listeners.get(event.type) ?? [];
    for (const listener of [...list]) listener(event);
  }
}

function makeItem(overrides: Partial<MediaItem>): MediaItem {
  return {
    id: 'item-1',
    tabId: 101,
    kind: 'direct',
    url: 'https://cdn.example.com/video.mp4',
    title: 'Sample Video',
    pageUrl: 'https://example.com/watch',
    qualities: [{ id: 'q720', label: '720p', height: 720, ref: 'https://cdn.example.com/video-720.mp4' }],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now(),
    ...overrides,
  };
}

function makeState(items: MediaItem[]): PopupState {
  return {
    tabId: 101,
    tabTitle: 'Example Page',
    tabUrl: 'https://example.com/watch',
    scanning: false,
    items,
    tasks: [],
    native: {
      connected: true,
      version: '1.1.0',
      ffmpeg: '/usr/bin/ffmpeg',
      ffprobe: '/usr/bin/ffprobe',
      platform: 'linux',
      defaultOutputDir: '/tmp',
    },
    settings: {
      preferredQuality: 'best',
      container: 'auto',
      filenameTemplate: '{title}',
      maxSimultaneous: 3,
      segmentConcurrency: 6,
      maxRetries: 5,
      retryBaseMs: 1000,
      notifications: true,
      theme: 'system',
      subtitleMode: 'separate',
      outputDir: '',
      directViaChrome: true,
      minDirectBytes: 262144,
      dualStreamLayout: 'side-by-side',
      segmentToleranceRate: 0.02,
    },
  };
}

describe('sanitizePreviewUrl & validatePreviewUrl', () => {
  it('allows public HTTPS URLs including cross-origin CDNs', () => {
    expect(
      sanitizePreviewUrl('https://cdn.example.net/stream/master.m3u8', { pageUrl: 'https://site.edu/watch' }),
    ).toBe('https://cdn.example.net/stream/master.m3u8');
  });

  it('allows plain HTTP URLs only when the page itself is plain HTTP', () => {
    expect(sanitizePreviewUrl('http://media.example.org/clip.mp4', { pageUrl: 'http://example.org/page' })).toBe(
      'http://media.example.org/clip.mp4',
    );
    const downgraded = validatePreviewUrl('http://media.example.org/clip.mp4', {
      pageUrl: 'https://example.org/page',
    });
    expect(downgraded.ok).toBe(false);
    if (!downgraded.ok) expect(downgraded.code).toBe('http-downgrade');

    // Missing pageUrl fails closed for HTTP
    expect(sanitizePreviewUrl('http://media.example.org/clip.mp4')).toBeNull();
  });

  it('blocks private, loopback, link-local, CGNAT, and localhost hosts', () => {
    const blockedHosts = [
      'https://localhost/video.mp4',
      'https://sub.localhost/video.mp4',
      'https://127.0.0.1/video.mp4',
      'https://10.0.0.5/video.mp4',
      'https://172.16.0.2/video.mp4',
      'https://192.168.1.10/video.mp4',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1/stream.m3u8',
      'https://[::1]/video.mp4',
      'https://[fe80::1]/video.mp4',
      'https://[fc00::1]/video.mp4',
      'https://[::ffff:127.0.0.1]/video.mp4',
    ];
    for (const url of blockedHosts) {
      const res = validatePreviewUrl(url, { pageUrl: 'https://example.com' });
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
      if (!res.ok) expect(res.code).toBe('private-host');
    }
  });

  it('blocks embedded credentials and non-HTTP(S) schemes', () => {
    const cred = validatePreviewUrl('https://alice:secret@cdn.example.com/v.mp4', {
      pageUrl: 'https://example.com',
    });
    expect(cred.ok).toBe(false);
    if (!cred.ok) expect(cred.code).toBe('credentials');

    for (const bad of [
      'javascript:alert(1)',
      'data:video/mp4;base64,AAAA',
      'blob:https://example.com/1',
      'file:///etc/passwd',
    ]) {
      const res = validatePreviewUrl(bad, { pageUrl: 'https://example.com' });
      expect(res.ok, `Expected ${bad} to be blocked`).toBe(false);
      if (!res.ok) expect(res.code).toBe('scheme');
    }
  });
});

describe('PopupController Inline Muted Preview Drawer', () => {
  let doc: MockDocument;
  let origDocument: unknown;
  let origWindow: unknown;
  let controllers: PopupController[];

  beforeEach(() => {
    doc = new MockDocument();
    origDocument = (globalThis as Record<string, unknown>).document;
    origWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: vi.fn(),
    };
    controllers = [];
  });

  afterEach(() => {
    for (const c of controllers) c.dispose();
    (globalThis as Record<string, unknown>).document = origDocument;
    (globalThis as Record<string, unknown>).window = origWindow;
    vi.restoreAllMocks();
  });

  async function initPopup(
    items: MediaItem[],
    hlsLoader?: () => Promise<(opts: HlsPreviewOptions) => HlsPreviewHandle>,
  ): Promise<PopupController> {
    setupChromeMock();
    await chrome.storage.local.set({ hasSeenOnboarding: true });
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (msg: { type?: string }) => {
      if (msg?.type === 'getState') {
        return { ok: true, data: makeState(items) };
      }
      return { ok: true };
    }) as unknown as typeof chrome.runtime.sendMessage);

    const controller = new PopupController({ hlsLoader });
    controllers.push(controller);
    await controller.init();
    return controller;
  }

  it('issues zero media element creation or HLS loader calls on popup open', async () => {
    const hlsLoader = vi.fn();
    await initPopup(
      [
        makeItem({ id: 'direct-1', kind: 'direct', url: 'https://cdn.example.com/a.mp4' }),
        makeItem({ id: 'hls-1', kind: 'hls', url: 'https://cdn.example.com/master.m3u8' }),
      ],
      hlsLoader,
    );

    const mediaList = doc.getElementById('media-list')!;
    expect(mediaList.querySelectorAll('video')).toHaveLength(0);
    expect(mediaList.querySelectorAll('.preview-drawer')).toHaveLength(0);
    expect(hlsLoader).not.toHaveBeenCalled();
  });

  it('omits Preview button when item has unsupportedReason or no video/audio stream', async () => {
    await initPopup([
      makeItem({ id: 'drm-1', unsupportedReason: 'DRM-protected stream' }),
      makeItem({ id: 'empty-1', hasVideo: false, hasAudio: false }),
      makeItem({ id: 'ok-1', hasVideo: true, hasAudio: false }),
    ]);

    const mediaList = doc.getElementById('media-list')!;
    const cards = mediaList.querySelectorAll('.media-card');
    expect(cards).toHaveLength(3);
    expect(cards[0]!.querySelector('.btn-preview')).toBeNull();
    expect(cards[1]!.querySelector('.btn-preview')).toBeNull();
    expect(cards[2]!.querySelector('.btn-preview')).not.toBeNull();
  });

  it('expands a muted direct MP4 preview with native controls and cleans up on toggle close', async () => {
    const hlsLoader = vi.fn();
    await initPopup(
      [
        makeItem({
          id: 'mp4-1',
          kind: 'direct',
          url: 'https://cdn.example.com/fallback.mp4',
          qualities: [{ id: 'q720', label: '720p', height: 720, ref: 'https://cdn.example.com/clip-720.mp4' }],
        }),
      ],
      hlsLoader,
    );

    const card = doc.getElementById('media-list')!.querySelector('.media-card')!;
    const previewBtn = card.querySelector('.btn-preview')!;
    expect(previewBtn.getAttribute('aria-expanded')).toBe('false');
    expect(previewBtn.getAttribute('data-focus-key')).toBe('preview');
    expect(previewBtn.getAttribute('data-focus-item')).toBe('mp4-1');

    previewBtn.click();

    const drawer = card.querySelector('.preview-drawer');
    expect(drawer).not.toBeNull();
    expect(previewBtn.getAttribute('aria-expanded')).toBe('true');
    expect(hlsLoader).not.toHaveBeenCalled();

    const video = drawer!.querySelector('video')!;
    expect(video).not.toBeNull();
    expect(video.muted).toBe(true);
    expect(video.defaultMuted).toBe(true);
    expect(video.controls).toBe(true);
    expect(video.playsInline).toBe(true);
    expect(video.src).toBe('https://cdn.example.com/clip-720.mp4');
    expect(video.playCalls).toBe(1);

    // Toggle close
    previewBtn.click();
    expect(card.querySelector('.preview-drawer')).toBeNull();
    expect(previewBtn.getAttribute('aria-expanded')).toBe('false');
    expect(video.pauseCalls).toBe(1);
    expect(video.src).toBe('');
    expect(video.loadCalls).toBeGreaterThanOrEqual(2);
  });

  it('loads the bundled HLS player on demand and stops the first card when opening a second card', async () => {
    const destroyA = vi.fn();
    const startHls = vi.fn((opts: HlsPreviewOptions): HlsPreviewHandle => {
      opts.onReady?.();
      return { destroy: destroyA };
    });
    const hlsLoader = vi.fn(async () => startHls);

    await initPopup(
      [
        makeItem({
          id: 'hls-1',
          kind: 'hls',
          url: 'https://cdn.example.com/stream-a/master.m3u8',
          title: 'HLS Clip A',
        }),
        makeItem({
          id: 'mp4-2',
          kind: 'direct',
          url: 'https://cdn.example.com/clip-b.mp4',
          qualities: [{ id: 'q1', label: '720p', ref: 'https://cdn.example.com/clip-b.mp4' }],
          title: 'Direct Clip B',
        }),
      ],
      hlsLoader,
    );

    const cards = doc.getElementById('media-list')!.querySelectorAll('.media-card');
    const btnA = cards[0]!.querySelector('.btn-preview')!;
    const btnB = cards[1]!.querySelector('.btn-preview')!;

    // Open HLS card A
    btnA.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(hlsLoader).toHaveBeenCalledTimes(1);
    expect(startHls).toHaveBeenCalledTimes(1);
    expect(startHls.mock.calls[0]![0].url).toBe('https://cdn.example.com/stream-a/master.m3u8');
    expect(cards[0]!.querySelector('.preview-drawer')).not.toBeNull();

    // Open Direct card B -> must stop & clean up card A first
    btnB.click();

    expect(destroyA).toHaveBeenCalledTimes(1);
    expect(cards[0]!.querySelector('.preview-drawer')).toBeNull();
    expect(btnA.getAttribute('aria-expanded')).toBe('false');
    expect(cards[1]!.querySelector('.preview-drawer')).not.toBeNull();
    expect(btnB.getAttribute('aria-expanded')).toBe('true');
  });

  it('closes the active drawer on Escape and restores focus to the card Preview button', async () => {
    await initPopup([makeItem({ id: 'mp4-esc', kind: 'direct', url: 'https://cdn.example.com/esc.mp4' })]);

    const card = doc.getElementById('media-list')!.querySelector('.media-card')!;
    const previewBtn = card.querySelector('.btn-preview')!;
    previewBtn.click();

    const video = card.querySelector('video')!;
    const closeBtn = card.querySelector('.preview-close-btn')!;
    closeBtn.focus();
    expect(doc.activeElement).toBe(closeBtn);

    const preventDefault = vi.fn();
    doc.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(card.querySelector('.preview-drawer')).toBeNull();
    expect(video.pauseCalls).toBe(1);
    expect(video.src).toBe('');
    expect(doc.activeElement).toBe(previewBtn);
  });

  it('supports switching between multiple feeds on a Mediasite presentation card', async () => {
    const destroyCalls: string[] = [];
    const startedUrls: string[] = [];
    const hlsLoader = vi.fn(async () => (opts: HlsPreviewOptions): HlsPreviewHandle => {
      startedUrls.push(opts.url);
      opts.onReady?.();
      return {
        destroy: () => {
          destroyCalls.push(opts.url);
        },
      };
    });

    await initPopup(
      [
        makeItem({
          id: 'ms-cam',
          source: 'mediasite',
          groupId: 'lecture-42',
          trackLabel: 'Presenter Camera',
          kind: 'hls',
          url: 'https://mediasite.example.edu/lecture42/camera.m3u8',
          title: 'BIO101 Lecture - Primary video',
          pageUrl: 'https://mediasite.example.edu/play/42',
        }),
        makeItem({
          id: 'ms-slides',
          source: 'mediasite',
          groupId: 'lecture-42',
          trackLabel: 'Slides',
          kind: 'hls',
          url: 'https://mediasite.example.edu/lecture42/slides.m3u8',
          title: 'BIO101 Lecture - Slides',
          pageUrl: 'https://mediasite.example.edu/play/42',
        }),
      ],
      hlsLoader,
    );

    const card = doc.getElementById('media-list')!.querySelector('.mediasite-card')!;
    const previewBtn = card.querySelector('.btn-preview')!;
    previewBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(startedUrls).toEqual(['https://mediasite.example.edu/lecture42/camera.m3u8']);

    const feedBtns = card.querySelectorAll('.preview-feed-btn');
    expect(feedBtns).toHaveLength(2);
    expect(feedBtns[0]!.textContent).toBe('Presenter Camera');
    expect(feedBtns[1]!.textContent).toBe('Slides');

    // Switch to Slides feed
    feedBtns[1]!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(destroyCalls).toEqual(['https://mediasite.example.edu/lecture42/camera.m3u8']);
    expect(startedUrls).toEqual([
      'https://mediasite.example.edu/lecture42/camera.m3u8',
      'https://mediasite.example.edu/lecture42/slides.m3u8',
    ]);
    expect(feedBtns[1]!.getAttribute('aria-selected')).toBe('true');
  });

  it('shows safe fallback messages for DASH, blocked private/credentialed/downgraded URLs, and playback errors', async () => {
    const hlsLoader = vi.fn();
    await initPopup(
      [
        makeItem({
          id: 'dash-1',
          kind: 'dash',
          url: 'https://cdn.example.com/manifest.mpd',
          qualities: [{ id: 'q1', label: '1080p', ref: 'rep1' }],
        }),
        makeItem({
          id: 'private-1',
          kind: 'direct',
          url: 'https://127.0.0.1/secret.mp4',
          qualities: [{ id: 'q1', label: 'Default', ref: 'https://127.0.0.1/secret.mp4' }],
        }),
        makeItem({
          id: 'cred-1',
          kind: 'direct',
          url: 'https://user:pass@cdn.example.com/v.mp4',
          qualities: [{ id: 'q1', label: 'Default', ref: 'https://user:pass@cdn.example.com/v.mp4' }],
        }),
        makeItem({
          id: 'downgrade-1',
          kind: 'direct',
          url: 'http://cdn.example.com/v.mp4',
          pageUrl: 'https://example.com/watch',
          qualities: [{ id: 'q1', label: 'Default', ref: 'http://cdn.example.com/v.mp4' }],
        }),
        makeItem({
          id: 'cors-1',
          kind: 'direct',
          url: 'https://cors-blocked.example.com/v.mp4',
          qualities: [{ id: 'q1', label: 'Default', ref: 'https://cors-blocked.example.com/v.mp4' }],
        }),
      ],
      hlsLoader,
    );

    const cards = doc.getElementById('media-list')!.querySelectorAll('.media-card');

    // 1. DASH fallback
    cards[0]!.querySelector('.btn-preview')!.click();
    expect(cards[0]!.querySelector('video')).toBeNull();
    expect(cards[0]!.querySelector('.preview-fallback')!.textContent).toMatch(/DASH/i);
    expect(cards[0]!.querySelector('button.btn-primary')!.disabled).toBe(false);

    // 2. Private/loopback blocked
    cards[1]!.querySelector('.btn-preview')!.click();
    expect(cards[1]!.querySelector('video')).toBeNull();
    expect(cards[1]!.querySelector('.preview-fallback')!.textContent).toMatch(/private|local/i);

    // 3. Embedded credentials blocked
    cards[2]!.querySelector('.btn-preview')!.click();
    expect(cards[2]!.querySelector('video')).toBeNull();
    expect(cards[2]!.querySelector('.preview-fallback')!.textContent).toMatch(/credentials/i);

    // 4. HTTP downgrade blocked
    cards[3]!.querySelector('.btn-preview')!.click();
    expect(cards[3]!.querySelector('video')).toBeNull();
    expect(cards[3]!.querySelector('.preview-fallback')!.textContent).toMatch(/HTTP/i);

    // 5. CORS / direct media error triggers inline fallback
    cards[4]!.querySelector('.btn-preview')!.click();
    const video = cards[4]!.querySelector('video')!;
    video.error = { code: 4 };
    video.dispatchEvent({ type: 'error' });
    expect(cards[4]!.querySelector('video')).toBeNull();
    expect(cards[4]!.querySelector('.preview-fallback')!.textContent).toMatch(/cross-origin|format/i);

    expect(hlsLoader).not.toHaveBeenCalled();
  });

  it('cleans up active HLS and video playback when PopupController.dispose() runs on unload', async () => {
    const destroy = vi.fn();
    const controller = await initPopup(
      [makeItem({ id: 'hls-unload', kind: 'hls', url: 'https://cdn.example.com/live.m3u8' })],
      async () => () => ({ destroy }),
    );

    const card = doc.getElementById('media-list')!.querySelector('.media-card')!;
    card.querySelector('.btn-preview')!.click();
    await Promise.resolve();
    await Promise.resolve();

    const video = card.querySelector('video')!;
    controller.dispose();

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(video.pauseCalls).toBe(1);
    expect(video.src).toBe('');
    expect(card.querySelector('.preview-drawer')).toBeNull();
  });
});
