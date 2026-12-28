import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeStatus, Settings } from '@viddock/shared';
import { DEFAULT_SETTINGS } from '@viddock/shared';
import { SettingsController, parseBoundedNumber } from '../src/settings/index.ts';
import { THEME_STORAGE_KEY, applyColorSchemeMeta, initColorTheme } from '../src/ui/theme.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface MockElement {
  id?: string;
  tagName: string;
  className: string;
  textContent: string;
  value: string;
  checked: boolean;
  disabled: boolean;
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
  removeAttribute: (name: string) => void;
  hasAttribute: (name: string) => boolean;
  addEventListener: (event: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (event: { type: string }) => void;
}

function createMockElement(id = '', tagName = 'div'): MockElement {
  let classes = new Set<string>();
  const attributes = new Map<string, string>();
  const listeners = new Map<string, ((e?: unknown) => void)[]>();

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
    value: '',
    checked: false,
    disabled: false,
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
    removeAttribute: (name: string) => {
      attributes.delete(name);
    },
    hasAttribute: (name: string) => attributes.has(name),
    addEventListener: (event: string, fn: (e?: unknown) => void) => {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    dispatchEvent: (event: { type: string }) => {
      const list = listeners.get(event.type) || [];
      for (const fn of list) fn(event);
    },
  };

  return el;
}

