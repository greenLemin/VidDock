import type {
  BgResponse,
  DownloadTask,
  DualStreamLayout,
  LiveMode,
  MediaItem,
  NativeStatus,
  PopupState,
  Quality,
  Settings,
  StartDownloadParams,
} from '@viddock/shared';
import { isActive } from '@viddock/shared';
import { computeReconnectDelay, formatBytes, formatDuration, formatSpeed } from '../ui/formatters.ts';

/**
 * Choose the best default quality for an item from the user's preferred
 * resolution. Numeric preferences fall back to the closest lower resolution,
 * then to the best available quality.
 */
export function selectPreferredQuality(qualities: readonly Quality[], preferred: number | 'best'): Quality | undefined {
  if (qualities.length === 0) return undefined;
  if (preferred === 'best') return qualities[0];

  const target = preferred;
  const exact = qualities.find((quality) => quality.height === target);
  if (exact) return exact;

  const lower = qualities
    .filter((quality) => typeof quality.height === 'number' && quality.height <= target)
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0];

  return lower ?? qualities[0];
}

/** Default subtitle choice for an item, honoring Settings.subtitleMode. */
export function defaultSubtitleSelection(subtitleMode: Settings['subtitleMode'] | undefined): 'all' | 'none' {
  return subtitleMode === 'none' ? 'none' : 'all';
}

/** Escape a value before interpolating it into a quoted attribute selector. */
function escapeSelectorValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'The background service did not respond.';
}

function clampPercent(value: number | undefined): number {
  const safe = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return Math.min(100, Math.max(0, safe));
}

const FOCUS_KEY_ATTR = 'data-focus-key';
const FOCUS_ITEM_ATTR = 'data-focus-item';

interface FocusSnapshot {
  key: string;
  itemId: string;
}

export interface PosterUrlContext {
  pageUrl?: string;
  mediaUrl?: string;
}

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** Private, loopback, link-local, CGNAT, localhost and unspecified hosts. */
function isPrivateHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (/^fe[89ab]/.test(host)) return true; // fe80::/10 link-local
    if (/^f[cd]/.test(host)) return true; // fc00::/7 unique-local
    if (host.startsWith('::ffff:')) return isPrivateHostname(host.slice('::ffff:'.length));
    return false;
  }
  const octets = host.split('.');
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    const first = Number(octets[0]);
    const second = Number(octets[1]);
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  return false;
}

function hostnameOf(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const host = normalizeHostname(new URL(raw).hostname);
    return host || null;
  } catch {
    return null;
  }
}

function schemeOf(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return new URL(raw).protocol;
  } catch {
    return null;
  }
}

/**
 * Defense-in-depth for poster thumbnails. A thumbnail is rendered only when
 * all of these hold: absolute https (or http on an http page) URL, no embedded
 * credentials, no private/loopback/link-local host, and the thumbnail host is
 * the item page or media host. This stops a hostile page's poster metadata from
 * turning the popup into a cross-origin beacon. Otherwise the caller renders
 * the inline-SVG fallback and no img.src is ever assigned.
 */
export function sanitizePosterUrl(raw: unknown, context: PosterUrlContext = {}): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;

  const host = normalizeHostname(parsed.hostname);
  if (!host || isPrivateHostname(host)) return null;

  const allowedHosts = new Set(
    [hostnameOf(context.pageUrl), hostnameOf(context.mediaUrl)].filter((value): value is string => value !== null),
  );
  if (allowedHosts.size === 0 || !allowedHosts.has(host)) return null;

  // Plain http is only acceptable when the page itself is plain http.
  if (parsed.protocol === 'http:' && schemeOf(context.pageUrl) !== 'http:') return null;

  return parsed.href;
}

/**
 * A task has no truthful numeric percent when it is a live capture or the
 * backend does not know the total size AND has not reported any real progress
 * yet (it emits percent 0 with growing bytes). A VOD task with a meaningful
 * percent (e.g. derived from segment counts) stays determinate even when the
 * exact total byte count is unknown.
 */
