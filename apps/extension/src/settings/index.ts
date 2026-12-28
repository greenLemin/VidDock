import type { BgResponse, DualStreamLayout, NativeStatus, Settings } from '@viddock/shared';
import { DEFAULT_SETTINGS, applyFilenameTemplate, formatBytes } from '@viddock/shared';

/** Parse a numeric form value, returning null when it is outside the allowed range. */
export function parseBoundedNumber(raw: string, min: number, max: number, integer = false): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return null;
  if (integer && !Number.isInteger(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

export type CompanionPlatform = 'windows' | 'macos' | 'linux' | 'unknown';

/** Normalise the native host's `platform` field (darwin/win32/linux/...). */
export function normalizeHostPlatform(platform?: string): CompanionPlatform {
  const value = (platform || '').toLowerCase();
  if (!value) return 'unknown';
  if (value.includes('darwin') || value.includes('mac')) return 'macos';
  if (value.includes('win')) return 'windows';
  if (value.includes('linux')) return 'linux';
  return 'unknown';
}

/**
 * Platform-appropriate companion installer command. Windows registers the host
 * through scripts/install-host.mjs (README §3); macOS/Linux use the shell
 * installer. Unknown defaults to the documented macOS/Linux command.
 */
export function companionInstallCommand(platform: CompanionPlatform, extensionId: string): string {
  const id = extensionId || '<YOUR_EXTENSION_ID>';
  if (platform === 'windows') return `node scripts/install-host.mjs --extension-id ${id}`;
  return `./scripts/install-macos.sh ${id}`;
}

export interface MediaToolsInstallGuide {
  command: string;
  description: string;
}

/** Platform-appropriate FFmpeg & ffprobe installation command and hint. */
export function ffmpegInstallCommand(platform: CompanionPlatform): MediaToolsInstallGuide {
  switch (platform) {
    case 'macos':
      return {
        command: 'brew install ffmpeg',
        description: 'Install FFmpeg (includes ffprobe) on macOS using Homebrew, then click Test Connection.',
      };
    case 'windows':
      return {
        command: 'winget install Gyan.FFmpeg',
        description: 'Install FFmpeg (includes ffprobe) on Windows using WinGet, then click Test Connection.',
      };
    case 'linux':
      return {
        command: 'sudo apt install ffmpeg',
        description:
          'Install FFmpeg (includes ffprobe) on Linux using your package manager (e.g. apt, dnf, or pacman), then click Test Connection.',
      };
    default:
      return {
        command: 'brew install ffmpeg',
        description:
          'Install FFmpeg (includes ffprobe) using your platform package manager, then click Test Connection.',
      };
  }
}

export function companionPlatformLabel(platform: CompanionPlatform): string {
  switch (platform) {
    case 'windows':
      return 'Windows';
    case 'macos':
      return 'macOS';
    case 'linux':
      return 'Linux';
    default:
      return 'Unknown platform';
  }
}

/** Best-effort platform detection when the host has not reported a platform yet. */
export function detectClientPlatform(): CompanionPlatform {
  if (typeof navigator === 'undefined') return 'unknown';
  const probe =
    `${navigator.userAgent || ''} ${(navigator as unknown as { platform?: string }).platform || ''}`.toLowerCase();
  if (probe.includes('win')) return 'windows';
  if (probe.includes('mac')) return 'macos';
  if (probe.includes('linux') || probe.includes('x11')) return 'linux';
  return 'unknown';
}

interface NumericSettingOptions {
  min: number;
  max: number;
  integer?: boolean;
  label: string;
  apply: (value: number) => void;
}

function describeUiError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'The background service did not respond.';
}

function initColorTheme(): void {
  try {
    const saved = localStorage.getItem('viddock_theme');
    const meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
    if (meta && (saved === 'light' || saved === 'dark')) {
      meta.content = saved;
    }
  } catch {}
}
initColorTheme();

export class SettingsController {
  private settings: Settings = { ...DEFAULT_SETTINGS };
  /** Last values confirmed by the background, used to revert failed writes. */
  private persistedSettings: Settings = { ...DEFAULT_SETTINGS };
  private nativeStatus: NativeStatus = { connected: false };
  private selectedMediasiteLayout: DualStreamLayout = 'side-by-side';
  private saveToastTimer: ReturnType<typeof setTimeout> | null = null;
  private loading = true;
  private settingsError: string | null = null;
  private nativeStatusError: string | null = null;
  private hostPlatform: CompanionPlatform = 'unknown';
  private templateSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTemplateValue: string | null = null;

  async init(): Promise<void> {
    this.bindEvents();
    this.renderExtensionId();
    this.setLoading(true);
    this.updateStatusPanels();
    await this.loadSettings();
    await this.loadNativeStatus();
    await this.loadCacheInfo();
    this.setLoading(false);
    this.updateStatusPanels();
    this.scrollToHashTarget();
  }

  private scrollToHashTarget(): void {
    if (typeof window === 'undefined') return;
    const isCompanionHash = window.location?.hash === '#companion';
    const target = document.getElementById('companion');
    if (!target) return;
    target.classList.toggle('section-focused', isCompanionHash);
    if (!isCompanionHash) return;
    if (typeof target.scrollIntoView === 'function') {
      const prefersReducedMotion =
        typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'start' });
    }
  }

  private bindEvents(): void {
    // Dashboard Button
    document.getElementById('btn-open-dashboard')?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/index.html') });
    });

    document.getElementById('btn-settings-retry')?.addEventListener('click', () => {
      void this.retryLoad();
    });

    // Theme Mode Segmented Control
    const themeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#theme-segmented .segment-btn'));
    themeButtons.forEach((btn, index) => {
      btn.addEventListener('click', (e) => {
        const target = (e.currentTarget || btn) as HTMLElement;
        const theme = target.getAttribute('data-theme') as 'system' | 'light' | 'dark';
        if (!theme) return;

        this.applyTheme(theme);
        this.savePartialSettings({ theme });
      });

      btn.addEventListener('keydown', (e: Event) => {
        const keyEvent = e as KeyboardEvent;
        let targetIndex = -1;
        if (keyEvent.key === 'ArrowRight' || keyEvent.key === 'ArrowDown') {
          targetIndex = (index + 1) % themeButtons.length;
        } else if (keyEvent.key === 'ArrowLeft' || keyEvent.key === 'ArrowUp') {
          targetIndex = (index - 1 + themeButtons.length) % themeButtons.length;
        }

        if (targetIndex >= 0) {
          keyEvent.preventDefault?.();
          const targetBtn = themeButtons[targetIndex];
          targetBtn?.focus?.();
          if (typeof targetBtn?.click === 'function') {
            targetBtn.click();
          } else if (typeof targetBtn?.dispatchEvent === 'function') {
            const evt = typeof Event !== 'undefined' ? new Event('click') : ({ type: 'click' } as unknown as Event);
            targetBtn.dispatchEvent(evt);
          }
        }
      });
    });

    const themeSegmented = document.getElementById('theme-segmented');
    themeSegmented?.addEventListener('keydown', (e: Event) => {
      const keyEvent = e as KeyboardEvent;
      if (keyEvent.defaultPrevented || !themeButtons.length) return;
      let targetIndex = -1;
      const activeIdx = themeButtons.findIndex((b) => b.classList.contains('active'));
      const currentIdx = activeIdx >= 0 ? activeIdx : 0;
      if (keyEvent.key === 'ArrowRight' || keyEvent.key === 'ArrowDown') {
        targetIndex = (currentIdx + 1) % themeButtons.length;
      } else if (keyEvent.key === 'ArrowLeft' || keyEvent.key === 'ArrowUp') {
        targetIndex = (currentIdx - 1 + themeButtons.length) % themeButtons.length;
      }
      if (targetIndex >= 0) {
        keyEvent.preventDefault?.();
        const targetBtn = themeButtons[targetIndex];
        targetBtn?.focus?.();
        if (typeof targetBtn?.click === 'function') {
          targetBtn.click();
        } else if (typeof targetBtn?.dispatchEvent === 'function') {
          const evt = typeof Event !== 'undefined' ? new Event('click') : ({ type: 'click' } as unknown as Event);
          targetBtn.dispatchEvent(evt);
        }
      }
    });

    // Preferred Quality
    const qualitySelect = document.getElementById('pref-quality') as HTMLSelectElement;
    qualitySelect?.addEventListener('change', () => {
      const val = qualitySelect.value;
      const preferredQuality = val === 'best' ? 'best' : (parseInt(val, 10) as Settings['preferredQuality']);
      this.savePartialSettings({ preferredQuality });
      this.refreshTemplatePreview();
    });

    // Output Container
    const containerSelect = document.getElementById('pref-container') as HTMLSelectElement;
    containerSelect?.addEventListener('change', () => {
      this.savePartialSettings({ container: containerSelect.value as Settings['container'] });
      this.refreshTemplatePreview();
    });

    // Segment Concurrency Slider
    const concurrencySlider = document.getElementById('pref-concurrency') as HTMLInputElement;
    const concurrencyVal = document.getElementById('concurrency-val');
    concurrencySlider?.addEventListener('input', () => {
      const val = parseInt(concurrencySlider.value, 10);
      if (concurrencyVal) concurrencyVal.textContent = String(val);
    });
    concurrencySlider?.addEventListener('change', () => {
      const val = parseInt(concurrencySlider.value, 10);
      this.savePartialSettings({ segmentConcurrency: val });
    });

    this.bindNumericSetting('pref-max-simultaneous', {
      min: 1,
      max: 10,
      integer: true,
      label: 'Max simultaneous downloads',
      apply: (value) => this.savePartialSettings({ maxSimultaneous: value }),
    });

    this.bindNumericSetting('pref-max-retries', {
      min: 0,
      max: 20,
      integer: true,
      label: 'Max retries',
      apply: (value) => this.savePartialSettings({ maxRetries: value }),
    });

    this.bindNumericSetting('pref-tolerance', {
      min: 0,
      max: 10,
      label: 'Segment tolerance',
      apply: (value) => this.savePartialSettings({ segmentToleranceRate: value / 100 }),
    });

    this.bindNumericSetting('pref-min-direct-bytes', {
      min: 0,
      max: 1024 * 1024,
      integer: true,
      label: 'Minimum direct file size',
      apply: (value) => this.savePartialSettings({ minDirectBytes: Math.round(value * 1024) }),
    });

    // Subtitle Default
    const subtitleSelect = document.getElementById('pref-subtitle-mode') as HTMLSelectElement;
    subtitleSelect?.addEventListener('change', () => {
      this.savePartialSettings({ subtitleMode: subtitleSelect.value as Settings['subtitleMode'] });
    });

    // Output Directory
    const outputDirInput = document.getElementById('pref-output-dir') as HTMLInputElement;
    outputDirInput?.addEventListener('change', () => {
      this.savePartialSettings({ outputDir: outputDirInput.value.trim() });
    });

    // Direct Downloads via Chrome
    const directChromeCheck = document.getElementById('pref-direct-chrome') as HTMLInputElement;
    directChromeCheck?.addEventListener('change', () => {
      this.savePartialSettings({ directViaChrome: directChromeCheck.checked });
    });

    // Notifications
    const notifCheck = document.getElementById('pref-notifications') as HTMLInputElement;
    notifCheck?.addEventListener('change', () => {
      this.savePartialSettings({ notifications: notifCheck.checked });
    });

    // Mediasite Layout Segmented Control
    const layoutButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>('#mediasite-layout-segmented .segment-btn'),
    );
    layoutButtons.forEach((btn, index) => {
      btn.addEventListener('click', (e) => {
        const target = (e.currentTarget || btn) as HTMLElement;
        const layout = target.getAttribute('data-layout') as DualStreamLayout;
        if (!layout) return;

        this.applyMediasiteLayout(layout);
        this.savePartialSettings({ dualStreamLayout: layout });
      });

      btn.addEventListener('keydown', (e: Event) => {
        const keyEvent = e as KeyboardEvent;
        let targetIndex = -1;
        if (keyEvent.key === 'ArrowRight' || keyEvent.key === 'ArrowDown') {
          targetIndex = (index + 1) % layoutButtons.length;
        } else if (keyEvent.key === 'ArrowLeft' || keyEvent.key === 'ArrowUp') {
          targetIndex = (index - 1 + layoutButtons.length) % layoutButtons.length;
        }

        if (targetIndex >= 0) {
          keyEvent.preventDefault?.();
          const targetBtn = layoutButtons[targetIndex];
          targetBtn?.focus?.();
          if (typeof targetBtn?.click === 'function') {
            targetBtn.click();
          } else if (typeof targetBtn?.dispatchEvent === 'function') {
            const evt = typeof Event !== 'undefined' ? new Event('click') : ({ type: 'click' } as unknown as Event);
            targetBtn.dispatchEvent(evt);
          }
        }
      });
    });

    const layoutSegmented = document.getElementById('mediasite-layout-segmented');
    layoutSegmented?.addEventListener('keydown', (e: Event) => {
      const keyEvent = e as KeyboardEvent;
      if (keyEvent.defaultPrevented || !layoutButtons.length) return;
      let targetIndex = -1;
      const activeIdx = layoutButtons.findIndex((b) => b.classList.contains('active'));
      const currentIdx = activeIdx >= 0 ? activeIdx : 0;
      if (keyEvent.key === 'ArrowRight' || keyEvent.key === 'ArrowDown') {
        targetIndex = (currentIdx + 1) % layoutButtons.length;
      } else if (keyEvent.key === 'ArrowLeft' || keyEvent.key === 'ArrowUp') {
        targetIndex = (currentIdx - 1 + layoutButtons.length) % layoutButtons.length;
      }
      if (targetIndex >= 0) {
        keyEvent.preventDefault?.();
        const targetBtn = layoutButtons[targetIndex];
        targetBtn?.focus?.();
        if (typeof targetBtn?.click === 'function') {
          targetBtn.click();
        } else if (typeof targetBtn?.dispatchEvent === 'function') {
          const evt = typeof Event !== 'undefined' ? new Event('click') : ({ type: 'click' } as unknown as Event);
          targetBtn.dispatchEvent(evt);
        }
      }
    });

    // Filename Template Input — preview updates immediately, persistence is
    // debounced so typing does not write chrome.storage once per keystroke.
    const templateInput = document.getElementById('filename-template-input') as HTMLInputElement;
    let templateInputFocused = false;
    templateInput?.addEventListener('focus', () => {
      templateInputFocused = true;
    });
    templateInput?.addEventListener('click', () => {
      templateInputFocused = true;
    });
    templateInput?.addEventListener('input', () => {
      templateInputFocused = true;
      this.updateTemplatePreview(templateInput.value);
      this.queueTemplateSave(templateInput.value);
    });
    templateInput?.addEventListener('change', () => {
      this.flushTemplateSave();
    });
    templateInput?.addEventListener('blur', () => {
      this.flushTemplateSave();
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => this.flushTemplateSave(), { once: true });
      window.addEventListener('hashchange', () => this.scrollToHashTarget());
    }

    // Token Chips Click & Keyboard Activation
    document.querySelectorAll('.token-chip').forEach((chip) => {
      chip.addEventListener('click', (e) => {
        const target = e.currentTarget as HTMLElement;
        const token = target.getAttribute('data-token');
        if (!token || !templateInput) return;

        const start = templateInput.selectionStart;
        const end = templateInput.selectionEnd;
        if (templateInputFocused && start !== null && typeof start === 'number') {
          const validEnd = typeof end === 'number' ? end : start;
          const current = templateInput.value;
          templateInput.value = current.slice(0, start) + token + current.slice(validEnd);
          const newPos = start + token.length;
          templateInput.setSelectionRange?.(newPos, newPos);
        } else {
          const current = templateInput.value;
          templateInput.value = current ? `${current} - ${token}` : token;
        }

        this.updateTemplatePreview(templateInput.value);
        this.queueTemplateSave(templateInput.value);
      });

      chip.addEventListener('keydown', (e: Event) => {
        const ke = e as KeyboardEvent;
        if (ke.key === 'Enter' || ke.key === ' ') {
          ke.preventDefault?.();
          const target = chip as HTMLElement;
          if (typeof target.click === 'function') {
            target.click();
          } else if (typeof target.dispatchEvent === 'function') {
            const evt = typeof Event !== 'undefined' ? new Event('click') : ({ type: 'click' } as unknown as Event);
            target.dispatchEvent(evt);
          }
        }
      });
    });

    // Copy Companion Install Command Button
    const copyCmdBtn = document.getElementById('btn-copy-install-cmd');
    if (copyCmdBtn && !copyCmdBtn.hasAttribute('data-bound')) {
      copyCmdBtn.setAttribute('data-bound', 'true');
      copyCmdBtn.addEventListener('click', async () => {
        const cmdEl = document.getElementById('companion-install-cmd');
        const textToCopy = cmdEl?.textContent || '';
        try {
          await navigator.clipboard.writeText(textToCopy);
        } catch {}
        copyCmdBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyCmdBtn.textContent = 'Copy';
        }, 1500);
      });
    }

    // Copy FFmpeg / ffprobe Install Command Button
    const copyFfmpegCmdBtn = document.getElementById('btn-copy-ffmpeg-cmd');
    if (copyFfmpegCmdBtn && !copyFfmpegCmdBtn.hasAttribute('data-bound')) {
      copyFfmpegCmdBtn.setAttribute('data-bound', 'true');
      copyFfmpegCmdBtn.addEventListener('click', async () => {
        const cmdEl = document.getElementById('ffmpeg-install-cmd');
        const textToCopy = cmdEl?.textContent || '';
        try {
          await navigator.clipboard.writeText(textToCopy);
        } catch {}
        copyFfmpegCmdBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyFfmpegCmdBtn.textContent = 'Copy';
        }, 1500);
      });
    }

    // Clear Cache Button
    const clearBtn = document.getElementById('btn-clear-cache') as HTMLButtonElement | null;
    clearBtn?.addEventListener('click', async () => {
      if (!clearBtn || clearBtn.disabled) return;
      clearBtn.disabled = true;
      const originalText = clearBtn.textContent || 'Clear Cache';
      clearBtn.textContent = 'Clearing...';
      try {
        const res = await chrome.runtime.sendMessage<unknown, BgResponse<{ removed: number; freedBytes: number }>>({
          type: 'cacheClear',
        });
        if (res && res.ok) {
          clearBtn.textContent = 'Cleared!';
          await this.loadCacheInfo();
          setTimeout(() => {
            if (clearBtn) {
              clearBtn.textContent = originalText;
              clearBtn.disabled = !this.nativeStatus.connected;
            }
          }, 1500);
        } else {
          clearBtn.textContent = 'Error';
          setTimeout(() => {
            if (clearBtn) {
              clearBtn.textContent = originalText;
              clearBtn.disabled = !this.nativeStatus.connected;
            }
          }, 1500);
        }
      } catch {
        clearBtn.textContent = 'Failed';
        setTimeout(() => {
          if (clearBtn) {
            clearBtn.textContent = originalText;
            clearBtn.disabled = !this.nativeStatus.connected;
          }
        }, 1500);
      }
    });

    // Test Companion Button
    document.getElementById('btn-test-companion')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-test-companion') as HTMLButtonElement;
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Testing...';
      }
      this.setCompanionTestError(null);
      try {
        const res = await chrome.runtime.sendMessage<unknown, BgResponse<unknown>>({ type: 'diagnostics' });
        if (!res || !res.ok) {
          throw new Error(res && !res.ok ? res.error : 'The companion did not return a diagnostic result.');
        }
        await this.loadNativeStatus();
        await this.loadCacheInfo();
      } catch (error) {
        this.setCompanionTestError(
          error instanceof Error && error.message ? error.message : 'Could not reach the native companion.',
        );
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Test Connection';
        }
      }
    });
  }

  private bindNumericSetting(id: string, options: NumericSettingOptions): void {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (!input) return;
    const errorId = `error-${id}`;

    input.addEventListener('change', () => {
      const value = parseBoundedNumber(input.value, options.min, options.max, options.integer);
      if (value === null) {
        const kind = options.integer ? 'a whole number' : 'a number';
        this.setFieldError(
          input,
          errorId,
          `${options.label} must be ${kind} between ${options.min} and ${options.max}.`,
        );
        return;
      }
      this.clearFieldError(input, errorId);
      options.apply(value);
    });
  }

  private setFieldError(input: HTMLInputElement, errorId: string, message: string): void {
    input.setAttribute('aria-invalid', 'true');
    const errorEl = document.getElementById(errorId);
    if (errorEl) errorEl.textContent = message;
  }

  private clearFieldError(input: HTMLInputElement, errorId: string): void {
    input.removeAttribute('aria-invalid');
    const errorEl = document.getElementById(errorId);
    if (errorEl) errorEl.textContent = '';
  }

  private applyTheme(theme: 'system' | 'light' | 'dark'): void {
    try {
      localStorage.setItem('viddock_theme', theme);
      const meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement;
      if (meta) {
        meta.content = theme === 'system' ? 'light dark' : theme;
      }
    } catch {}

    document.querySelectorAll<HTMLButtonElement>('#theme-segmented .segment-btn').forEach((b) => {
      const active = b.getAttribute('data-theme') === theme;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', active ? 'true' : 'false');
      b.tabIndex = active ? 0 : -1;
    });
  }

  private applyMediasiteLayout(layout: DualStreamLayout): void {
    this.selectedMediasiteLayout = layout;
    document.querySelectorAll('#mediasite-layout-segmented .segment-btn').forEach((b) => {
      const active = b.getAttribute('data-layout') === layout;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  private refreshTemplatePreview(): void {
    const templateInput = document.getElementById('filename-template-input') as HTMLInputElement | null;
    this.updateTemplatePreview(templateInput?.value || this.settings.filenameTemplate || '{title}');
  }

  private updateTemplatePreview(template: string): void {
    const previewEl = document.getElementById('template-preview-text');
    if (!previewEl) return;

    const preferred = this.settings.preferredQuality;
    const quality = preferred === 'best' || preferred === undefined ? '1080p' : `${preferred}p`;

    const preview = applyFilenameTemplate(template || '{title}', {
      title: 'CS101 Lecture 03',
      quality,
      site: 'canvas.edu',
      id: 'task_demo',
      date: new Date(),
    });

    previewEl.textContent = `${preview}.${this.settings.container === 'auto' ? 'mp4' : this.settings.container}`;
  }

  /** Debounce template persistence: one write per settled edit, not per keystroke. */
  private queueTemplateSave(value: string): void {
    this.pendingTemplateValue = value;
    if (this.templateSaveTimer !== null) clearTimeout(this.templateSaveTimer);
    this.templateSaveTimer = setTimeout(() => {
      this.templateSaveTimer = null;
      this.commitTemplateSave();
    }, 400);
  }

  /** Persist a pending template edit immediately (blur/change/pagehide). */
  private flushTemplateSave(): void {
    if (this.templateSaveTimer !== null) {
      clearTimeout(this.templateSaveTimer);
      this.templateSaveTimer = null;
    }
    this.commitTemplateSave();
  }

  private commitTemplateSave(): void {
    const value = this.pendingTemplateValue;
    if (value === null) return;
    this.pendingTemplateValue = null;
    void this.savePartialSettings({ filenameTemplate: value });
  }

  private resolveHostPlatform(): CompanionPlatform {
    const fromHost = normalizeHostPlatform(this.nativeStatus.platform);
    return fromHost !== 'unknown' ? fromHost : detectClientPlatform();
  }

  /** Keep the install commands and platform label in sync with the host. */
  private renderCompanionCommand(extensionId: string): void {
    this.hostPlatform = this.resolveHostPlatform();
    const cmdEl = document.getElementById('companion-install-cmd');
    if (cmdEl) cmdEl.textContent = companionInstallCommand(this.hostPlatform, extensionId);
    const platformEl = document.getElementById('companion-platform-text');
    if (platformEl) platformEl.textContent = companionPlatformLabel(this.hostPlatform);

    const mediaGuide = ffmpegInstallCommand(this.hostPlatform);
    const ffmpegCmdEl = document.getElementById('ffmpeg-install-cmd');
    if (ffmpegCmdEl) ffmpegCmdEl.textContent = mediaGuide.command;
    const ffmpegDescEl = document.getElementById('ffmpeg-recovery-desc');
    if (ffmpegDescEl) ffmpegDescEl.textContent = mediaGuide.description;
  }

  private async loadSettings(): Promise<void> {
    try {
      const res = await chrome.runtime.sendMessage<unknown, BgResponse<Settings>>({
        type: 'getSettings',
      });
      if (res && res.ok && res.data) {
        this.settings = res.data;
        this.persistedSettings = { ...res.data };
        this.settingsError = null;
        this.populateForm();
      } else {
        this.settingsError = res && !res.ok ? res.error : 'The background service did not return settings.';
      }
    } catch (error) {
      this.settingsError = describeUiError(error);
    }
    this.updateStatusPanels();
  }

  private async retryLoad(): Promise<void> {
    this.settingsError = null;
    this.nativeStatusError = null;
    this.setLoading(true);
    this.updateStatusPanels();
    try {
      await this.loadSettings();
      await this.loadNativeStatus();
      await this.loadCacheInfo();
    } finally {
      this.setLoading(false);
      this.updateStatusPanels();
    }
  }

  private setLoading(loading: boolean): void {
    this.loading = loading;
    document.getElementById('settings-loading')?.classList.toggle('hidden', !loading);
  }

  private updateStatusPanels(): void {
    const errorBanner = document.getElementById('settings-error-banner');
    const errorText = document.getElementById('settings-error-text');
    const errors: string[] = [];
    if (this.settingsError) errors.push(`settings (${this.settingsError})`);
    if (this.nativeStatusError) errors.push(`companion status (${this.nativeStatusError})`);
    if (errorText) {
      errorText.textContent = errors.length ? `Could not load ${errors.join(' and ')}.` : '';
    }
    errorBanner?.classList.toggle('hidden', errors.length === 0);
    document.getElementById('settings-loading')?.classList.toggle('hidden', !this.loading);
  }

  private setCompanionTestError(message: string | null): void {
    const banner = document.getElementById('companion-test-error');
    const text = document.getElementById('companion-test-error-text');
    if (text) {
      text.textContent = message ? `Connection test failed: ${message}` : '';
    }
    banner?.classList.toggle('hidden', message === null);
  }

  private populateForm(): void {
    // Theme
    this.applyTheme(this.settings.theme || 'system');

    // Quality
    const qualitySelect = document.getElementById('pref-quality') as HTMLSelectElement;
    if (qualitySelect) qualitySelect.value = String(this.settings.preferredQuality);

    // Container
    const containerSelect = document.getElementById('pref-container') as HTMLSelectElement;
    if (containerSelect) containerSelect.value = this.settings.container;

    // Concurrency
    const concurrencySlider = document.getElementById('pref-concurrency') as HTMLInputElement;
    const concurrencyVal = document.getElementById('concurrency-val');
    if (concurrencySlider) concurrencySlider.value = String(this.settings.segmentConcurrency);
    if (concurrencyVal) concurrencyVal.textContent = String(this.settings.segmentConcurrency);

    // Parallelism & retry tuning
    const maxSimultaneous = document.getElementById('pref-max-simultaneous') as HTMLInputElement;
    if (maxSimultaneous) maxSimultaneous.value = String(this.settings.maxSimultaneous);
    const maxRetries = document.getElementById('pref-max-retries') as HTMLInputElement;
    if (maxRetries) maxRetries.value = String(this.settings.maxRetries);

    const tolerance = document.getElementById('pref-tolerance') as HTMLInputElement;
    if (tolerance) {
      const pct = (this.settings.segmentToleranceRate ?? 0.02) * 100;
      tolerance.value = String(Number(pct.toFixed(2)));
    }

    // Output & subtitles
    const subtitleSelect = document.getElementById('pref-subtitle-mode') as HTMLSelectElement;
    if (subtitleSelect) subtitleSelect.value = this.settings.subtitleMode || 'separate';

    const outputDir = document.getElementById('pref-output-dir') as HTMLInputElement;
    if (outputDir) outputDir.value = this.settings.outputDir || '';

    const minDirectBytes = document.getElementById('pref-min-direct-bytes') as HTMLInputElement;
    if (minDirectBytes) {
      minDirectBytes.value = String(Math.round((this.settings.minDirectBytes ?? 0) / 1024));
    }

    // Direct Chrome
    const directChromeCheck = document.getElementById('pref-direct-chrome') as HTMLInputElement;
    if (directChromeCheck) directChromeCheck.checked = this.settings.directViaChrome;

    // Notifications
    const notifCheck = document.getElementById('pref-notifications') as HTMLInputElement;
    if (notifCheck) notifCheck.checked = this.settings.notifications;

    // Filename Template
    const templateInput = document.getElementById('filename-template-input') as HTMLInputElement;
    if (templateInput) {
      templateInput.value = this.settings.filenameTemplate || '{title}';
      this.updateTemplatePreview(templateInput.value);
    }

    // Mediasite Layout
    const layout = this.settings.dualStreamLayout || 'side-by-side';
    this.applyMediasiteLayout(layout);
  }

  private showSaveToast(): void {
    const toast = document.getElementById('settings-save-toast');
    if (!toast) return;
    toast.classList.remove('hidden');
    if (this.saveToastTimer) {
      clearTimeout(this.saveToastTimer);
    }
    this.saveToastTimer = setTimeout(() => {
      toast.classList.add('hidden');
      this.saveToastTimer = null;
    }, 1500);
  }

  private clearSaveError(): void {
    document.getElementById('settings-save-error')?.classList.add('hidden');
  }

  private showSaveError(message: string): void {
    const banner = document.getElementById('settings-save-error');
    const text = document.getElementById('settings-save-error-text');
    document.getElementById('settings-save-toast')?.classList.add('hidden');
    if (text) {
      text.textContent = `Could not save settings: ${message} Your change was reverted.`;
    }
    banner?.classList.remove('hidden');
  }

  private async savePartialSettings(partial: Partial<Settings>): Promise<void> {
    const attempted = { ...partial };
    const previousValues: Partial<Settings> = {};
    for (const key of Object.keys(partial) as (keyof Settings)[]) {
      previousValues[key] = this.settings[key] as never;
    }
    this.settings = { ...this.settings, ...partial };

    try {
      const res = await chrome.runtime.sendMessage<unknown, BgResponse<Settings>>({
        type: 'setSettings',
        settings: partial,
      });
      if (res && res.ok) {
        for (const key of Object.keys(attempted) as (keyof Settings)[]) {
          const persisted = res.data?.[key];
          this.persistedSettings[key] = (persisted === undefined ? attempted[key] : persisted) as never;
          // Adopt any normalisation the background applied, but only when the
          // user has not typed a newer value for this key in the meantime.
          if (Object.is(this.settings[key], attempted[key]) && persisted !== undefined) {
            this.settings[key] = persisted as never;
          }
        }
        this.clearSaveError();
        this.showSaveToast();
        return;
      }

      this.revertFailedSettings(attempted, previousValues);
      this.showSaveError(res && !res.ok ? res.error : 'the background service did not confirm the save.');
    } catch (error) {
      this.revertFailedSettings(attempted, previousValues);
      this.showSaveError(describeUiError(error));
    }
  }

  /**
   * Revert only keys whose value still matches the failed attempt. This keeps
   * a stale failure from undoing a newer keystroke in the same field.
   */
  private revertFailedSettings(attempted: Partial<Settings>, previousValues: Partial<Settings>): void {
    for (const key of Object.keys(attempted) as (keyof Settings)[]) {
      if (Object.is(this.settings[key], attempted[key])) {
        this.settings[key] = previousValues[key] as never;
      }
    }
    this.populateForm();
  }

  private async loadNativeStatus(): Promise<void> {
    try {
      const res = await chrome.runtime.sendMessage<unknown, BgResponse<NativeStatus>>({
        type: 'nativeStatus',
      });
      if (res && res.ok && res.data) {
        this.nativeStatus = res.data;
        this.nativeStatusError = null;
        this.renderNativeStatus();
      } else {
        this.nativeStatusError =
          res && !res.ok ? res.error : 'The background service did not return a companion status.';
      }
    } catch (error) {
      this.nativeStatusError = describeUiError(error);
    }
    this.updateStatusPanels();
  }

  renderExtensionId(): void {
    const extId = typeof chrome !== 'undefined' && chrome.runtime?.id ? chrome.runtime.id : '';
    const extIdEl = document.getElementById('diag-extension-id');
    const helpExtIdEl = document.getElementById('companion-help-ext-id');
    const cmdEl = document.getElementById('companion-install-cmd');
    if (extIdEl) extIdEl.textContent = extId || '--';
    if (helpExtIdEl) helpExtIdEl.textContent = extId || '--';
    this.renderCompanionCommand(extId);

    const copyBtn = document.getElementById('btn-copy-extension-id');
    if (copyBtn && !copyBtn.hasAttribute('data-bound')) {
      copyBtn.setAttribute('data-bound', 'true');
      copyBtn.addEventListener('click', async () => {
        if (extId) {
          try {
            await navigator.clipboard.writeText(extId);
          } catch {}
          copyBtn.textContent = 'Copied!';
          setTimeout(() => {
            copyBtn.textContent = 'Copy ID';
          }, 1500);
        }
      });
    }

    const copyCmdBtn = document.getElementById('btn-copy-install-cmd');
    if (copyCmdBtn && !copyCmdBtn.hasAttribute('data-bound')) {
      copyCmdBtn.setAttribute('data-bound', 'true');
      copyCmdBtn.addEventListener('click', async () => {
        const textToCopy = cmdEl?.textContent || '';
        try {
          await navigator.clipboard.writeText(textToCopy);
        } catch {}
        copyCmdBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyCmdBtn.textContent = 'Copy';
        }, 1500);
      });
    }
  }

  renderNativeStatus(status?: NativeStatus): void {
    if (status) {
      this.nativeStatus = status;
    }
    const badge = document.getElementById('companion-badge');
    const statusText = document.getElementById('companion-status-text');
    const versionEl = document.getElementById('diag-host-version');
    const outputDirEl = document.getElementById('diag-output-dir');
    const ffmpegEl = document.getElementById('diag-ffmpeg');
    const ffprobeEl = document.getElementById('diag-ffprobe');
    const helpBox = document.getElementById('companion-help-box');
    const ffmpegRecoveryBox = document.getElementById('ffmpeg-recovery-box');
    const ffmpegWarning = document.getElementById('ffmpeg-warning-banner');
    const ffmpegWarningText = document.getElementById('ffmpeg-warning-text');
    const ffmpegDiagItem = document.getElementById('diag-item-ffmpeg');
    const ffprobeDiagItem = document.getElementById('diag-item-ffprobe');

    if (!badge || !statusText) return;

    const missingFfmpeg = !this.nativeStatus.ffmpeg;
    const missingFfprobe = !this.nativeStatus.ffprobe;
    const missingAnyTool = missingFfmpeg || missingFfprobe;

    badge.className = 'status-pill';
    if (this.nativeStatus.connected) {
      if (missingAnyTool) {
        badge.className = 'status-pill status-warning';
        if (missingFfmpeg && missingFfprobe) {
          statusText.textContent = 'FFmpeg & ffprobe Missing — Remuxing Disabled';
          if (ffmpegWarningText) {
            ffmpegWarningText.textContent =
              'FFmpeg and ffprobe were not detected. Stream remuxing (HLS/DASH/Mediasite) requires both FFmpeg and ffprobe.';
          }
        } else if (missingFfmpeg) {
          statusText.textContent = 'FFmpeg Missing — Remuxing Disabled';
          if (ffmpegWarningText) {
            ffmpegWarningText.textContent =
              'FFmpeg was not detected. Stream remuxing (HLS/DASH/Mediasite) requires both FFmpeg and ffprobe.';
          }
        } else {
          statusText.textContent = 'ffprobe Missing — Remuxing Disabled';
          if (ffmpegWarningText) {
            ffmpegWarningText.textContent =
              'ffprobe was not detected. Stream remuxing (HLS/DASH/Mediasite) requires both FFmpeg and ffprobe.';
          }
        }
        if (ffmpegWarning) ffmpegWarning.classList.remove('hidden');
        if (ffmpegRecoveryBox) ffmpegRecoveryBox.classList.remove('hidden');
      } else {
        badge.className = 'status-pill status-connected';
        statusText.textContent = 'Connected';
        if (ffmpegWarning) ffmpegWarning.classList.add('hidden');
        if (ffmpegRecoveryBox) ffmpegRecoveryBox.classList.add('hidden');
      }
      if (helpBox) helpBox.classList.add('hidden');
    } else if (this.nativeStatus.error) {
      badge.className = 'status-pill status-disconnected';
      statusText.textContent = 'Disconnected';
      if (ffmpegWarning) ffmpegWarning.classList.add('hidden');
      if (ffmpegRecoveryBox) ffmpegRecoveryBox.classList.add('hidden');
      if (helpBox) helpBox.classList.remove('hidden');
    } else {
      badge.className = 'status-pill status-connecting';
      statusText.textContent = 'Connecting...';
      if (ffmpegWarning) ffmpegWarning.classList.add('hidden');
      if (ffmpegRecoveryBox) ffmpegRecoveryBox.classList.add('hidden');
      if (helpBox) helpBox.classList.add('hidden');
    }

    ffmpegDiagItem?.classList.toggle('diag-item-warning', Boolean(this.nativeStatus.connected && missingFfmpeg));
    ffprobeDiagItem?.classList.toggle('diag-item-warning', Boolean(this.nativeStatus.connected && missingFfprobe));

    const extId = typeof chrome !== 'undefined' && chrome.runtime?.id ? chrome.runtime.id : '';
    this.renderCompanionCommand(extId);
    if (versionEl) versionEl.textContent = this.nativeStatus.version ? `v${this.nativeStatus.version}` : '--';
    if (outputDirEl) outputDirEl.textContent = this.nativeStatus.defaultOutputDir || '--';
    const outputDirInput = document.getElementById('pref-output-dir') as HTMLInputElement | null;
    if (outputDirInput) {
      outputDirInput.placeholder =
        this.nativeStatus.defaultOutputDir ||
        (this.hostPlatform === 'windows' ? '%USERPROFILE%\\Downloads' : '~/Downloads');
    }
    if (ffmpegEl) ffmpegEl.textContent = this.nativeStatus.ffmpeg || 'Not found';
    if (ffprobeEl) ffprobeEl.textContent = this.nativeStatus.ffprobe || 'Not found';

    const clearBtn = document.getElementById('btn-clear-cache') as HTMLButtonElement | null;
    if (this.nativeStatus.connected) {
      if (clearBtn) clearBtn.disabled = false;
      void this.loadCacheInfo();
    } else {
      const cacheSizeEl = document.getElementById('diag-cache-size');
      if (cacheSizeEl) cacheSizeEl.textContent = '--';
      if (clearBtn) clearBtn.disabled = true;
    }
  }

  async loadCacheInfo(): Promise<void> {
    const cacheSizeEl = document.getElementById('diag-cache-size');
    const clearBtn = document.getElementById('btn-clear-cache') as HTMLButtonElement | null;
    if (!this.nativeStatus.connected) {
      if (cacheSizeEl) cacheSizeEl.textContent = '--';
      if (clearBtn) clearBtn.disabled = true;
      return;
    }
    try {
      const res = await chrome.runtime.sendMessage<unknown, BgResponse<{ bytes: number }>>({
        type: 'cacheInfo',
      });
      if (res && res.ok && res.data) {
        if (cacheSizeEl) cacheSizeEl.textContent = formatBytes(res.data.bytes);
        if (clearBtn) clearBtn.disabled = false;
      } else {
        if (cacheSizeEl) cacheSizeEl.textContent = '--';
      }
    } catch {
      if (cacheSizeEl) cacheSizeEl.textContent = '--';
    }
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    const controller = new SettingsController();
    controller.init();
  });
}
