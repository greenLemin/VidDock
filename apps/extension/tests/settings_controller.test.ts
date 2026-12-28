import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeStatus, Settings } from '@viddock/shared';
import { DEFAULT_SETTINGS } from '@viddock/shared';
import { SettingsController, countModifiedAdvancedSettings, parseBoundedNumber } from '../src/settings/index.ts';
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
      'error-pref-concurrency',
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
      'advanced-modified-badge',
      'btn-reset-defaults',
      'reset-confirm-group',
      'btn-confirm-reset',
      'btn-cancel-reset',
    ];

    for (const id of ids) {
      const el = createMockElement(id);
      if (
        id === 'settings-error-banner' ||
        id === 'settings-save-toast' ||
        id === 'settings-save-error' ||
        id === 'companion-test-error' ||
        id === 'advanced-modified-badge' ||
        id === 'reset-confirm-group'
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

  it('places everyday download controls before a collapsed Advanced & Stream Tuning disclosure with accurate copy', () => {
    const htmlPath = path.resolve(__dirname, '../src/settings/index.html');
    const html = fs.readFileSync(htmlPath, 'utf8');

    const detailsStart = html.indexOf('<details id="advanced-tuning-details"');
    const detailsEnd = html.indexOf('</details>', detailsStart);
    expect(detailsStart).toBeGreaterThan(-1);
    expect(detailsEnd).toBeGreaterThan(detailsStart);

    // Disclosure starts collapsed (no `open` attribute on the opening tag)
    const openingTag = html.slice(detailsStart, html.indexOf('>', detailsStart) + 1);
    expect(openingTag).not.toMatch(/\bopen\b/);

    // Everyday controls appear before the advanced disclosure
    for (const id of [
      'pref-quality',
      'pref-container',
      'pref-output-dir',
      'pref-subtitle-mode',
      'pref-direct-chrome',
      'pref-notifications',
    ]) {
      const pos = html.indexOf(`id="${id}"`);
      expect(pos).toBeGreaterThan(-1);
      expect(pos).toBeLessThan(detailsStart);
    }

    // All 5 tuning and detection controls live inside the advanced disclosure
    const detailsHtml = html.slice(detailsStart, detailsEnd);
    for (const id of [
      'pref-concurrency',
      'pref-max-simultaneous',
      'pref-max-retries',
      'pref-tolerance',
      'pref-min-direct-bytes',
    ]) {
      expect(detailsHtml).toContain(`id="${id}"`);
    }

    // Segment Tolerance copy accurately describes HTTP 404 skip tolerance
    expect(detailsHtml).toMatch(/missing \(HTTP 404\) media segments/i);
    expect(html.toLowerCase()).not.toContain('duration mismatch');

    // Filename Template Builder copy accurately covers both companion and Chrome direct downloads
    expect(html).toMatch(/both companion downloads.*direct MP4\/WebM downloads handled by\s+Chrome/i);
    expect(html.toLowerCase()).not.toContain('keep their original filename');
  });

  it('counts modified advanced settings and updates the summary badge on load and save', async () => {
    expect(countModifiedAdvancedSettings({ ...DEFAULT_SETTINGS })).toBe(0);
    expect(
      countModifiedAdvancedSettings({
        ...DEFAULT_SETTINGS,
        segmentConcurrency: 10,
        maxRetries: 8,
        segmentToleranceRate: 0.05,
        minDirectBytes: 512 * 1024,
      }),
    ).toBe(4);

    const controller = new SettingsController();
    (controller as unknown as { settings: Settings }).settings = { ...DEFAULT_SETTINGS };
    (controller as unknown as { persistedSettings: Settings }).persistedSettings = { ...DEFAULT_SETTINGS };
    (controller as unknown as { populateForm: () => void }).populateForm();

    const badge = elements.get('advanced-modified-badge')!;
    expect(badge.classList.contains('hidden')).toBe(true);
    expect(badge.getAttribute('data-count')).toBe('0');

    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({
      ok: true,
      data: { ...DEFAULT_SETTINGS, maxSimultaneous: 6 },
    } as never);

    await (controller as unknown as { savePartialSettings: (p: Partial<Settings>) => Promise<void> })[
      'savePartialSettings'
    ]({ maxSimultaneous: 6 });

    expect(badge.classList.contains('hidden')).toBe(false);
    expect(badge.getAttribute('data-count')).toBe('1');
    expect(badge.textContent).toBe('1 modified');
  });

  it('asks for inline confirmation and restores DEFAULT_SETTINGS on confirm reset', async () => {
    const controller = new SettingsController();
    const modified: Settings = {
      ...DEFAULT_SETTINGS,
      preferredQuality: 720,
      container: 'mkv',
      outputDir: '/tmp/custom',
      subtitleMode: 'embed',
      directViaChrome: false,
      notifications: false,
      filenameTemplate: '{title} - {quality}',
      segmentConcurrency: 12,
      maxSimultaneous: 8,
      maxRetries: 10,
      segmentToleranceRate: 0.08,
      minDirectBytes: 1024 * 1024,
    };
    (controller as unknown as { settings: Settings }).settings = { ...modified };
    (controller as unknown as { persistedSettings: Settings }).persistedSettings = { ...modified };
    (controller as unknown as { bindEvents: () => void }).bindEvents();
    (controller as unknown as { populateForm: () => void }).populateForm();

    // Seed a field validation error to verify reset clears it
    const maxSimInput = elements.get('pref-max-simultaneous')!;
    maxSimInput.setAttribute('aria-invalid', 'true');
    elements.get('error-pref-max-simultaneous')!.textContent = 'Max simultaneous downloads must be a whole number.';

    const badge = elements.get('advanced-modified-badge')!;
    expect(badge.getAttribute('data-count')).toBe('5');
    expect(badge.classList.contains('hidden')).toBe(false);

    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({
      ok: true,
      data: { ...DEFAULT_SETTINGS },
    } as never);

    const resetBtn = elements.get('btn-reset-defaults')!;
    const confirmGroup = elements.get('reset-confirm-group')!;
    const confirmBtn = elements.get('btn-confirm-reset')!;
    const cancelBtn = elements.get('btn-cancel-reset')!;

    // Opening and cancelling should not send setSettings
    resetBtn.dispatchEvent({ type: 'click' });
    expect(resetBtn.classList.contains('hidden')).toBe(true);
    expect(confirmGroup.classList.contains('hidden')).toBe(false);

    cancelBtn.dispatchEvent({ type: 'click' });
    expect(resetBtn.classList.contains('hidden')).toBe(false);
    expect(confirmGroup.classList.contains('hidden')).toBe(true);
    expect(sendSpy).not.toHaveBeenCalled();

    // Opening and confirming restores DEFAULT_SETTINGS
    resetBtn.dispatchEvent({ type: 'click' });
    confirmBtn.dispatchEvent({ type: 'click' });

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith({
        type: 'setSettings',
        settings: { ...DEFAULT_SETTINGS },
      });
    });

    expect(elements.get('pref-quality')!.value).toBe(String(DEFAULT_SETTINGS.preferredQuality));
    expect(elements.get('pref-container')!.value).toBe(DEFAULT_SETTINGS.container);
    expect(elements.get('pref-output-dir')!.value).toBe(DEFAULT_SETTINGS.outputDir);
    expect(elements.get('pref-subtitle-mode')!.value).toBe(DEFAULT_SETTINGS.subtitleMode);
    expect(elements.get('pref-direct-chrome')!.checked).toBe(DEFAULT_SETTINGS.directViaChrome);
    expect(elements.get('pref-notifications')!.checked).toBe(DEFAULT_SETTINGS.notifications);
    expect(elements.get('pref-concurrency')!.value).toBe(String(DEFAULT_SETTINGS.segmentConcurrency));
    expect(elements.get('pref-max-simultaneous')!.value).toBe(String(DEFAULT_SETTINGS.maxSimultaneous));
    expect(elements.get('pref-max-retries')!.value).toBe(String(DEFAULT_SETTINGS.maxRetries));
    expect(elements.get('pref-tolerance')!.value).toBe('2');
    expect(elements.get('pref-min-direct-bytes')!.value).toBe('256');
    expect(elements.get('filename-template-input')!.value).toBe(DEFAULT_SETTINGS.filenameTemplate);
    expect(elements.get('template-preview-text')!.textContent).toBe('CS101 Lecture 03.mp4');

    expect(maxSimInput.hasAttribute('aria-invalid')).toBe(false);
    expect(elements.get('error-pref-max-simultaneous')!.textContent).toBe('');
    expect(badge.getAttribute('data-count')).toBe('0');
    expect(badge.classList.contains('hidden')).toBe(true);
    expect(elements.get('settings-save-toast')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('settings-save-error')!.classList.contains('hidden')).toBe(true);
    expect(confirmGroup.classList.contains('hidden')).toBe(true);
    expect(resetBtn.classList.contains('hidden')).toBe(false);
  });

  it('reverts to persistedSettings and shows settings-save-error when reset fails', async () => {
    const controller = new SettingsController();
    const persisted: Settings = {
      ...DEFAULT_SETTINGS,
      preferredQuality: 1080,
      maxSimultaneous: 7,
      maxRetries: 12,
    };
    (controller as unknown as { settings: Settings }).settings = { ...persisted };
    (controller as unknown as { persistedSettings: Settings }).persistedSettings = { ...persisted };
    (controller as unknown as { bindEvents: () => void }).bindEvents();
    (controller as unknown as { populateForm: () => void }).populateForm();

    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({
      ok: false,
      error: 'Storage write rejected',
    } as never);

    elements.get('btn-reset-defaults')!.dispatchEvent({ type: 'click' });
    elements.get('btn-confirm-reset')!.dispatchEvent({ type: 'click' });

    await vi.waitFor(() => {
      expect(elements.get('settings-save-error')!.classList.contains('hidden')).toBe(false);
    });

    expect(elements.get('settings-save-error-text')!.textContent).toContain('Storage write rejected');
    expect(elements.get('pref-quality')!.value).toBe('1080');
    expect(elements.get('pref-max-simultaneous')!.value).toBe('7');
    expect(elements.get('pref-max-retries')!.value).toBe('12');
    expect(elements.get('advanced-modified-badge')!.getAttribute('data-count')).toBe('2');
    expect(elements.get('advanced-modified-badge')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('reset-confirm-group')!.classList.contains('hidden')).toBe(true);
    expect(elements.get('btn-reset-defaults')!.classList.contains('hidden')).toBe(false);
  });
});