export function isIndeterminateTask(task: DownloadTask): boolean {
  if (task.isLive) return true;
  const percent = task.progress?.percent;
  if (typeof percent === 'number' && Number.isFinite(percent) && percent > 0) return false;
  const total = task.progress?.totalBytes;
  return !(typeof total === 'number' && Number.isFinite(total) && total > 0);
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

export class PopupController {
  private state: PopupState | null = null;
  private selectedQualities = new Map<string, string>();
  private selectedSubtitles = new Map<string, string>();
  private selectedLayouts = new Map<string, DualStreamLayout>();
  private selectedLiveModes = new Map<string, LiveMode>();
  private selectedLiveDurations = new Map<string, number>();
  private selectedItemIds = new Set<string>();
  private unselectedItemIds = new Set<string>();
  private allDeselected = false;
  private isDownloadingAll = false;
  private uiPort: chrome.runtime.Port | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stateRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private nativeStatusTimer: ReturnType<typeof setInterval> | null = null;
  private nativeStatusPollInFlight = false;
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private reconnectAttempt = 0;
  private disposed = false;
  private loading = true;
  private stateError: string | null = null;
  private reconnecting = false;
  private lastHostAnnouncement = '';
  private lastMediaRenderSignature = '';
  private lastDockSignature = '';
  private onboardingOpener: HTMLElement | null = null;
  private onboardingListenerBound = false;

  async init(): Promise<void> {
    this.bindStaticEvents();
    this.bindUnloadCleanup();
    this.setLoading(true);
    this.updateStatusPanels();
    await this.refreshState();
    await this.checkOnboarding();
    this.connectStreamingPort();
    this.startNativeStatusPolling();
  }

  /** Release timers when the popup document is unloaded. */
  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.stateRefreshTimer !== null) {
      clearTimeout(this.stateRefreshTimer);
      this.stateRefreshTimer = null;
    }
    if (this.nativeStatusTimer !== null) {
      clearInterval(this.nativeStatusTimer);
      this.nativeStatusTimer = null;
    }
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    if (this.uiPort) {
      try {
        this.uiPort.disconnect();
      } catch {}
      this.uiPort = null;
    }
  }

  private bindUnloadCleanup(): void {
    if (typeof window === 'undefined') return;
    window.addEventListener('pagehide', () => this.dispose(), { once: true });
  }

  private openCompanionSetup(): void {
    void chrome.tabs.create({ url: chrome.runtime.getURL('settings/index.html#companion') });
  }

  private getExtensionId(): string {
    return typeof chrome !== 'undefined' && chrome.runtime?.id ? chrome.runtime.id : '';
  }

  private isElementVisibleInModal(el: HTMLElement, modal: HTMLElement): boolean {
    let current: HTMLElement | null = el;
    while (current && current !== modal) {
      if (current.classList?.contains('hidden')) return false;
      current = (current as HTMLElement & { parentElement?: HTMLElement | null }).parentElement ?? null;
    }
    return true;
  }

  async checkOnboarding(): Promise<void> {
    const modal = document.getElementById('onboarding-modal');
    if (!modal) return;
    try {
      const stored = await chrome.storage.local.get('hasSeenOnboarding');
      if (!stored.hasSeenOnboarding) {
        if (!this.state) {
          try {
            const response = await chrome.runtime.sendMessage<unknown, BgResponse<PopupState>>({
              type: 'getState',
            });
            if (response && response.ok && response.data) {
              this.state = response.data;
            }
          } catch {
            // Leave state null; onboarding still renders offline setup guidance.
          }
        }
        this.bindOnboardingEvents();
        this.renderOnboardingStatus(this.state?.native);
        await this.showOnboarding();
      } else {
        modal.classList.add('hidden');
        this.setBackgroundInert(false);
      }
    } catch {
      modal.classList.add('hidden');
      this.setBackgroundInert(false);
    }
  }

  private bindOnboardingEvents(): void {
    if (this.onboardingListenerBound) return;
    this.onboardingListenerBound = true;

    document.getElementById('btn-onboarding-dismiss')?.addEventListener('click', () => {
      void this.dismissOnboarding();
    });

    document.getElementById('btn-onboarding-skip')?.addEventListener('click', () => {
      void this.dismissOnboarding();
    });

    document.getElementById('btn-onboarding-test')?.addEventListener('click', () => {
      void this.testOnboardingConnection();
    });

    document.getElementById('link-onboarding-setup-ffmpeg')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.openCompanionSetup();
    });

    const copyIdBtn = document.getElementById('btn-onboarding-copy-id');
    copyIdBtn?.addEventListener('click', async () => {
      const extId = this.getExtensionId();
      if (!extId) return;
      try {
        await navigator.clipboard?.writeText(extId);
      } catch {}
      copyIdBtn.textContent = 'Copied!';
      this.scheduleTimer(() => {
        copyIdBtn.textContent = 'Copy ID';
      }, 1500);
    });

    const copyCmdBtn = document.getElementById('btn-onboarding-copy-cmd');
    copyCmdBtn?.addEventListener('click', async () => {
      const cmdEl = document.getElementById('onboarding-install-cmd');
      const textToCopy = cmdEl?.textContent || '';
      if (!textToCopy) return;
      try {
        await navigator.clipboard?.writeText(textToCopy);
      } catch {}
      copyCmdBtn.textContent = 'Copied!';
      this.scheduleTimer(() => {
        copyCmdBtn.textContent = 'Copy';
      }, 1500);
    });
  }

  renderOnboardingStatus(nativeStatus?: NativeStatus): void {
    const native = nativeStatus ?? this.state?.native;
    const hostEl = document.getElementById('onboarding-status-host');
    const ffmpegEl = document.getElementById('onboarding-status-ffmpeg');
    const ffprobeEl = document.getElementById('onboarding-status-ffprobe');
    const offlineSetup = document.getElementById('onboarding-offline-setup');
    const ffmpegWarning = document.getElementById('onboarding-ffmpeg-warning');
    const feedbackEl = document.getElementById('onboarding-test-feedback');
    const extIdEl = document.getElementById('onboarding-extension-id');
    const installCmdEl = document.getElementById('onboarding-install-cmd');
    const testBtn = document.getElementById('btn-onboarding-test');
    const dismissBtn = document.getElementById('btn-onboarding-dismiss');
    const skipBtn = document.getElementById('btn-onboarding-skip');

    const extId = this.getExtensionId();
    if (extIdEl) extIdEl.textContent = extId || '--';
    if (installCmdEl) {
      installCmdEl.textContent = `./scripts/install-macos.sh ${extId || '<EXTENSION_ID>'}`;
    }

    const connected = Boolean(native?.connected);
    const hasFfmpeg = Boolean(native?.ffmpeg);
    const hasFfprobe = Boolean(native?.ffprobe);
    const isHealthy = connected && hasFfmpeg && hasFfprobe;

    if (hostEl) {
      hostEl.textContent = connected ? 'Connected' : 'Host Offline';
      hostEl.className = `readiness-badge ${connected ? 'readiness-ok' : 'readiness-error'}`;
    }
    if (ffmpegEl) {
      if (!connected) {
        ffmpegEl.textContent = 'Unavailable';
        ffmpegEl.className = 'readiness-badge readiness-warn';
      } else if (hasFfmpeg) {
        ffmpegEl.textContent = 'Ready';
        ffmpegEl.className = 'readiness-badge readiness-ok';
      } else {
        ffmpegEl.textContent = 'Not found';
        ffmpegEl.className = 'readiness-badge readiness-error';
      }
    }
    if (ffprobeEl) {
      if (!connected) {
        ffprobeEl.textContent = 'Unavailable';
        ffprobeEl.className = 'readiness-badge readiness-warn';
      } else if (hasFfprobe) {
        ffprobeEl.textContent = 'Ready';
        ffprobeEl.className = 'readiness-badge readiness-ok';
      } else {
        ffprobeEl.textContent = 'Not found';
        ffprobeEl.className = 'readiness-badge readiness-error';
      }
    }

    offlineSetup?.classList.toggle('hidden', connected);
    ffmpegWarning?.classList.toggle('hidden', !(connected && (!hasFfmpeg || !hasFfprobe)));

    if (isHealthy && feedbackEl) {
      feedbackEl.textContent = '';
      feedbackEl.classList.add('hidden');
    }

    if (testBtn) {
      testBtn.classList.toggle('hidden', isHealthy);
      dismissBtn?.classList.toggle('hidden', !isHealthy);
      skipBtn?.classList.toggle('hidden', isHealthy);
    }
  }

  async testOnboardingConnection(): Promise<void> {
    const testBtn = document.getElementById('btn-onboarding-test') as HTMLButtonElement | null;
    const feedbackEl = document.getElementById('onboarding-test-feedback');
    if (testBtn) {
      testBtn.disabled = true;
      testBtn.textContent = 'Testing…';
    }
    if (feedbackEl) {
      feedbackEl.textContent = '';
      feedbackEl.classList.add('hidden');
    }

    let diagError: string | null = null;
    try {
      const diagRes = await chrome.runtime.sendMessage<unknown, BgResponse<unknown>>({ type: 'diagnostics' });
      if (!diagRes || !diagRes.ok) {
        diagError = diagRes && !diagRes.ok ? diagRes.error : 'Could not reach the native companion.';
      }
    } catch (error) {
      diagError = errorMessage(error);
    }

    let status: NativeStatus = this.state?.native ?? { connected: false, error: diagError ?? undefined };
    try {
      const statusRes = await chrome.runtime.sendMessage<unknown, BgResponse<NativeStatus>>({ type: 'nativeStatus' });
      if (statusRes && statusRes.ok && statusRes.data) {
        status = statusRes.data;
      } else if (diagError) {
        status = { connected: false, error: diagError };
      }
    } catch (error) {
      status = { connected: false, error: diagError ?? errorMessage(error) };
    }

    if (this.state) {
      this.state.native = status;
    }
    this.renderHostStatus(status);
    this.renderOnboardingStatus(status);
    this.renderMediaList();

    const isHealthy = Boolean(status.connected && status.ffmpeg && status.ffprobe);
    if (testBtn) {
      testBtn.disabled = false;
      testBtn.textContent = 'Test Connection';
    }

    if (isHealthy) {
      this.focusOnboardingPrimary();
    } else if (feedbackEl) {
      feedbackEl.textContent = !status.connected
        ? status.error || diagError || 'Companion host is still offline. Run the installer command and test again.'
        : 'Companion connected, but FFmpeg or ffprobe was not found.';
      feedbackEl.classList.remove('hidden');
    }
  }

  /** Show the first-run dialog and manage focus/inert for keyboard + SR users. */
  async showOnboarding(): Promise<void> {
    const modal = document.getElementById('onboarding-modal');
    if (!modal) return;
    const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    const body = typeof document !== 'undefined' ? (document.body as HTMLElement | null) : null;
    this.onboardingOpener = active && active !== body ? active : null;
    modal.classList.remove('hidden');
    this.setBackgroundInert(true);
    this.focusOnboardingPrimary();
  }

  async dismissOnboarding(): Promise<void> {
    const modal = document.getElementById('onboarding-modal');
    if (modal) {
      modal.classList.add('hidden');
    }
    this.setBackgroundInert(false);
    this.restoreOnboardingFocus();
    try {
      await chrome.storage.local.set({ hasSeenOnboarding: true });
    } catch {}
  }

  private focusOnboardingPrimary(): void {
    const testBtn = document.getElementById('btn-onboarding-test') as HTMLButtonElement | null;
    if (testBtn && !testBtn.classList.contains('hidden') && !testBtn.disabled && typeof testBtn.focus === 'function') {
      testBtn.focus();
      return;
    }
    const primary = document.getElementById('btn-onboarding-dismiss') as HTMLElement | null;
    if (primary && typeof primary.focus === 'function') {
      primary.focus();
    }
  }

  private restoreOnboardingFocus(): void {
    const opener = this.onboardingOpener;
    this.onboardingOpener = null;
    if (opener && typeof opener.isConnected !== 'undefined' && !opener.isConnected) {
      // The opener was removed while the dialog was open: fall back below.
    } else if (opener && typeof opener.focus === 'function') {
      opener.focus();
      return;
    }
    const fallback = document.getElementById('btn-refresh-media') as HTMLElement | null;
    if (fallback && typeof fallback.focus === 'function') {
      fallback.focus();
    }
  }

  /**
   * Mark everything in the popup except the dialog itself inert/aria-hidden so
   * Tab and the accessibility tree cannot reach background controls.
   */
  private setBackgroundInert(inert: boolean): void {
    const root = document.getElementById('popup-root');
    if (!root) return;
    const childNodes = (root as unknown as { children?: ArrayLike<Element> }).children;
    const targets: Element[] = childNodes
      ? Array.from(childNodes).filter((node) => node.id !== 'onboarding-modal')
      : [];
    if (targets.length === 0) {
      for (const id of ['media-section-header', 'tasks-summary-dock']) {
        const element = document.getElementById(id);
        if (element) targets.push(element);
      }
      const header = document.querySelector('.popup-header');
      if (header) targets.push(header);
    }
    for (const node of targets) {
      this.applyInert(node, inert);
    }
  }

  private applyInert(element: Element, inert: boolean): void {
    const el = element as Element & { removeAttribute?: (name: string) => void };
    if (inert) {
      el.setAttribute('inert', '');
      el.setAttribute('aria-hidden', 'true');
    } else if (typeof el.removeAttribute === 'function') {
      el.removeAttribute('inert');
      el.removeAttribute('aria-hidden');
    } else {
      el.setAttribute('inert', 'false');
      el.setAttribute('aria-hidden', 'false');
    }
  }

  private bindStaticEvents(): void {
    document.getElementById('btn-open-dashboard')?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/index.html') });
    });

    document.getElementById('btn-open-settings')?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('settings/index.html') });
    });

    document.getElementById('link-setup-companion')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.openCompanionSetup();
    });

    document.getElementById('link-setup-ffmpeg')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.openCompanionSetup();
    });

    document.getElementById('btn-refresh-media')?.addEventListener('click', () => {
      this.rescanMedia();
    });

    document.getElementById('btn-empty-rescan')?.addEventListener('click', () => {
      this.rescanMedia();
    });

    document.getElementById('dock-view-all')?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/index.html') });
    });

    document.getElementById('host-status-pill')?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('settings/index.html') });
    });

    document.getElementById('btn-popup-retry')?.addEventListener('click', () => {
      void this.retryLoad();
    });

    document.getElementById('btn-popup-error-dashboard')?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/index.html') });
    });

    const chkSelectAll = document.getElementById('chk-select-all') as HTMLInputElement | null;
    chkSelectAll?.addEventListener('change', () => {
      this.toggleSelectAll(Boolean(chkSelectAll.checked));
    });

    const btnDownloadAll = document.getElementById('btn-download-all');
    if (
      btnDownloadAll &&
      !(btnDownloadAll as unknown as { _hasDownloadAllListener?: boolean })._hasDownloadAllListener
    ) {
      (btnDownloadAll as unknown as { _hasDownloadAllListener?: boolean })._hasDownloadAllListener = true;
      btnDownloadAll.addEventListener('click', () => {
        this.downloadAll();
      });
    }

    document.addEventListener('keydown', (e: KeyboardEvent) => {
      const modal = document.getElementById('onboarding-modal');
      const isModalOpen = modal && !modal.classList.contains('hidden');

      if (isModalOpen) {
        if (e.key === 'Escape') {
          e.preventDefault?.();
          this.dismissOnboarding();
          return;
        }
        if (e.key === 'Tab') {
          const focusables =
            typeof modal.querySelectorAll === 'function'
              ? (Array.from(
                  modal.querySelectorAll<HTMLElement>(
                    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
                  ),
                ).filter(
                  (el) => !el.hasAttribute('disabled') && this.isElementVisibleInModal(el, modal),
                ) as HTMLElement[])
              : [];
          if (focusables.length > 0) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = typeof document !== 'undefined' ? document.activeElement : null;
            if (e.shiftKey) {
              if (active === first || (typeof modal.contains === 'function' && !modal.contains(active as Node))) {
                e.preventDefault?.();
                last?.focus?.();
              }
            } else {
              if (active === last || (typeof modal.contains === 'function' && !modal.contains(active as Node))) {
                e.preventDefault?.();
                first?.focus?.();
              }
            }
          }
        }
        return;
      }

      if ((e.key === 'r' || e.key === 'R') && (e.altKey || e.metaKey) && !e.ctrlKey) {
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const tag = activeEl?.tagName?.toLowerCase();
        if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') {
          e.preventDefault?.();
          const refreshBtn = document.getElementById('btn-refresh-media');
          if (typeof refreshBtn?.click === 'function') {
            refreshBtn.click();
          } else {
            this.rescanMedia();
          }
        }
      }
    });
  }

  private connectStreamingPort(): void {
    if (this.disposed || this.uiPort !== null) return;

    try {
      const port = chrome.runtime.connect({ name: 'viddock-ui' });
      this.uiPort = port;

      port.onMessage.addListener(
        (msg: {
          type: string;
          tasks?: DownloadTask[];
          task?: DownloadTask;
          taskId?: string;
          tabId?: number;
          item?: MediaItem;
          native?: NativeStatus;
        }) => {
          // Ignore late messages from a port that already disconnected.
          if (this.uiPort !== port) return;
          // Any message proves the port is healthy again: reset backoff.
          this.reconnectAttempt = 0;
          this.clearReconnectTimer();
          this.setReconnecting(false);

          if (msg.type === 'snapshot' && Array.isArray(msg.tasks) && this.state) {
            this.state.tasks = msg.tasks;
            if (msg.native) {
              this.state.native = msg.native;
              this.renderHostStatus(msg.native);
              this.renderMediaList();
            }
            this.renderTasksDock();
          } else if (msg.type === 'native.status' && msg.native) {
            if (this.state) {
              this.state.native = msg.native;
            }
            this.renderHostStatus(msg.native);
            if (this.state) {
              this.renderMediaList();
            }
          } else if (msg.type === 'task.update' && msg.task && this.state) {
            const idx = this.state.tasks.findIndex((t) => t.id === msg.task!.id);
            if (idx >= 0) {
              this.state.tasks[idx] = msg.task;
            } else {
              this.state.tasks.push(msg.task);
            }
            this.renderTasksDock();
          } else if (msg.type === 'task.remove' && msg.taskId && this.state) {
            this.state.tasks = this.state.tasks.filter((t) => t.id !== msg.taskId);
            this.renderTasksDock();
          } else if (msg.type === 'media.detected' && msg.item && this.state && msg.tabId === this.state.tabId) {
            const idx = this.state.items.findIndex((i) => i.id === msg.item!.id);
            if (idx >= 0) {
              this.state.items[idx] = msg.item;
            } else {
              this.state.items.push(msg.item);
            }
            this.renderMediaList();
          } else if (msg.type === 'media.cleared' && this.state && msg.tabId === this.state.tabId) {
            this.state.items = [];
            this.selectedItemIds.clear();
            this.unselectedItemIds.clear();
            this.renderMediaList();
          }
        },
      );
      port.onDisconnect.addListener(() => {
        if (this.uiPort !== port) return;
        this.uiPort = null;
        this.scheduleReconnect();
      });
    } catch {
      this.uiPort = null;
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    this.setReconnecting(true);
    const delay = computeReconnectDelay(this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 10);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) return;
      this.connectStreamingPort();
      // Re-hydrate the full snapshot so tasks/media/settings never freeze
      // after a service-worker suspension.
      void this.refreshState();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /**
   * The initial getState snapshot is a point-in-time reading, so a host crash
   * would otherwise leave the pill saying "Connected" forever. Poll the
   * lightweight nativeStatus endpoint while the popup document is open.
   */
  private startNativeStatusPolling(): void {
    if (this.disposed || this.nativeStatusTimer !== null) return;
    this.nativeStatusTimer = setInterval(() => {
      void this.pollNativeStatus();
    }, 2000);
  }

  private async pollNativeStatus(): Promise<void> {
    if (this.disposed || this.nativeStatusPollInFlight) return;
    this.nativeStatusPollInFlight = true;
    try {
      const res = await chrome.runtime.sendMessage<unknown, BgResponse<NativeStatus>>({
        type: 'nativeStatus',
      });
      if (this.disposed) return;
      if (res && res.ok && res.data) {
        if (this.state) this.state.native = res.data;
        this.renderHostStatus(res.data);
        if (this.state) this.renderMediaList();
      }
    } catch {
      // Keep the last known status; the next interval retries.
    } finally {
      this.nativeStatusPollInFlight = false;
    }
  }

  /** Schedule a one-off UI refresh and keep it cancellable on unload. */
  private scheduleTimer(callback: () => void, delay: number): void {
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      callback();
    }, delay);
    this.pendingTimers.add(timer);
  }

  private async refreshState(): Promise<void> {
    try {
      const response = await chrome.runtime.sendMessage<unknown, BgResponse<PopupState>>({
        type: 'getState',
      });
      if (response && response.ok && response.data) {
        this.state = response.data;
        this.stateError = null;
        this.setReconnecting(false);
        this.render();
      } else {
        this.stateError =
          response && !response.ok ? response.error : 'The background service did not return a state snapshot.';
      }
    } catch (error) {
      this.stateError = errorMessage(error);
    } finally {
      this.setLoading(false);
      this.updateStatusPanels();
    }
  }

  private async retryLoad(): Promise<void> {
    this.stateError = null;
    this.setLoading(true);
    this.updateStatusPanels();
    try {
      await this.refreshState();
    } finally {
      this.setLoading(false);
      this.updateStatusPanels();
    }
  }

  private setLoading(loading: boolean): void {
    this.loading = loading;
    document.getElementById('popup-loading')?.classList.toggle('hidden', !loading);
  }

  private setReconnecting(reconnecting: boolean): void {
    this.reconnecting = reconnecting;
    document.getElementById('popup-reconnect-status')?.classList.toggle('hidden', !reconnecting);
  }

  private updateStatusPanels(): void {
    const errorBanner = document.getElementById('popup-error-banner');
    const errorText = document.getElementById('popup-error-text');
    const fatal = this.stateError !== null && this.state === null;
    if (errorText) {
      errorText.textContent = this.stateError ?? '';
    }
    errorBanner?.classList.toggle('hidden', this.stateError === null || this.loading);
    this.setFatalErrorSurface(fatal);
    if (fatal) {
      this.renderUnavailableHostStatus();
    }
    document.getElementById('popup-loading')?.classList.toggle('hidden', !this.loading);
    document.getElementById('popup-reconnect-status')?.classList.toggle('hidden', !this.reconnecting);
  }

  /**
   * A failed backend load must render one coherent error surface: hide the
   * "Detected on this page 0" header and both the card list and empty state
   * instead of showing a contradictory blank body.
   */
  private setFatalErrorSurface(fatal: boolean): void {
    const section = document.getElementById('media-section-header');
    const list = document.getElementById('media-list');
    const empty = document.getElementById('empty-state');
    if (fatal) {
      section?.classList.add('hidden');
      list?.classList.add('hidden');
      empty?.classList.add('hidden');
    } else {
      section?.classList.remove('hidden');
      list?.classList.remove('hidden');
    }
  }

  /** Keep the pill honest when the background service cannot be reached. */
  private renderUnavailableHostStatus(): void {
    const pill = document.getElementById('host-status-pill');
    const label = document.getElementById('host-status-text');
    if (!pill || !label) return;
    pill.className = 'status-pill status-disconnected';
    label.textContent = 'Offline';
    pill.setAttribute('aria-label', 'Companion host: Offline. Background service unreachable. Click to open settings.');
    pill.title = 'VidDock background service unreachable. Retry the load or open Settings.';
    const live = document.getElementById('host-status-live');
    const announcement = 'Companion host status: Offline.';
    if (live && announcement !== this.lastHostAnnouncement) {
      live.textContent = announcement;
      this.lastHostAnnouncement = announcement;
    }
  }

  private async rescanMedia(): Promise<void> {
    if (!this.state) return;
    try {
      await chrome.runtime.sendMessage({
        type: 'refresh',
        tabId: this.state.tabId,
      });
      if (this.stateRefreshTimer !== null) {
        clearTimeout(this.stateRefreshTimer);
      }
      this.stateRefreshTimer = setTimeout(() => {
        this.stateRefreshTimer = null;
        void this.refreshState();
      }, 300);
    } catch {}
  }

  private render(): void {
    if (!this.state) return;
    this.renderHostStatus();
    this.renderMediaList();
    this.renderTasksDock();
  }

  renderHostStatus(nativeStatus?: NativeStatus): void {
    const native = nativeStatus || this.state?.native;
    if (!native) return;
    const pill = document.getElementById('host-status-pill');
    const label = document.getElementById('host-status-text');
    const warningBanner = document.getElementById('ffmpeg-warning-banner');
    const offlineBanner = document.getElementById('companion-offline-banner');
    const liveRegion = document.getElementById('host-status-live');
    if (!pill || !label) return;

    pill.className = 'status-pill';

    let visibleText = 'Connecting...';
    let accessibleName = 'Companion host: Connecting. Click to open settings.';
    let announcement = 'Companion host status: Connecting.';

    if (native.connected) {
      offlineBanner?.classList.add('hidden');
      if (!native.ffmpeg || !native.ffprobe) {
        pill.classList.add('status-warning');
        visibleText = 'FFmpeg Missing';
        accessibleName = 'Companion host: FFmpeg missing. Click to open settings.';
        announcement = 'Companion host status: FFmpeg missing. Stream remuxing is disabled.';
        pill.title =
          'Native Companion Connected, but FFmpeg is not installed.\nStream remuxing is disabled.\nClick to view setup in Settings.';
        if (warningBanner) {
          warningBanner.classList.remove('hidden');
          const text = warningBanner.querySelector('.banner-text');
          if (text) text.textContent = 'FFmpeg is missing. Stream remuxing requires the companion setup.';
        }
      } else {
        pill.classList.add('status-connected');
        visibleText = 'Connected';
        accessibleName = `Companion host: Connected (v${native.version || '1.0'}). Click to open settings.`;
        announcement = `Companion host status: Connected, version ${native.version || '1.0'}.`;
        pill.title = `Native Companion Connected\nFFmpeg: ${native.ffmpeg || 'detected'}\nPlatform: ${native.platform || 'macOS'}`;
        if (warningBanner) warningBanner.classList.add('hidden');
      }
    } else if (native.error) {
      pill.classList.add('status-disconnected');
      visibleText = 'Offline';
      accessibleName = 'Companion host: Offline. Click to open settings.';
      announcement = 'Companion host status: Offline.';
      pill.title = `Native Companion Disconnected: ${native.error}\nClick to view setup in Settings.`;
      if (warningBanner) warningBanner.classList.add('hidden');
      offlineBanner?.classList.remove('hidden');
    } else {
      pill.classList.add('status-connecting');
      pill.title = 'Checking native companion status...';
      if (warningBanner) warningBanner.classList.add('hidden');
      offlineBanner?.classList.remove('hidden');
    }

    label.textContent = visibleText;
    pill.setAttribute('aria-label', accessibleName);
    if (liveRegion && announcement !== this.lastHostAnnouncement) {
      liveRegion.textContent = announcement;
      this.lastHostAnnouncement = announcement;
    }

    const modal = document.getElementById('onboarding-modal');
    if (modal && !modal.classList.contains('hidden')) {
      this.renderOnboardingStatus(native);
    }
  }

  toggleSelectAll(selectAll: boolean): void {
    const downloadableIds = this.getDownloadableIds();
    if (selectAll) {
      this.allDeselected = false;
      this.unselectedItemIds.clear();
      for (const id of downloadableIds) {
        this.selectedItemIds.add(id);
      }
    } else {
      this.allDeselected = true;
      this.selectedItemIds.clear();
      for (const id of downloadableIds) {
        this.unselectedItemIds.add(id);
      }
    }
    const checkboxes = document.querySelectorAll<HTMLInputElement>('.media-select-checkbox');
    checkboxes.forEach((cb) => {
      cb.checked = selectAll;
    });
    this.updateBatchSelectionUI();
  }

  itemNeedsCompanion(item: MediaItem): boolean {
    if (this.state?.native === undefined || this.state.native.connected) {
      return false;
    }
    if (item.source === 'mediasite') {
      return true;
    }
    return item.kind !== 'direct' || !this.state.settings?.directViaChrome || Boolean(item.isLive);
  }

  getDownloadableIds(): string[] {
    if (!this.state?.items) return [];
    const ids: string[] = [];
    const mediasiteGroups = new Map<string, MediaItem[]>();
    for (const item of this.state.items) {
      if (item.source === 'mediasite' && item.groupId) {
        const g = mediasiteGroups.get(item.groupId) || [];
        g.push(item);
        mediasiteGroups.set(item.groupId, g);
      } else if (!item.unsupportedReason && !this.itemNeedsCompanion(item)) {
        ids.push(item.id);
      }
    }
    for (const [groupId, gItems] of mediasiteGroups.entries()) {
      if (!gItems.some((i) => i.unsupportedReason || this.itemNeedsCompanion(i))) {
        ids.push(groupId);
      }
    }
    return ids;
  }

  updateBatchSelectionUI(): void {
    const downloadableIds = this.getDownloadableIds();
    const btnDownloadAll = document.getElementById('btn-download-all') as HTMLButtonElement | null;
    const chkSelectAll = document.getElementById('chk-select-all') as HTMLInputElement | null;
    const selectAllContainer = document.getElementById('select-all-container');

    if (downloadableIds.length >= 2) {
      selectAllContainer?.classList.remove('hidden');
      btnDownloadAll?.classList.remove('hidden');
    } else {
      selectAllContainer?.classList.add('hidden');
      if (downloadableIds.length < 2) {
        btnDownloadAll?.classList.add('hidden');
      }
    }

    const selectedCount = Array.from(this.selectedItemIds).filter((id) => downloadableIds.includes(id)).length;

    if (chkSelectAll) {
      chkSelectAll.checked = downloadableIds.length > 0 && selectedCount === downloadableIds.length;
      chkSelectAll.indeterminate = selectedCount > 0 && selectedCount < downloadableIds.length;
    }

    if (btnDownloadAll) {
      if (this.isDownloadingAll) {
        btnDownloadAll.disabled = true;
        btnDownloadAll.textContent = 'Downloading...';
      } else if (selectedCount === 0) {
        btnDownloadAll.disabled = true;
        btnDownloadAll.textContent = 'Download Selected (0)';
      } else if (selectedCount === downloadableIds.length) {
        btnDownloadAll.disabled = false;
        btnDownloadAll.textContent = 'Download All';
      } else {
        btnDownloadAll.disabled = false;
        btnDownloadAll.textContent = `Download Selected (${selectedCount})`;
      }
    }
  }

  /**
   * Cheap deep signature of everything renderMediaList output depends on.
   * User selection state is deliberately excluded: those controls are updated
   * in place when the user interacts, so a re-render triggered by the same
   * media state must not rebuild (and blur) the list.
   */
  private mediaListSignature(): string {
    if (!this.state) return '';
    const settings = this.state.settings;
    const payload = {
      items: this.state.items,
      preferredQuality: settings?.preferredQuality,
      subtitleMode: settings?.subtitleMode,
      dualStreamLayout: settings?.dualStreamLayout,
      directViaChrome: settings?.directViaChrome,
      nativeConnected: this.state.native?.connected,
      activeLiveTaskIds: (this.state.tasks || [])
        .filter((task) => task.isLive && isActive(task.state))
        .map((task) => task.id),
    };
    try {
      return JSON.stringify(payload);
    } catch {
      // Never skip a render when the state cannot be hashed safely.
      return `unhashable:${Date.now()}`;
    }
  }

  /**
   * Capture the focused control (stable data-focus-key/data-focus-item pair)
   * before a list rebuild destroys it.
   */
  private captureFocusSnapshot(_root: HTMLElement): FocusSnapshot | null {
    if (typeof document === 'undefined') return null;
    const active = document.activeElement as (HTMLElement & { getAttribute?: (name: string) => string | null }) | null;
    if (!active) return null;
    const body = (document as Document & { body?: HTMLElement }).body;
    if (body && active === body) return null;
    const getAttr = active.getAttribute;
    if (typeof getAttr !== 'function') return null;
    const key = getAttr.call(active, FOCUS_KEY_ATTR);
    if (!key) return null;
    const itemId = getAttr.call(active, FOCUS_ITEM_ATTR) ?? '';
    return { key, itemId };
  }

  private captureScrollTop(root: HTMLElement): number | null {
    const container = (root as HTMLElement & { parentElement?: HTMLElement | null }).parentElement ?? null;
    return container && typeof container.scrollTop === 'number' ? container.scrollTop : null;
  }

  private restoreScrollTop(root: HTMLElement, scrollTop: number | null): void {
    if (scrollTop === null) return;
    const container = (root as HTMLElement & { parentElement?: HTMLElement | null }).parentElement ?? null;
    if (container && typeof container.scrollTop === 'number') {
      container.scrollTop = scrollTop;
    }
  }

  /** Restore focus only when it was actually lost to BODY. */
  private restoreFocusSnapshot(root: HTMLElement, snapshot: FocusSnapshot | null): void {
    if (!snapshot || typeof document === 'undefined') return;
    const active = document.activeElement as HTMLElement | null;
    const body = (document as Document & { body?: HTMLElement }).body;
    const focusIsIdle = !active || (body ? active === body : false);
    if (!focusIsIdle) return;
    const candidates = root.querySelectorAll<HTMLElement>(`[${FOCUS_KEY_ATTR}]`);
    for (const el of Array.from(candidates)) {
      if (el.getAttribute(FOCUS_KEY_ATTR) !== snapshot.key) continue;
      if (snapshot.itemId && el.getAttribute(FOCUS_ITEM_ATTR) !== snapshot.itemId) continue;
      if (typeof el.focus === 'function') {
        el.focus();
      }
      return;
    }
  }

  private renderMediaList(force = false): void {
    if (!this.state) return;
    const mediaList = document.getElementById('media-list');
    const emptyState = document.getElementById('empty-state');
    const countBadge = document.getElementById('media-count');
    const btnDownloadAll = document.getElementById('btn-download-all') as HTMLButtonElement | null;
    if (!mediaList || !emptyState) return;

    const signature = this.mediaListSignature();
    if (!force && signature === this.lastMediaRenderSignature) {
      // Identical state: keep the existing DOM (and keyboard focus) untouched.
      this.updateBatchSelectionUI();
      return;
    }
    this.lastMediaRenderSignature = signature;
    const focusSnapshot = this.captureFocusSnapshot(mediaList);
    const scrollTop = this.captureScrollTop(mediaList);

    const items = this.state.items || [];
    if (items.length === 0) {
      if (countBadge) countBadge.textContent = '0';
      mediaList.innerHTML = '';
      emptyState.classList.remove('hidden');
      if (btnDownloadAll) btnDownloadAll.classList.add('hidden');
      document.getElementById('select-all-container')?.classList.add('hidden');
      this.restoreScrollTop(mediaList, scrollTop);
      this.restoreFocusSnapshot(mediaList, focusSnapshot);
      return;
    }

    emptyState.classList.add('hidden');
    mediaList.innerHTML = '';

    // Group Mediasite items with groupId into a unified presentation card
    const mediasiteGroups = new Map<string, MediaItem[]>();
    const otherItems: MediaItem[] = [];

    for (const item of items) {
      if (item.source === 'mediasite' && item.groupId) {
        const group = mediasiteGroups.get(item.groupId) || [];
        group.push(item);
        mediasiteGroups.set(item.groupId, group);
      } else {
        otherItems.push(item);
      }
    }

    const totalCards = mediasiteGroups.size + otherItems.length;
    if (countBadge) {
      countBadge.textContent = String(totalCards);
    }
    // With exactly one downloadable item the per-card "Download Video" button is
    // the primary action; batch selection controls only add clutter.
    const showSelection = totalCards > 1;

    const downloadableIds = this.getDownloadableIds();
    for (const id of downloadableIds) {
      if (this.allDeselected) {
        this.unselectedItemIds.add(id);
      } else if (!this.unselectedItemIds.has(id)) {
        this.selectedItemIds.add(id);
      }
    }
    for (const id of Array.from(this.selectedItemIds)) {
      if (!downloadableIds.includes(id)) {
        this.selectedItemIds.delete(id);
      }
    }

    if (btnDownloadAll) {
      if (!(btnDownloadAll as unknown as { _hasDownloadAllListener?: boolean })._hasDownloadAllListener) {
        (btnDownloadAll as unknown as { _hasDownloadAllListener?: boolean })._hasDownloadAllListener = true;
        btnDownloadAll.addEventListener('click', () => {
          this.downloadAll();
        });
      }
    }

    for (const [groupId, groupItems] of mediasiteGroups.entries()) {
      const card = this.createMediasitePresentationCard(groupId, groupItems, showSelection);
      mediaList.appendChild(card);
    }

    for (const item of otherItems) {
      const card = this.createMediaCard(item, showSelection);
      mediaList.appendChild(card);
    }

    this.updateBatchSelectionUI();
    this.restoreScrollTop(mediaList, scrollTop);
    this.restoreFocusSnapshot(mediaList, focusSnapshot);
  }

  /**
   * Poster thumbnails are attacker-influenced (page metadata). Only absolute
   * http(s) URLs are ever assigned to img.src; anything else renders the
   * inline-SVG fallback. referrerPolicy/loading/decoding limit privacy and
   * decode cost.
   */
  private createPosterThumbnail(rawUrl: string, alt: string, context: PosterUrlContext): HTMLElement {
    const container = document.createElement('div');
    container.className = 'media-thumbnail-container';
    const safeUrl = sanitizePosterUrl(rawUrl, context);
    if (!safeUrl) {
      container.appendChild(this.createThumbnailFallback());
      return container;
    }
    const img = document.createElement('img');
    img.className = 'media-thumbnail';
    img.width = 72;
    img.height = 44;
    img.alt = alt;
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.onerror = () => {
      img.replaceWith(this.createThumbnailFallback());
    };
    img.src = safeUrl;
    container.appendChild(img);
    return container;
  }

  private createThumbnailFallback(): HTMLElement {
    const fallback = document.createElement('div');
    fallback.className = 'media-thumbnail-fallback';
    fallback.setAttribute('aria-hidden', 'true');
    fallback.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="4"/><polygon points="10 9 16 12 10 15 10 9" fill="currentColor" fill-opacity="0.3"/></svg>`;
    return fallback;
  }

  private markSegmentedSelection(container: HTMLElement, active: HTMLElement): void {
    const buttons = container.querySelectorAll<HTMLElement>('.segment-btn');
    for (const button of Array.from(buttons)) {
      const isActive = button === active;
      button.classList.toggle('active', isActive);
      button.setAttribute('aria-checked', isActive ? 'true' : 'false');
    }
  }

  private createMediaCard(item: MediaItem, showSelection = true): HTMLElement {
    const card = document.createElement('div');
    card.className = 'media-card';
    card.setAttribute('data-item-id', item.id);

    // Top Row: Checkbox, Stream Badge, Live Indicator, Duration
    const topRow = document.createElement('div');
    topRow.className = 'media-card-top';

    const topLeft = document.createElement('div');
    topLeft.className = 'media-top-left';

    if (showSelection && !item.unsupportedReason && !this.itemNeedsCompanion(item)) {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'media-select-checkbox';
      checkbox.setAttribute('aria-label', `Select ${item.title} for download`);
      checkbox.setAttribute(FOCUS_KEY_ATTR, 'media-checkbox');
      checkbox.setAttribute(FOCUS_ITEM_ATTR, item.id);
      checkbox.checked = this.selectedItemIds.has(item.id);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          this.unselectedItemIds.delete(item.id);
          this.selectedItemIds.add(item.id);
          this.allDeselected = false;
        } else {
          this.unselectedItemIds.add(item.id);
          this.selectedItemIds.delete(item.id);
          if (this.selectedItemIds.size === 0) {
            this.allDeselected = true;
          }
        }
        this.updateBatchSelectionUI();
      });
      topLeft.appendChild(checkbox);
    }

    const badge = document.createElement('span');
    badge.className = `badge-stream badge-${item.kind === 'hls' ? 'hls' : item.kind === 'dash' ? 'dash' : item.source === 'mediasite' ? 'mediasite' : 'direct'}`;
    badge.textContent = item.source === 'mediasite' ? 'Mediasite' : item.kind.toUpperCase();
    topLeft.appendChild(badge);

    if (item.isLive) {
      const liveBadge = document.createElement('span');
      liveBadge.className = 'badge-live';
      liveBadge.innerHTML = `<span class="live-dot"></span>LIVE`;
      topLeft.appendChild(liveBadge);
    }
    topRow.appendChild(topLeft);

    if (item.durationSec) {
      const duration = document.createElement('span');
      duration.className = 'media-duration';
      duration.textContent = formatDuration(item.durationSec);
      topRow.appendChild(duration);
    }
    card.appendChild(topRow);

    // Body Row: Video Poster Thumbnail (if present) and Title
    const posterUrl = (item as unknown as { posterUrl?: string }).posterUrl || item.thumbnail;
    const title = document.createElement('h3');
    title.className = 'media-title';
    title.textContent = item.title;
    title.title = item.title;

    if (posterUrl) {
      const bodyRow = document.createElement('div');
      bodyRow.className = 'media-body-row';
      bodyRow.appendChild(
        this.createPosterThumbnail(posterUrl, `Thumbnail for ${item.title}`, {
          pageUrl: item.pageUrl,
          mediaUrl: item.url,
        }),
      );

      const contentCol = document.createElement('div');
      contentCol.className = 'media-body-content';
      contentCol.appendChild(title);
      bodyRow.appendChild(contentCol);

      card.appendChild(bodyRow);
    } else {
      card.appendChild(title);
    }

    // Quality Selector Dropdown
    const controlsRow = document.createElement('div');
    controlsRow.className = 'media-controls-row';

    const selectWrapper = document.createElement('div');
    selectWrapper.className = 'select-wrapper';

    const select = document.createElement('select');
    select.className = 'select-apple';
    select.setAttribute('aria-label', `Select quality for ${item.title}`);

    const qualities = item.qualities && item.qualities.length > 0 ? item.qualities : [{ id: 'q0', label: 'Default' }];

    const preferredQuality = selectPreferredQuality(
      item.qualities ?? [],
      this.state?.settings?.preferredQuality ?? 'best',
    );

    // Audio extraction is only meaningful when a separate audio rendition
    // exists, or when the item itself is already audio-only.
    const canOfferAudioOnly =
      !item.isLive &&
      (item as unknown as { type?: string }).type !== 'audio' &&
      (item.audioTracks.length > 0 || !item.hasVideo);

    const rememberedQuality = this.selectedQualities.get(item.id);
    const selectedQ =
      rememberedQuality !== undefined &&
      (qualities.some((quality) => quality.id === rememberedQuality) ||
        (rememberedQuality === 'audio-only' && canOfferAudioOnly))
        ? rememberedQuality
        : preferredQuality?.id || qualities[0]?.id || 'q0';

    for (const q of qualities) {
      const opt = document.createElement('option');
      opt.value = q.id;
      opt.textContent = q.label;
      if (q.id === selectedQ) opt.selected = true;
      select.appendChild(opt);
    }

    if (canOfferAudioOnly) {
      const audioOpt = document.createElement('option');
      audioOpt.value = 'audio-only';
      audioOpt.textContent = 'Audio Only (M4A)';
      if (selectedQ === 'audio-only') audioOpt.selected = true;
      select.appendChild(audioOpt);
    }

    select.addEventListener('change', () => {
      this.selectedQualities.set(item.id, select.value);
    });
    select.setAttribute(FOCUS_KEY_ATTR, 'quality');
    select.setAttribute(FOCUS_ITEM_ATTR, item.id);

    const chevron = document.createElement('span');
    chevron.className = 'select-chevron';
    chevron.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>`;

    selectWrapper.appendChild(select);
    selectWrapper.appendChild(chevron);
    // A single-choice quality control is noise: hide it and keep the implicit
    // preference. (It stays in the DOM so existing harness/controller lookups
    // and the audio-only edge case keep working.)
    if (qualities.length <= 1 && !canOfferAudioOnly) {
      selectWrapper.classList.add('hidden');
    }
    controlsRow.appendChild(selectWrapper);

    let subtitleControlAdded = false;

    // Subtitle Track Selection
    if (item.subtitles && item.subtitles.length > 0) {
      subtitleControlAdded = true;
      const subWrapper = document.createElement('div');
      subWrapper.className = 'select-wrapper subtitle-wrapper';

      const subSelect = document.createElement('select');
      subSelect.className = 'select-apple subtitle-select';
      subSelect.setAttribute('aria-label', `Subtitles for ${item.title}`);

      const optAll = document.createElement('option');
      optAll.value = 'all';
      optAll.textContent = 'All Subtitles';
      subSelect.appendChild(optAll);

      const optNone = document.createElement('option');
      optNone.value = 'none';
      optNone.textContent = 'No Subtitles';
      subSelect.appendChild(optNone);

      const currentSub =
        this.selectedSubtitles.get(item.id) || defaultSubtitleSelection(this.state?.settings?.subtitleMode);

      for (const sub of item.subtitles) {
        const optSub = document.createElement('option');
        optSub.value = sub.id;
        optSub.textContent = sub.label || sub.language || sub.id;
        if (sub.id === currentSub) optSub.selected = true;
        subSelect.appendChild(optSub);
      }

      if (currentSub === 'all') optAll.selected = true;
      else if (currentSub === 'none') optNone.selected = true;

      subSelect.addEventListener('change', () => {
        this.selectedSubtitles.set(item.id, subSelect.value);
      });
      subSelect.setAttribute(FOCUS_KEY_ATTR, 'subtitle');
      subSelect.setAttribute(FOCUS_ITEM_ATTR, item.id);

      const subChevron = document.createElement('span');
      subChevron.className = 'select-chevron';
      subChevron.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>`;

      subWrapper.appendChild(subSelect);
      subWrapper.appendChild(subChevron);
      controlsRow.appendChild(subWrapper);
    }

    if (!subtitleControlAdded && selectWrapper.classList.contains('hidden')) {
      controlsRow.classList.add('hidden');
    }
    card.appendChild(controlsRow);

    // Mediasite Layout Selector if applicable
    if (item.source === 'mediasite' || item.groupId) {
      const layoutGroup = document.createElement('div');
      layoutGroup.className = 'mediasite-layout-group';

      const layoutLabel = document.createElement('span');
      layoutLabel.className = 'mediasite-layout-label';
      layoutLabel.textContent = 'Dual-Stream Layout:';
      layoutGroup.appendChild(layoutLabel);

      const segmented = document.createElement('div');
      segmented.className = 'segmented-control';
      segmented.setAttribute('role', 'radiogroup');
      segmented.setAttribute('aria-label', `Dual-stream layout for ${item.title}`);

      const layouts: { id: DualStreamLayout; label: string }[] = [
        { id: 'side-by-side', label: 'Side-by-Side' },
        { id: 'pip', label: 'PiP' },
        { id: 'multi-track', label: 'Tracks' },
        { id: 'separate', label: 'Separate' },
      ];

      const layoutKey = item.groupId || item.id;
      const currentLayout =
        this.selectedLayouts.get(layoutKey) || this.state?.settings?.dualStreamLayout || item.layout || 'side-by-side';

      layouts.forEach((l) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `segment-btn ${l.id === currentLayout ? 'active' : ''}`;
        btn.textContent = l.label;
        btn.setAttribute('role', 'radio');
        btn.setAttribute('data-layout', l.id);
        btn.setAttribute('aria-checked', l.id === currentLayout ? 'true' : 'false');
        btn.setAttribute(FOCUS_KEY_ATTR, `layout-${l.id}`);
        btn.setAttribute(FOCUS_ITEM_ATTR, layoutKey);
        btn.addEventListener('click', () => {
          this.selectedLayouts.set(layoutKey, l.id);
          this.markSegmentedSelection(segmented, btn);
        });
        segmented.appendChild(btn);
      });

      layoutGroup.appendChild(segmented);
      card.appendChild(layoutGroup);
    }

    // Live Stream Controls if applicable
    if (item.isLive) {
      const liveGroup = document.createElement('div');
      liveGroup.className = 'live-mode-group';

      const liveLabel = document.createElement('span');
      liveLabel.className = 'live-mode-label';
      liveLabel.textContent = 'Capture Mode:';
      liveGroup.appendChild(liveLabel);

      const segmented = document.createElement('div');
      segmented.className = 'segmented-control live-mode-control';
      segmented.setAttribute('role', 'radiogroup');
      segmented.setAttribute('aria-label', `Capture mode for ${item.title}`);

      const modes: { id: LiveMode; label: string }[] = [
        { id: 'dvr', label: 'DVR Window' },
        { id: 'duration', label: 'Fixed Duration' },
        { id: 'until_stopped', label: 'Until Stopped' },
      ];

      const currentMode = this.selectedLiveModes.get(item.id) || 'dvr';

      const durPicker = document.createElement('div');
      durPicker.className = `live-duration-picker ${currentMode === 'duration' ? '' : 'hidden'}`;

      const durLabel = document.createElement('span');
      durLabel.className = 'live-duration-label';
      durLabel.textContent = 'Duration:';
      durPicker.appendChild(durLabel);

      const durSelectWrapper = document.createElement('div');
      durSelectWrapper.className = 'select-wrapper';

      const durSelect = document.createElement('select');
      durSelect.className = 'select-apple select-duration';
      durSelect.setAttribute('aria-label', `Select live capture duration for ${item.title}`);

      const durations = [
        { seconds: 300, label: '5 minutes' },
        { seconds: 900, label: '15 minutes' },
        { seconds: 1800, label: '30 minutes' },
        { seconds: 3600, label: '60 minutes' },
      ];

      const currentDuration = this.selectedLiveDurations.get(item.id) || 900;

      for (const d of durations) {
        const opt = document.createElement('option');
        opt.value = String(d.seconds);
        opt.textContent = d.label;
        if (d.seconds === currentDuration) opt.selected = true;
        durSelect.appendChild(opt);
      }

      durSelect.addEventListener('change', () => {
        this.selectedLiveDurations.set(item.id, Number(durSelect.value));
      });
      durSelect.setAttribute(FOCUS_KEY_ATTR, 'duration');
      durSelect.setAttribute(FOCUS_ITEM_ATTR, item.id);

      const chevron = document.createElement('span');
      chevron.className = 'select-chevron';
      chevron.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>`;

      durSelectWrapper.appendChild(durSelect);
      durSelectWrapper.appendChild(chevron);
      durPicker.appendChild(durSelectWrapper);

      modes.forEach((m) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `segment-btn ${m.id === currentMode ? 'active' : ''}`;
        btn.textContent = m.label;
        btn.setAttribute('data-mode', m.id);
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', m.id === currentMode ? 'true' : 'false');
        btn.setAttribute(FOCUS_KEY_ATTR, `live-mode-${m.id}`);
        btn.setAttribute(FOCUS_ITEM_ATTR, item.id);
        btn.addEventListener('click', () => {
          this.selectedLiveModes.set(item.id, m.id);
          this.markSegmentedSelection(segmented, btn);
          if (m.id === 'duration') {
            durPicker.classList.remove('hidden');
          } else {
            durPicker.classList.add('hidden');
          }
        });
        segmented.appendChild(btn);
      });

      liveGroup.appendChild(segmented);
      liveGroup.appendChild(durPicker);
      card.appendChild(liveGroup);
    }

    // Active Live Task: Render Stop & Save button
    const activeLiveTask = item.isLive
      ? this.state?.tasks.find(
          (t) =>
            (t.sourceUrl === item.url || t.request?.tracks?.some((tr) => tr.url === item.url)) && isActive(t.state),
        )
      : undefined;

    if (activeLiveTask) {
      const btnStop = document.createElement('button');
      btnStop.type = 'button';
      btnStop.className = 'btn-primary btn-stop btn-stop-live';
      btnStop.style.width = '100%';
      btnStop.textContent = 'Stop & Save';
      btnStop.setAttribute('aria-label', `Stop and save recording for ${item.title}`);
      btnStop.setAttribute(FOCUS_KEY_ATTR, 'stop-live');
      btnStop.setAttribute(FOCUS_ITEM_ATTR, item.id);
      btnStop.addEventListener('click', async () => {
        btnStop.disabled = true;
        btnStop.textContent = 'Stopping...';
        await chrome.runtime.sendMessage({
          type: 'taskAction',
          taskId: activeLiveTask.id,
          action: 'stop',
        });
        this.scheduleTimer(() => {
          void this.refreshState();
        }, 500);
      });
      card.appendChild(btnStop);
      return card;
    }

    // Download / Record Button
    const btnDownload = document.createElement('button');
    btnDownload.type = 'button';
    btnDownload.className = 'btn-primary';
    btnDownload.style.width = '100%';

    const needsCompanion = this.itemNeedsCompanion(item);
    if (item.unsupportedReason) {
      btnDownload.disabled = true;
      btnDownload.style.opacity = '0.6';
      btnDownload.textContent = item.unsupportedReason;
    } else if (needsCompanion) {
      btnDownload.textContent = 'Install companion to download';
      btnDownload.setAttribute('aria-label', 'Install VidDock companion in Settings');
      btnDownload.addEventListener('click', () => {
        this.openCompanionSetup();
      });
    } else {
      btnDownload.innerHTML = item.isLive
        ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="6" fill="currentColor"/></svg> Record Live Stream`
        : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg> Download Video`;
      btnDownload.setAttribute(
        'aria-label',
        item.isLive ? `Record live stream: ${item.title}` : `Download: ${item.title}`,
      );
      btnDownload.setAttribute(FOCUS_KEY_ATTR, 'download');
      btnDownload.setAttribute(FOCUS_ITEM_ATTR, item.id);

      btnDownload.addEventListener('click', async () => {
        await this.downloadMediaItem(item, card);
        this.scheduleTimer(() => {
          void this.refreshState();
        }, 500);
      });
    }

    card.appendChild(btnDownload);
    return card;
  }

  private createMediasitePresentationCard(groupId: string, items: MediaItem[], showSelection = true): HTMLElement {
    const card = document.createElement('div');
    card.className = 'media-card mediasite-card';
    card.setAttribute('data-item-id', groupId);
    card.setAttribute('data-presentation-id', groupId);

    // Top Row: Checkbox, Stream Badge and Duration
    const topRow = document.createElement('div');
    topRow.className = 'media-card-top';

    const topLeft = document.createElement('div');
    topLeft.className = 'media-top-left';

    const isUnsupported = items.some((i) => i.unsupportedReason);
    const groupNeedsCompanion = items.some((i) => this.itemNeedsCompanion(i));
    if (showSelection && !isUnsupported && !groupNeedsCompanion) {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'media-select-checkbox';
      checkbox.setAttribute('aria-label', `Select ${groupId} presentation for download`);
      checkbox.setAttribute(FOCUS_KEY_ATTR, 'media-checkbox');
      checkbox.setAttribute(FOCUS_ITEM_ATTR, groupId);
      checkbox.checked = this.selectedItemIds.has(groupId);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          this.unselectedItemIds.delete(groupId);
          this.selectedItemIds.add(groupId);
          this.allDeselected = false;
        } else {
          this.unselectedItemIds.add(groupId);
          this.selectedItemIds.delete(groupId);
          if (this.selectedItemIds.size === 0) {
            this.allDeselected = true;
          }
        }
        this.updateBatchSelectionUI();
      });
      topLeft.appendChild(checkbox);
    }

    const badge = document.createElement('span');
    badge.className = 'badge-stream badge-mediasite';
    badge.textContent = 'Mediasite';
    topLeft.appendChild(badge);
    topRow.appendChild(topLeft);

    const maxDuration = Math.max(...items.map((i) => i.durationSec || 0));
    if (maxDuration > 0) {
      const duration = document.createElement('span');
      duration.className = 'media-duration';
      duration.textContent = formatDuration(maxDuration);
      topRow.appendChild(duration);
    }
    card.appendChild(topRow);

    // Presentation Title
    const primaryItem = items.find((i) => i.hasVideo) || items[0]!;
    const titleText =
      primaryItem.title.replace(/ - (Primary video|Secondary video|Slides|Audio|Presentation video).*$/i, '').trim() ||
      primaryItem.title;

    const posterUrl =
      (primaryItem as unknown as { posterUrl?: string }).posterUrl ||
      primaryItem.thumbnail ||
      items.find((i) => (i as unknown as { posterUrl?: string }).posterUrl || i.thumbnail)?.thumbnail;

    const title = document.createElement('h3');
    title.className = 'media-title';
    title.textContent = titleText;
    title.title = titleText;

    if (posterUrl) {
      const bodyRow = document.createElement('div');
      bodyRow.className = 'media-body-row';
      bodyRow.appendChild(
        this.createPosterThumbnail(posterUrl, `Thumbnail for ${titleText}`, {
          pageUrl: primaryItem.pageUrl,
          mediaUrl: primaryItem.url,
        }),
      );

      const contentCol = document.createElement('div');
      contentCol.className = 'media-body-content';
      contentCol.appendChild(title);
      bodyRow.appendChild(contentCol);

      card.appendChild(bodyRow);
    } else {
      card.appendChild(title);
    }

    // Detected Feeds Row
    const feedsRow = document.createElement('div');
    feedsRow.className = 'mediasite-feeds-row';

    const feedsLabel = document.createElement('span');
    feedsLabel.className = 'feeds-label';
    feedsLabel.textContent = 'Detected Feeds:';
    feedsRow.appendChild(feedsLabel);

    const feedsList = document.createElement('div');
    feedsList.className = 'feeds-chips';
    for (const feed of items) {
      const chip = document.createElement('span');
      chip.className = 'feed-chip';
      chip.textContent = feed.trackLabel || (feed.hasVideo ? 'Video' : 'Audio');
      feedsList.appendChild(chip);
    }
    feedsRow.appendChild(feedsList);
    card.appendChild(feedsRow);

    // Quality Selector Dropdown
    const controlsRow = document.createElement('div');
    controlsRow.className = 'media-controls-row';

    const selectWrapper = document.createElement('div');
    selectWrapper.className = 'select-wrapper';

    const select = document.createElement('select');
    select.className = 'select-apple';
    select.setAttribute('aria-label', `Select quality for ${titleText}`);

    const qualities =
      primaryItem.qualities && primaryItem.qualities.length > 0
        ? primaryItem.qualities
        : [{ id: 'q0', label: 'Default' }];

    const preferredQuality = selectPreferredQuality(
      primaryItem.qualities ?? [],
      this.state?.settings?.preferredQuality ?? 'best',
    );
    const selectedQ = this.selectedQualities.get(groupId) || preferredQuality?.id || qualities[0]?.id || 'q0';

    for (const q of qualities) {
      const opt = document.createElement('option');
      opt.value = q.id;
      opt.textContent = q.label;
      if (q.id === selectedQ) opt.selected = true;
      select.appendChild(opt);
    }

    select.addEventListener('change', () => {
      this.selectedQualities.set(groupId, select.value);
    });
    select.setAttribute(FOCUS_KEY_ATTR, 'quality');
    select.setAttribute(FOCUS_ITEM_ATTR, groupId);

    const chevron = document.createElement('span');
    chevron.className = 'select-chevron';
    chevron.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>`;

    selectWrapper.appendChild(select);
    selectWrapper.appendChild(chevron);
    if (qualities.length <= 1) {
      selectWrapper.classList.add('hidden');
    }
    controlsRow.appendChild(selectWrapper);

    // Subtitle selection for the presentation group (shared by all feeds).
    if (primaryItem.subtitles && primaryItem.subtitles.length > 0) {
      const subWrapper = document.createElement('div');
      subWrapper.className = 'select-wrapper subtitle-wrapper';

      const subSelect = document.createElement('select');
      subSelect.className = 'select-apple subtitle-select';
      subSelect.setAttribute('aria-label', `Subtitles for ${titleText}`);

      const optAll = document.createElement('option');
      optAll.value = 'all';
      optAll.textContent = 'All Subtitles';
      subSelect.appendChild(optAll);

      const optNone = document.createElement('option');
      optNone.value = 'none';
      optNone.textContent = 'No Subtitles';
      subSelect.appendChild(optNone);

      const currentSub =
        this.selectedSubtitles.get(groupId) || defaultSubtitleSelection(this.state?.settings?.subtitleMode);

      for (const sub of primaryItem.subtitles) {
        const optSub = document.createElement('option');
        optSub.value = sub.id;
        optSub.textContent = sub.label || sub.language || sub.id;
        if (sub.id === currentSub) optSub.selected = true;
        subSelect.appendChild(optSub);
      }

      if (currentSub === 'all') optAll.selected = true;
      else if (currentSub === 'none') optNone.selected = true;

      subSelect.addEventListener('change', () => {
        this.selectedSubtitles.set(groupId, subSelect.value);
      });
      subSelect.setAttribute(FOCUS_KEY_ATTR, 'subtitle');
      subSelect.setAttribute(FOCUS_ITEM_ATTR, groupId);

      const subChevron = document.createElement('span');
      subChevron.className = 'select-chevron';
      subChevron.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 12 15 18 9"/></svg>`;

      subWrapper.appendChild(subSelect);
      subWrapper.appendChild(subChevron);
      controlsRow.appendChild(subWrapper);
    }

    card.appendChild(controlsRow);

    // Segmented Layout Control
    const layoutGroup = document.createElement('div');
    layoutGroup.className = 'mediasite-layout-group';

    const layoutLabel = document.createElement('span');
    layoutLabel.className = 'mediasite-layout-label';
    layoutLabel.textContent = 'Dual-Stream Layout:';
    layoutGroup.appendChild(layoutLabel);

    const segmented = document.createElement('div');
    segmented.className = 'segmented-control';
    segmented.setAttribute('role', 'radiogroup');
    segmented.setAttribute('aria-label', `Dual-stream layout for ${titleText}`);

    const layouts: { id: DualStreamLayout; label: string }[] = [
      { id: 'side-by-side', label: 'Side-by-Side' },
      { id: 'pip', label: 'PiP' },
      { id: 'multi-track', label: 'Tracks' },
      { id: 'separate', label: 'Separate' },
    ];

    const currentLayout =
      this.selectedLayouts.get(groupId) ||
      this.state?.settings?.dualStreamLayout ||
      primaryItem.layout ||
      'side-by-side';

    layouts.forEach((l) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `segment-btn ${l.id === currentLayout ? 'active' : ''}`;
      btn.textContent = l.label;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('data-layout', l.id);
      btn.setAttribute('aria-checked', l.id === currentLayout ? 'true' : 'false');
      btn.setAttribute(FOCUS_KEY_ATTR, `layout-${l.id}`);
      btn.setAttribute(FOCUS_ITEM_ATTR, groupId);
      btn.addEventListener('click', () => {
        this.selectedLayouts.set(groupId, l.id);
        this.markSegmentedSelection(segmented, btn);
      });
      segmented.appendChild(btn);
    });

    layoutGroup.appendChild(segmented);
    card.appendChild(layoutGroup);

    // Download Button
    const btnDownload = document.createElement('button');
    btnDownload.type = 'button';
    btnDownload.className = 'btn-primary';
    btnDownload.style.width = '100%';

    const unsupported = items.find((i) => i.unsupportedReason)?.unsupportedReason;
    const needsCompanion = items.some((i) => this.itemNeedsCompanion(i));
    if (unsupported) {
      btnDownload.disabled = true;
      btnDownload.style.opacity = '0.6';
      btnDownload.textContent = unsupported;
    } else if (needsCompanion) {
      btnDownload.textContent = 'Install companion to download';
      btnDownload.setAttribute('aria-label', 'Install VidDock companion in Settings');
      btnDownload.addEventListener('click', () => {
        this.openCompanionSetup();
      });
    } else {
      btnDownload.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg> Download Presentation`;
      btnDownload.setAttribute('aria-label', `Download presentation: ${titleText}`);
      btnDownload.setAttribute(FOCUS_KEY_ATTR, 'download');
      btnDownload.setAttribute(FOCUS_ITEM_ATTR, groupId);
      btnDownload.addEventListener('click', async () => {
        await this.downloadMediasiteGroup(groupId, items, card);
        this.scheduleTimer(() => {
          void this.refreshState();
        }, 500);
      });
    }

    card.appendChild(btnDownload);
    return card;
  }

  /** Cheap signature of everything the task dock output depends on. */
  private dockSignature(): string {
    const tasks = this.state?.tasks ?? [];
    try {
      return JSON.stringify(tasks);
    } catch {
      return `unhashable:${Date.now()}`;
    }
  }

  private isActiveElement(element: Element | null): boolean {
    return Boolean(element) && typeof document !== 'undefined' && document.activeElement === element;
  }

  private renderTasksDock(force = false): void {
    if (!this.state) return;
    const dock = document.getElementById('tasks-summary-dock');
    const taskCountEl = document.getElementById('dock-task-count');
    const speedEl = document.getElementById('dock-task-speed');
    const progressFill = document.getElementById('dock-progress-fill');
    if (!dock || !taskCountEl || !speedEl || !progressFill) return;

    const signature = this.dockSignature();
    if (!force && signature === this.lastDockSignature) return;
    this.lastDockSignature = signature;

    const detailEl = document.getElementById('dock-task-detail');
    const progressTrack = dock.querySelector('.progress-track') as HTMLElement | null;
    const activeTasks = this.state.tasks.filter((t) => isActive(t.state));
    const queuedTasks = this.state.tasks.filter((t) => t.state === 'queued');
    const failedTasks = this.state.tasks.filter((t) => t.state === 'failed');

    if (activeTasks.length === 0 && queuedTasks.length === 0 && failedTasks.length === 0) {
      dock.classList.add('hidden');
      const stopBtn = dock.querySelector('.dock-stop-btn') as HTMLButtonElement | null;
      if (stopBtn) {
        if (this.isActiveElement(stopBtn)) {
          (document.getElementById('dock-view-all') as HTMLElement | null)?.focus?.();
        }
        stopBtn.remove();
      }
      return;
    }

    dock.classList.remove('hidden');
    dock.title = '';
    detailEl?.classList.add('hidden');
    if (detailEl) detailEl.textContent = '';

    if (progressTrack) {
      progressTrack.setAttribute('role', 'progressbar');
      progressTrack.setAttribute('aria-valuemin', '0');
      progressTrack.setAttribute('aria-valuemax', '100');
      progressTrack.setAttribute('aria-label', 'Overall download progress');
      progressTrack.classList.remove('indeterminate');
    }

    const activeLiveTask = activeTasks.find((t) => t.isLive);
    let dockStopBtn = dock.querySelector('.dock-stop-btn') as HTMLButtonElement | null;
    if (activeLiveTask) {
      if (!dockStopBtn) {
        dockStopBtn = document.createElement('button');
        dockStopBtn.className = 'btn-secondary btn-sm dock-stop-btn btn-stop-live';
        dockStopBtn.textContent = 'Stop & Save';
        dockStopBtn.setAttribute('aria-label', `Stop and save live recording: ${activeLiveTask.title}`);
        dockStopBtn.addEventListener('click', async () => {
          dockStopBtn!.disabled = true;
          dockStopBtn!.textContent = 'Stopping...';
          await chrome.runtime.sendMessage({
            type: 'taskAction',
            taskId: activeLiveTask.id,
            action: 'stop',
          });
          this.scheduleTimer(() => {
            void this.refreshState();
          }, 500);
        });
        const dockHeader = dock.querySelector('.dock-header');
        const viewAll = document.getElementById('dock-view-all');
        if (dockHeader && viewAll) {
          dockHeader.insertBefore(dockStopBtn, viewAll);
        } else {
          dock.appendChild(dockStopBtn);
        }
      } else {
        dockStopBtn.setAttribute('aria-label', `Stop and save live recording: ${activeLiveTask.title}`);
      }
    } else if (dockStopBtn) {
      if (this.isActiveElement(dockStopBtn)) {
        (document.getElementById('dock-view-all') as HTMLElement | null)?.focus?.();
      }
      dockStopBtn.remove();
    }

    if (activeTasks.length > 0) {
      let label = `${activeTasks.length} Active Download${activeTasks.length > 1 ? 's' : ''}`;
      if (failedTasks.length > 0) label += ` • ${failedTasks.length} Failed`;
      else if (queuedTasks.length > 0) label += ` • ${queuedTasks.length} Queued`;
      taskCountEl.textContent = label;

      const totalSpeed = activeTasks.reduce((sum, t) => sum + (t.progress?.bytesPerSec || 0), 0);
      speedEl.textContent = formatSpeed(totalSpeed);

      // Per-task truth is available on hover/tooltip rather than as a third row.
      dock.title = activeTasks
        .map((task) => {
          const name = task.title.length > 40 ? `${task.title.slice(0, 39)}…` : task.title;
          return isIndeterminateTask(task)
            ? `${name}: capturing ${formatBytes(task.progress?.bytesDownloaded)}`
            : `${name}: ${Math.round(clampPercent(task.progress?.percent))}%`;
        })
        .join('\n');

      const indeterminateTasks = activeTasks.filter((task) => isIndeterminateTask(task));
      if (indeterminateTasks.length > 0) {
        // Never average a numeric percent when a live/unknown-total capture is
        // active: 0% + 42% would render a false "21% complete".
        const capturedBytes = indeterminateTasks.reduce((sum, task) => sum + (task.progress?.bytesDownloaded || 0), 0);
        const detail =
          indeterminateTasks.length === 1
            ? `Capturing — ${formatBytes(capturedBytes)}`
            : `Capturing ${indeterminateTasks.length} — ${formatBytes(capturedBytes)}`;
        if (detailEl) {
          detailEl.textContent = detail;
          detailEl.classList.remove('hidden');
        }
        progressFill.className = 'progress-fill indeterminate';
        progressFill.style.width = '100%';
        progressTrack?.classList.add('indeterminate');
        if (progressTrack) {
          const track = progressTrack as HTMLElement & { removeAttribute?: (name: string) => void };
          if (typeof track.removeAttribute === 'function') {
            track.removeAttribute('aria-valuenow');
          }
          progressTrack.setAttribute('aria-valuetext', `Live capture — ${formatBytes(capturedBytes)} downloaded`);
        }
      } else {
        const avgPercent =
          activeTasks.reduce((sum, t) => sum + clampPercent(t.progress?.percent), 0) / activeTasks.length;
        const rounded = Math.round(avgPercent);
        progressFill.className = 'progress-fill';
        progressFill.style.width = `${avgPercent}%`;
        progressTrack?.setAttribute('aria-valuenow', String(rounded));
        progressTrack?.setAttribute('aria-valuetext', `${rounded}% complete`);
      }
    } else if (failedTasks.length > 0) {
      // A failed task did not reach 100%. Report the real stopping point so
      // the dock progress bar stays truthful.
      const failedPercent =
        failedTasks.reduce((sum, t) => sum + clampPercent(t.progress?.percent), 0) / failedTasks.length;
      const rounded = Math.round(failedPercent);
      taskCountEl.textContent = `${failedTasks.length} Failed Download${failedTasks.length > 1 ? 's' : ''}`;
      speedEl.textContent = `Action Required • ${rounded}%`;
      progressFill.className = 'progress-fill failed';
      progressFill.style.width = `${failedPercent}%`;
      progressTrack?.setAttribute('aria-valuenow', String(rounded));
      progressTrack?.setAttribute('aria-valuetext', `Failed at ${rounded}%`);
    } else {
      taskCountEl.textContent = `${queuedTasks.length} Queued Task${queuedTasks.length > 1 ? 's' : ''}`;
      speedEl.textContent = 'Queued';
      progressFill.className = 'progress-fill queued';
      progressFill.style.width = '0%';
      progressTrack?.setAttribute('aria-valuenow', '0');
      progressTrack?.setAttribute('aria-valuetext', 'Queued');
    }
  }

  async downloadAll(): Promise<void> {
    if (this.isDownloadingAll || !this.state) return;

    const downloadableIds = this.getDownloadableIds();
    const targetIds = Array.from(this.selectedItemIds).filter((id) => downloadableIds.includes(id));
    if (targetIds.length === 0) {
      return;
    }

    this.isDownloadingAll = true;
    const btnDownloadAll = document.getElementById('btn-download-all') as HTMLButtonElement | null;
    if (btnDownloadAll) {
      btnDownloadAll.disabled = true;
      btnDownloadAll.textContent = 'Downloading...';
    }

    try {
      const items = this.state.items || [];
      const mediasiteGroups = new Map<string, MediaItem[]>();
      const otherItems: MediaItem[] = [];

      for (const item of items) {
        if (item.source === 'mediasite' && item.groupId) {
          const group = mediasiteGroups.get(item.groupId) || [];
          group.push(item);
          mediasiteGroups.set(item.groupId, group);
        } else {
          otherItems.push(item);
        }
      }

      let queuedCount = 0;
      let failedCount = 0;

      for (const [groupId, groupItems] of mediasiteGroups.entries()) {
        if (targetIds.includes(groupId) && !groupItems.some((i) => i.unsupportedReason || this.itemNeedsCompanion(i))) {
          const result = await this.downloadMediasiteGroup(groupId, groupItems);
          if (result.ok) queuedCount += 1;
          else failedCount += 1;
        }
      }

      for (const item of otherItems) {
        if (targetIds.includes(item.id) && !item.unsupportedReason && !this.itemNeedsCompanion(item)) {
          const result = await this.downloadMediaItem(item);
          if (result.ok) queuedCount += 1;
          else failedCount += 1;
        }
      }

      if (btnDownloadAll) {
        if (failedCount === 0 && queuedCount > 0) {
          btnDownloadAll.textContent = 'All Queued';
        } else if (queuedCount > 0 && failedCount > 0) {
          btnDownloadAll.textContent = `Queued ${queuedCount}, ${failedCount} Failed`;
        } else {
          btnDownloadAll.textContent = 'Failed to Queue';
        }
        this.scheduleTimer(() => {
          this.isDownloadingAll = false;
          this.updateBatchSelectionUI();
          void this.refreshState();
        }, 1000);
      } else {
        this.isDownloadingAll = false;
        this.refreshState();
      }
    } catch (err) {
      this.isDownloadingAll = false;
      this.updateBatchSelectionUI();
      throw err;
    }
  }

  private clearCardDownloadError(targetCard: HTMLElement | null): void {
    if (!targetCard || typeof targetCard.querySelector !== 'function') return;
    const existing = targetCard.querySelector('.card-download-error') as (HTMLElement & { remove?: () => void }) | null;
    if (existing && typeof existing.remove === 'function') {
      existing.remove();
    }
  }

  private showCardDownloadError(
    targetCard: HTMLElement | null,
    message: string,
    btnDownload: HTMLButtonElement | null,
    defaultButtonLabel: string,
  ): void {
    if (btnDownload) {
      btnDownload.textContent = defaultButtonLabel;
      btnDownload.disabled = false;
    }

    if (!targetCard) return;
    this.clearCardDownloadError(targetCard);

    const errorBox = document.createElement('div');
    errorBox.className = 'card-download-error';
    errorBox.setAttribute('role', 'alert');

    const errorText = document.createElement('span');
    errorText.className = 'card-download-error-text';
    errorText.textContent = message;

    const setupBtn = document.createElement('button');
    setupBtn.type = 'button';
    setupBtn.className = 'btn-banner-action card-setup-btn';
    setupBtn.textContent = 'Open Setup';
    setupBtn.setAttribute('aria-label', 'Open companion setup in Settings');
    setupBtn.addEventListener('click', () => {
      this.openCompanionSetup();
    });

    errorBox.appendChild(errorText);
    errorBox.appendChild(setupBtn);
    targetCard.appendChild(errorBox);
  }

  private async downloadMediaItem(item: MediaItem, card?: HTMLElement): Promise<{ ok: boolean; error?: string }> {
    const targetCard =
      card ||
      (typeof document.querySelector === 'function'
        ? (document.querySelector(`[data-item-id="${escapeSelectorValue(item.id)}"]`) as HTMLElement | null)
        : null);
    const btnDownload = targetCard?.querySelector
      ? (targetCard.querySelector('button.btn-primary:not(.btn-stop)') as HTMLButtonElement | null)
      : null;

    this.clearCardDownloadError(targetCard);
    const defaultLabel = item.isLive ? 'Record Live Stream' : 'Download Video';
    if (btnDownload) {
      btnDownload.disabled = true;
      btnDownload.textContent = item.isLive ? 'Starting stream capture...' : 'Starting...';
    }

    const qualities = item.qualities && item.qualities.length > 0 ? item.qualities : [{ id: 'q0', label: 'Default' }];
    const liveMode = item.isLive ? this.selectedLiveModes.get(item.id) || 'dvr' : undefined;
    const liveDurationSeconds = liveMode === 'duration' ? this.selectedLiveDurations.get(item.id) || 900 : undefined;

    const selectedSubtitle =
      this.selectedSubtitles.get(item.id) || defaultSubtitleSelection(this.state?.settings?.subtitleMode);
    const subtitleIds = selectedSubtitle === 'none' ? [] : selectedSubtitle === 'all' ? undefined : [selectedSubtitle];

    const preferredQuality = selectPreferredQuality(
      item.qualities ?? [],
      this.state?.settings?.preferredQuality ?? 'best',
    );
    const chosenQuality = this.selectedQualities.get(item.id) || preferredQuality?.id || qualities[0]?.id;
    const activeSegment = targetCard?.querySelector
      ? (targetCard.querySelector('.segment-btn.active') as HTMLElement | null)
      : null;
    const domLayout = (activeSegment?.dataset?.layout || activeSegment?.getAttribute?.('data-layout')) as
      DualStreamLayout | undefined;

    const chosenLayout =
      domLayout ||
      this.selectedLayouts.get(item.groupId || item.id) ||
      this.state?.settings?.dualStreamLayout ||
      item.layout ||
      'side-by-side';

    const params: StartDownloadParams & {
      selectedQuality?: string;
      selectedSubtitles?: string;
      audioOnly?: boolean;
    } = {
      itemId: item.id,
      qualityId: chosenQuality,
      selectedQuality: chosenQuality,
      audioOnly: chosenQuality === 'audio-only',
      layout: chosenLayout,
      liveMode,
      liveDurationSeconds,
    };
    if (subtitleIds !== undefined) {
      params.subtitleIds = subtitleIds;
    }
    if (this.selectedSubtitles.has(item.id) || (item.subtitles && item.subtitles.length > 0)) {
      params.selectedSubtitles = selectedSubtitle;
    }

    try {
      const res = await chrome.runtime.sendMessage<unknown, BgResponse<{ taskId: string }>>({
        type: 'startDownload',
        params,
      });
      if (res && res.ok) {
        if (btnDownload) {
          btnDownload.textContent = item.isLive ? 'Recording Live Stream...' : 'Queued in VidDock';
        }
        if (item.isLive && res.data?.taskId && targetCard) {
          const liveTaskId = res.data.taskId;
          if (!targetCard.querySelector('.btn-stop')) {
            const btnStop = document.createElement('button');
            btnStop.type = 'button';
            btnStop.className = 'btn-primary btn-stop btn-stop-live';
            btnStop.style.width = '100%';
            btnStop.style.marginTop = '6px';
            btnStop.textContent = 'Stop & Save';
            btnStop.setAttribute('aria-label', `Stop and save recording for ${item.title}`);
            btnStop.setAttribute(FOCUS_KEY_ATTR, 'stop-live');
            btnStop.setAttribute(FOCUS_ITEM_ATTR, item.id);
            btnStop.addEventListener('click', async () => {
              btnStop.disabled = true;
              btnStop.textContent = 'Stopping...';
              await chrome.runtime.sendMessage({
                type: 'taskAction',
                taskId: liveTaskId,
                action: 'stop',
              });
              this.scheduleTimer(() => {
                void this.refreshState();
              }, 500);
            });
            targetCard.appendChild(btnStop);
          }
        }
        return { ok: true };
      } else {
        const msg = res?.error || 'Unable to start the download.';
        this.showCardDownloadError(targetCard, msg, btnDownload, defaultLabel);
        return { ok: false, error: msg };
      }
    } catch (err: unknown) {
      const msg = errorMessage(err);
      this.showCardDownloadError(targetCard, msg, btnDownload, defaultLabel);
      return { ok: false, error: msg };
    }
  }

  private async downloadMediasiteGroup(
    presentationId: string,
    items: MediaItem[],
    card?: HTMLElement,
  ): Promise<{ ok: boolean; error?: string }> {
    const primaryItem = items.find((i) => i.hasVideo) || items[0]!;
    const targetCard =
      card ||
      (typeof document.querySelector === 'function'
        ? (document.querySelector(
            `.mediasite-card[data-presentation-id="${escapeSelectorValue(presentationId)}"]`,
          ) as HTMLElement | null) ||
          (document.querySelector(`[data-item-id="${escapeSelectorValue(presentationId)}"]`) as HTMLElement | null)
        : null);
    const btnDownload = targetCard?.querySelector
      ? (targetCard.querySelector('button.btn-primary') as HTMLButtonElement | null)
      : null;

    this.clearCardDownloadError(targetCard);
    if (btnDownload) {
      btnDownload.disabled = true;
      btnDownload.textContent = 'Starting...';
    }

    const qualities =
      primaryItem.qualities && primaryItem.qualities.length > 0
        ? primaryItem.qualities
        : [{ id: 'q0', label: 'Default' }];

    const activeSegment = targetCard?.querySelector
      ? (targetCard.querySelector('.segment-btn.active') as HTMLElement | null)
      : null;
    const domLayout = (activeSegment?.dataset?.layout || activeSegment?.getAttribute?.('data-layout')) as
      DualStreamLayout | undefined;

    const settingsMediasiteLayout =
      (this.state?.settings as unknown as { mediasiteLayout?: DualStreamLayout })?.mediasiteLayout ??
      this.state?.settings?.dualStreamLayout;

    const chosenLayout: DualStreamLayout =
      domLayout ||
      this.selectedLayouts.get(presentationId) ||
      settingsMediasiteLayout ||
      primaryItem.layout ||
      'side-by-side';

    const preferredQuality = selectPreferredQuality(
      primaryItem.qualities ?? [],
      this.state?.settings?.preferredQuality ?? 'best',
    );
    const chosenQuality = this.selectedQualities.get(presentationId) || preferredQuality?.id || qualities[0]?.id;
    const chosenMediasiteSub =
      this.selectedSubtitles.get(presentationId) || defaultSubtitleSelection(this.state?.settings?.subtitleMode);
    const mediasiteSubtitleIds =
      chosenMediasiteSub === 'none' ? [] : chosenMediasiteSub === 'all' ? undefined : [chosenMediasiteSub];

    const params: StartDownloadParams & { selectedQuality?: string; selectedSubtitles?: string } = {
      itemId: primaryItem.id,
      qualityId: chosenQuality,
      selectedQuality: chosenQuality,
      layout: chosenLayout,
      ...(chosenMediasiteSub ? { selectedSubtitles: chosenMediasiteSub } : {}),
      ...(mediasiteSubtitleIds !== undefined ? { subtitleIds: mediasiteSubtitleIds } : {}),
    };

    try {
      const res = await chrome.runtime.sendMessage<unknown, BgResponse<{ taskId: string }>>({
        type: 'startDownload',
        params,
      });
      if (res && res.ok) {
        if (btnDownload) btnDownload.textContent = 'Queued in VidDock';
        return { ok: true };
      } else {
        const msg = res?.error || 'Unable to start the presentation download.';
        this.showCardDownloadError(targetCard, msg, btnDownload, 'Download Presentation');
        return { ok: false, error: msg };
      }
    } catch (err: unknown) {
      const msg = errorMessage(err);
      this.showCardDownloadError(targetCard, msg, btnDownload, 'Download Presentation');
      return { ok: false, error: msg };
    }
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    const controller = new PopupController();
    controller.init();
  });
}