describe('Settings Controller & Diagnostics Tests', () => {
  const elements = new Map<string, MockElement>();
  let mockClipboardText = '';

  beforeEach(() => {
    elements.clear();
    mockClipboardText = '';

    const ids = [
      'companion-badge',
      'companion-status-text',
      'companion-test-error',
      'companion-test-error-text',
      'settings-loading',
      'settings-error-banner',
      'settings-error-text',
      'settings-save-toast',
      'settings-save-error',
      'settings-save-error-text',
      'btn-settings-retry',
      'diag-host-version',
      'diag-output-dir',
      'diag-ffmpeg',
      'diag-ffprobe',
      'companion-help-box',
      'companion-platform-text',
      'ffmpeg-warning-banner',
      'diag-extension-id',
      'companion-help-ext-id',
      'companion-install-cmd',
      'btn-copy-extension-id',
      'btn-open-dashboard',
      'pref-quality',
      'pref-container',
      'pref-concurrency',
      'concurrency-val',
      'pref-max-simultaneous',
      'error-pref-max-simultaneous',
      'pref-max-retries',
      'error-pref-max-retries',
      'pref-tolerance',
      'error-pref-tolerance',
      'pref-min-direct-bytes',
      'error-pref-min-direct-bytes',
      'pref-subtitle-mode',
      'pref-output-dir',
      'pref-direct-chrome',
      'pref-notifications',
      'filename-template-input',
      'btn-test-companion',
      'template-preview-text',
      'diag-cache-size',
      'btn-clear-cache',
    ];

    for (const id of ids) {
      const el = createMockElement(id);
      if (
        id === 'settings-error-banner' ||
        id === 'settings-save-toast' ||
        id === 'settings-save-error' ||
        id === 'companion-test-error'
      ) {
        el.classList.add('hidden');
      }
      elements.set(id, el);
    }

    const mockDocument = {
      getElementById: (id: string) => elements.get(id) || null,
      querySelectorAll: (sel: string) => {
        if (sel.includes('segment-btn')) return [];
        if (sel.includes('token-chip')) return [];
        return [];
      },
      querySelector: () => null,
      addEventListener: () => {},
    };

    (globalThis as unknown as { document: unknown }).document = mockDocument;
    try {
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          clipboard: {
            writeText: vi.fn(async (text: string) => {
              mockClipboardText = text;
            }),
          },
        },
        configurable: true,
        writable: true,
      });
    } catch {
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        value: {
          writeText: vi.fn(async (text: string) => {
            mockClipboardText = text;
          }),
        },
        configurable: true,
        writable: true,
      });
    }

    setupChromeMock();
    (chrome.runtime as unknown as { id: string }).id = 'abcdefghijklmnopabcdefghijklmnop';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders FFmpeg missing warning badge and banner when host is connected without FFmpeg', () => {
    const controller = new SettingsController();
    const statusWithoutFfmpeg: NativeStatus = {
      connected: true,
      version: '1.0.0',
      platform: 'darwin',
      defaultOutputDir: '/Users/test/Downloads',
      ffmpeg: undefined,
      ffprobe: undefined,
    };

    controller.renderNativeStatus(statusWithoutFfmpeg);

    const badge = elements.get('companion-badge')!;
    const statusText = elements.get('companion-status-text')!;
    const ffmpegWarning = elements.get('ffmpeg-warning-banner')!;
    const ffmpegDiag = elements.get('diag-ffmpeg')!;
    const ffprobeDiag = elements.get('diag-ffprobe')!;

    expect(badge.classList.contains('status-warning')).toBe(true);
    expect(statusText.textContent).toBe('FFmpeg Missing - Remuxing Disabled');
    expect(ffmpegWarning.classList.contains('hidden')).toBe(false);
    expect(ffmpegDiag.textContent).toBe('Not found');
    expect(ffprobeDiag.textContent).toBe('Not found');
  });

  it('renders Connected badge and hides warning banner when FFmpeg and ffprobe are present', () => {
    const controller = new SettingsController();
    const statusWithFfmpeg: NativeStatus = {
      connected: true,
      version: '1.0.0',
      platform: 'darwin',
      defaultOutputDir: '/Users/test/Downloads',
      ffmpeg: '/opt/homebrew/bin/ffmpeg (version 8.1)',
      ffprobe: '/opt/homebrew/bin/ffprobe (version 8.1)',
    };

    controller.renderNativeStatus(statusWithFfmpeg);

    const badge = elements.get('companion-badge')!;
    const statusText = elements.get('companion-status-text')!;
    const ffmpegWarning = elements.get('ffmpeg-warning-banner')!;

    expect(badge.classList.contains('status-connected')).toBe(true);
    expect(statusText.textContent).toBe('Connected');
    expect(ffmpegWarning.classList.contains('hidden')).toBe(true);
  });

  it('populates Extension ID in diagnostics and provides 1-click clipboard copy', async () => {
    const controller = new SettingsController();
    controller.renderExtensionId();

    const idEl = elements.get('diag-extension-id')!;
    const helpIdEl = elements.get('companion-help-ext-id')!;
    const cmdEl = elements.get('companion-install-cmd')!;
    const copyBtn = elements.get('btn-copy-extension-id')!;

    expect(idEl.textContent).toBe('abcdefghijklmnopabcdefghijklmnop');
    expect(helpIdEl.textContent).toBe('abcdefghijklmnopabcdefghijklmnop');
    expect(cmdEl.textContent).toBe('./scripts/install-macos.sh abcdefghijklmnopabcdefghijklmnop');

    // Simulate clicking Copy ID button
    copyBtn.dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 10));

    expect(mockClipboardText).toBe('abcdefghijklmnopabcdefghijklmnop');
    expect(copyBtn.textContent).toBe('Copied!');
  });

  it('verifies apps/extension/src/settings/index.html contains zero hardcoded developer paths and includes required elements', () => {
    const htmlPath = path.resolve(__dirname, '../src/settings/index.html');
    const htmlContent = fs.readFileSync(htmlPath, 'utf8');

    // TASK-P0-03 check: Zero occurrences of developer path
    expect(htmlContent).not.toContain('/Users/jake');
    expect(htmlContent).not.toContain('Users/jake/Desktop');

    // TASK-P0-01 check: Extension ID elements
    expect(htmlContent).toContain('diag-extension-id');
    expect(htmlContent).toContain('btn-copy-extension-id');

    // TASK-P0-04 check: Warning banner
    expect(htmlContent).toContain('ffmpeg-warning-banner');

    // TASK-P2-02 check: Cache elements
    expect(htmlContent).toContain('diag-cache-size');
    expect(htmlContent).toContain('btn-clear-cache');
  });

  it('exposes and persists every supported download setting in the settings page', () => {
    const htmlPath = path.resolve(__dirname, '../src/settings/index.html');
    const htmlContent = fs.readFileSync(htmlPath, 'utf8');

    const requiredIds = [
      'pref-quality',
      'pref-container',
      'filename-template-input',
      'pref-max-simultaneous',
      'pref-concurrency',
      'pref-max-retries',
      'pref-notifications',
      'theme-segmented',
      'pref-subtitle-mode',
      'pref-output-dir',
      'pref-direct-chrome',
      'pref-min-direct-bytes',
      'mediasite-layout-segmented',
      'pref-tolerance',
    ];
    for (const id of requiredIds) {
      expect(htmlContent).toContain(`id="${id}"`);
    }

    // Inline validation is announced through a live region per numeric field.
    expect(htmlContent).toContain('id="error-pref-max-simultaneous"');
    expect(htmlContent).toContain('id="error-pref-max-retries"');
    expect(htmlContent).toContain('id="error-pref-tolerance"');
    expect(htmlContent).toContain('id="error-pref-min-direct-bytes"');
    expect(htmlContent).toMatch(/id="error-pref-max-simultaneous"[^>]*aria-live="polite"/);
  });

  it('parses bounded numeric settings and rejects out-of-range values', () => {
    expect(parseBoundedNumber('3', 1, 10, true)).toBe(3);
    expect(parseBoundedNumber(' 1 ', 1, 10, true)).toBe(1);
    expect(parseBoundedNumber('10', 1, 10, true)).toBe(10);
    expect(parseBoundedNumber('0', 1, 10, true)).toBeNull();
    expect(parseBoundedNumber('11', 1, 10, true)).toBeNull();
    expect(parseBoundedNumber('2.5', 1, 10, true)).toBeNull();
    expect(parseBoundedNumber('2.5', 0, 10, false)).toBe(2.5);
    expect(parseBoundedNumber('', 0, 10, false)).toBeNull();
    expect(parseBoundedNumber('nope', 0, 10, false)).toBeNull();
  });

  it('populates every expanded setting control from the persisted settings snapshot', () => {
    const controller = new SettingsController();
    (controller as unknown as { settings: typeof DEFAULT_SETTINGS }).settings = {
      ...DEFAULT_SETTINGS,
      preferredQuality: 1080,
      container: 'mkv',
      maxSimultaneous: 7,
      segmentConcurrency: 9,
      maxRetries: 11,
      notifications: false,
      theme: 'dark',
      subtitleMode: 'embed',
      outputDir: '/Users/alex/Videos',
      directViaChrome: false,
      minDirectBytes: 1048576,
      dualStreamLayout: 'pip',
      segmentToleranceRate: 0.05,
    };
    (controller as unknown as { populateForm: () => void })['populateForm']();

    expect(elements.get('pref-quality')!.value).toBe('1080');
    expect(elements.get('pref-container')!.value).toBe('mkv');
    expect(elements.get('pref-max-simultaneous')!.value).toBe('7');
    expect(elements.get('pref-concurrency')!.value).toBe('9');
    expect(elements.get('pref-max-retries')!.value).toBe('11');
    expect(elements.get('pref-notifications')!.checked).toBe(false);
    expect(elements.get('pref-subtitle-mode')!.value).toBe('embed');
    expect(elements.get('pref-output-dir')!.value).toBe('/Users/alex/Videos');
    expect(elements.get('pref-direct-chrome')!.checked).toBe(false);
    expect(elements.get('pref-min-direct-bytes')!.value).toBe('1024');
    expect(elements.get('pref-tolerance')!.value).toBe('5');
  });

  it('shows an accessible inline error and skips persistence for invalid numeric input', () => {
    const controller = new SettingsController();
    (controller as unknown as { bindEvents: () => void })['bindEvents']();

    const input = elements.get('pref-max-simultaneous')!;
    const error = elements.get('error-pref-max-simultaneous')!;
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage');

    input.value = '0';
    input.dispatchEvent({ type: 'change' });

    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(error.textContent).toContain('between 1 and 10');
    expect(sendSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'setSettings', settings: { maxSimultaneous: 0 } }),
    );

    input.value = '5';
    input.dispatchEvent({ type: 'change' });

    expect(input.hasAttribute('aria-invalid')).toBe(false);
    expect(error.textContent).toBe('');
    expect(sendSpy).toHaveBeenCalledWith({
      type: 'setSettings',
      settings: { maxSimultaneous: 5 },
    });
  });

  it('reverts the control and shows an accessible error when setSettings returns ok:false', async () => {
    const controller = new SettingsController();
    (controller as unknown as { settings: Settings }).settings = {
      ...DEFAULT_SETTINGS,
      notifications: true,
    };
    (controller as unknown as { persistedSettings: Settings }).persistedSettings = {
      ...DEFAULT_SETTINGS,
      notifications: true,
    };

    const checkbox = elements.get('pref-notifications')!;
    checkbox.checked = false;
    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({
      ok: false,
      error: 'Storage quota exceeded',
    } as never);

    await (controller as unknown as { savePartialSettings: (partial: Partial<Settings>) => Promise<void> })[
      'savePartialSettings'
    ]({ notifications: false });

    expect(checkbox.checked).toBe(true);
    expect(elements.get('settings-save-error')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('settings-save-error-text')!.textContent).toContain('Storage quota exceeded');
    expect(elements.get('settings-save-toast')!.classList.contains('hidden')).toBe(true);
  });

  it('reverts the control and shows an accessible error when setSettings throws', async () => {
    const controller = new SettingsController();
    (controller as unknown as { settings: Settings }).settings = {
      ...DEFAULT_SETTINGS,
      maxRetries: 5,
    };
    (controller as unknown as { persistedSettings: Settings }).persistedSettings = {
      ...DEFAULT_SETTINGS,
      maxRetries: 5,
    };

    const input = elements.get('pref-max-retries')!;
    input.value = '9';
    vi.spyOn(chrome.runtime, 'sendMessage').mockRejectedValueOnce(new Error('Background unavailable'));

    await (controller as unknown as { savePartialSettings: (partial: Partial<Settings>) => Promise<void> })[
      'savePartialSettings'
    ]({ maxRetries: 9 });

    expect(input.value).toBe('5');
    expect(elements.get('settings-save-error')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('settings-save-error-text')!.textContent).toContain('Background unavailable');
  });

  it('shows Saved and clears a previous save error after a successful write', async () => {
    const controller = new SettingsController();
    (controller as unknown as { settings: Settings }).settings = {
      ...DEFAULT_SETTINGS,
      notifications: true,
    };
    (controller as unknown as { persistedSettings: Settings }).persistedSettings = {
      ...DEFAULT_SETTINGS,
      notifications: true,
    };

    const errorBanner = elements.get('settings-save-error')!;
    errorBanner.classList.remove('hidden');
    const toast = elements.get('settings-save-toast')!;
    toast.classList.add('hidden');

    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({
      ok: true,
      data: { ...DEFAULT_SETTINGS, notifications: false },
    } as never);

    await (controller as unknown as { savePartialSettings: (partial: Partial<Settings>) => Promise<void> })[
      'savePartialSettings'
    ]({ notifications: false });

    expect(errorBanner.classList.contains('hidden')).toBe(true);
    expect(toast.classList.contains('hidden')).toBe(false);
    expect(elements.get('pref-notifications')!.checked).toBe(false);
  });

  it('displays formatted temporary cache size when companion is connected', async () => {
    const controller = new SettingsController();
    controller.renderNativeStatus({
      connected: true,
      version: '1.0.0',
      ffmpeg: '/opt/homebrew/bin/ffmpeg',
      ffprobe: '/opt/homebrew/bin/ffprobe',
    });

    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({
      ok: true,
      data: { bytes: 52428800 }, // 50 MB
    });

    await controller.loadCacheInfo();

    const cacheEl = elements.get('diag-cache-size')!;
    const clearBtn = elements.get('btn-clear-cache')!;

    expect(cacheEl.textContent).toBe('50.0 MB');
    expect(clearBtn.disabled).toBe(false);
  });

  it('Clear Cache button sends cacheClear message, shows feedback, and refreshes metrics', async () => {
    const controller = new SettingsController();
    (controller as unknown as { bindEvents: () => void }).bindEvents();

    controller.renderNativeStatus({
      connected: true,
      version: '1.0.0',
      ffmpeg: '/opt/homebrew/bin/ffmpeg',
      ffprobe: '/opt/homebrew/bin/ffprobe',
    });

    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (msg: unknown) => {
      const type = (msg as { type?: string }).type;
      if (type === 'cacheClear') {
        return { ok: true, data: { removed: 3, freedBytes: 10485760 } };
      }
      if (type === 'cacheInfo') {
        return { ok: true, data: { bytes: 0 } };
      }
      return { ok: true };
    });

    const clearBtn = elements.get('btn-clear-cache')!;
    clearBtn.dispatchEvent({ type: 'click' });
    await Promise.resolve();
    await Promise.resolve();

    expect(sendSpy).toHaveBeenCalledWith({ type: 'cacheClear' });
    expect(clearBtn.textContent).toBe('Cleared!');

    const cacheEl = elements.get('diag-cache-size')!;
    expect(cacheEl.textContent).toBe('0 B');
  });

  it('disables Clear Cache button and displays placeholder when host is disconnected', () => {
    const controller = new SettingsController();
    controller.renderNativeStatus({
      connected: false,
      error: 'Host disconnected',
    });

    const cacheEl = elements.get('diag-cache-size')!;
    const clearBtn = elements.get('btn-clear-cache')!;

    expect(cacheEl.textContent).toBe('--');
    expect(clearBtn.disabled).toBe(true);
  });

  it('uses the selected preferredQuality in the filename preview', () => {
    const controller = new SettingsController();
    (controller as unknown as { settings: typeof DEFAULT_SETTINGS }).settings = {
      ...DEFAULT_SETTINGS,
      preferredQuality: 720,
      container: 'mp4',
    };
    (controller as unknown as { updateTemplatePreview: (template: string) => void })['updateTemplatePreview'](
      '{title} - {quality}',
    );

    expect(elements.get('template-preview-text')!.textContent).toBe('CS101 Lecture 03 - 720p.mp4');

    (controller as unknown as { settings: typeof DEFAULT_SETTINGS }).settings = {
      ...DEFAULT_SETTINGS,
      preferredQuality: 'best',
      container: 'auto',
    };
    (controller as unknown as { updateTemplatePreview: (template: string) => void })['updateTemplatePreview'](
      '{title} - {quality}',
    );

    expect(elements.get('template-preview-text')!.textContent).toBe('CS101 Lecture 03 - 1080p.mp4');
  });

  it('shows an accessible error banner when nativeStatus fails and clears it on retry', async () => {
    const controller = new SettingsController();
    const errorBanner = elements.get('settings-error-banner')!;
    const errorText = elements.get('settings-error-text')!;
    const loading = elements.get('settings-loading')!;
    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (msg: unknown) => {
      const type = (msg as { type?: string }).type;
      if (type === 'nativeStatus') throw new Error('Companion IPC unavailable');
      if (type === 'getSettings') return { ok: true, data: { ...DEFAULT_SETTINGS } };
      if (type === 'cacheInfo') return { ok: true, data: { bytes: 0 } };
      return { ok: true };
    });

    await controller.init();

    expect(loading.classList.contains('hidden')).toBe(true);
    expect(errorBanner.classList.contains('hidden')).toBe(false);
    expect(errorText.textContent).toContain('Companion IPC unavailable');

    sendSpy.mockImplementation(async (msg: unknown) => {
      const type = (msg as { type?: string }).type;
      if (type === 'nativeStatus') return { ok: true, data: { connected: true, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' } };
      if (type === 'getSettings') return { ok: true, data: { ...DEFAULT_SETTINGS } };
      if (type === 'cacheInfo') return { ok: true, data: { bytes: 0 } };
      return { ok: true };
    });
    elements.get('btn-settings-retry')!.dispatchEvent({ type: 'click' });
    await vi.waitFor(() => {
      expect(errorBanner.classList.contains('hidden')).toBe(true);
    });
  });

  it('shows a visible accessible error when Test Connection fails', async () => {
    const controller = new SettingsController();
    (controller as unknown as { bindEvents: () => void }).bindEvents();
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string }).type === 'diagnostics') {
        throw new Error('Companion unreachable');
      }
      return { ok: true };
    });

    elements.get('btn-test-companion')!.dispatchEvent({ type: 'click' });

    await vi.waitFor(() => {
      const banner = elements.get('companion-test-error')!;
      expect(banner.classList.contains('hidden')).toBe(false);
      expect(elements.get('companion-test-error-text')!.textContent).toContain('Companion unreachable');
      expect(elements.get('btn-test-companion')!.textContent).toBe('Test Connection');
    });
  });

  it('does not show a pointer cursor on the non-interactive companion badge', () => {
    const cssPath = path.resolve(__dirname, '../src/settings/style.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    expect(css).toMatch(/#companion-badge\s*\{[^}]*cursor:\s*default;/);
  });

  it('disables hover lift and visual hover changes on static settings-section glass cards', () => {
    const cssPath = path.resolve(__dirname, '../src/settings/style.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    const match = css.match(/\.settings-section\.glass-card:hover\s*\{([^}]*)\}/);
    expect(match).not.toBeNull();
    const block = match![1];
    expect(block).toMatch(/transform:\s*none;/);
    expect(block).toMatch(/box-shadow:\s*none;/);
    expect(block).toMatch(/background:\s*var\(--bg-glass-card\);/);
    expect(block).toMatch(/border-color:\s*var\(--border-subtle\);/);
  });

  it('live-syncs meta[name="color-scheme"] across storage events and cleared storage', () => {
    const meta = { content: 'light dark' };
    const storageListeners: ((e: StorageEvent) => void)[] = [];
    const store = new Map<string, string>([[THEME_STORAGE_KEY, 'dark']]);

    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;

    (globalThis as Record<string, unknown>).document = {
      querySelector: (selector: string) => (selector === 'meta[name="color-scheme"]' ? meta : null),
    };
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    };
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, fn: (e: StorageEvent) => void) => {
        if (type === 'storage') storageListeners.push(fn);
      },
      removeEventListener: (type: string, fn: (e: StorageEvent) => void) => {
        if (type !== 'storage') return;
        const idx = storageListeners.indexOf(fn);
        if (idx >= 0) storageListeners.splice(idx, 1);
      },
    };

    const onThemeChange = vi.fn();
    let cleanup = () => {};
    try {
      cleanup = initColorTheme(onThemeChange);
      expect(meta.content).toBe('dark');
      expect(storageListeners).toHaveLength(1);

      const dispatchStorage = (key: string | null, newValue: string | null) => {
        for (const listener of [...storageListeners]) {
          listener({ key, newValue } as StorageEvent);
        }
      };

      dispatchStorage(THEME_STORAGE_KEY, 'light');
      expect(meta.content).toBe('light');
      expect(onThemeChange).toHaveBeenLastCalledWith('light');

      dispatchStorage(THEME_STORAGE_KEY, 'dark');
      expect(meta.content).toBe('dark');
      expect(onThemeChange).toHaveBeenLastCalledWith('dark');

      dispatchStorage(THEME_STORAGE_KEY, 'system');
      expect(meta.content).toBe('light dark');
      expect(onThemeChange).toHaveBeenLastCalledWith('system');

      dispatchStorage(THEME_STORAGE_KEY, 'dark');
      expect(meta.content).toBe('dark');

      // Clearing localStorage dispatches a StorageEvent with key === null.
      dispatchStorage(null, null);
      expect(meta.content).toBe('light dark');
      expect(onThemeChange).toHaveBeenLastCalledWith('system');

      // Unrelated keys must be ignored.
      const callsBefore = onThemeChange.mock.calls.length;
      dispatchStorage('unrelated_key', 'dark');
      expect(meta.content).toBe('light dark');
      expect(onThemeChange).toHaveBeenCalledTimes(callsBefore);

      // Unknown values normalize to system ('light dark').
      expect(applyColorSchemeMeta('unexpected')).toBe('system');
      expect(meta.content).toBe('light dark');

      cleanup();
      expect(storageListeners).toHaveLength(0);
    } finally {
      cleanup();
      (globalThis as Record<string, unknown>).document = prevDoc;
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
    }
  });

  it('does not throw when localStorage access fails during initColorTheme', () => {
    const meta = { content: 'dark' };
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;

    (globalThis as Record<string, unknown>).document = {
      querySelector: (selector: string) => (selector === 'meta[name="color-scheme"]' ? meta : null),
    };
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
    };
    (globalThis as Record<string, unknown>).window = undefined;

    try {
      expect(() => initColorTheme()).not.toThrow();
      expect(meta.content).toBe('light dark');
    } finally {
      (globalThis as Record<string, unknown>).document = prevDoc;
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
    }
  });
});
