import type {
  BgResponse,
  BulkTaskAction,
  BulkTaskActionResult,
  DownloadTask,
  NativeStatus,
  PopupState,
} from '@viddock/shared';
import { isActive, isTerminal } from '@viddock/shared';
import {
  computeReconnectDelay,
  formatBytes,
  formatDate,
  formatDuration,
  formatEta,
  formatSpeed,
} from '../ui/formatters.ts';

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

export function getHumanReadableErrorMessage(errorCode?: string, fallbackError?: string): string {
  switch (errorCode) {
    case 'NO_FFMPEG':
      return fallbackError || 'FFmpeg is required for muxing but was not found.';
    case 'HTTP_401':
      return fallbackError || 'Authentication required (HTTP 401). Session may have expired.';
    case 'HTTP_403':
      return fallbackError || 'Access forbidden (HTTP 403). Session may have expired.';
    case 'SEGMENT_MISSING':
      return fallbackError || 'Stream segment(s) could not be retrieved.';
    case 'DISK_FULL':
      return fallbackError || 'Disk space is full.';
    default:
      return fallbackError || errorCode || 'An error occurred.';
  }
}

/** Stable per-task signature; lets the controller skip rebuilds when nothing visible changed. */
export function taskSnapshotSignature(task: DownloadTask): string {
  const p = task.progress;
  return [
    task.id,
    task.state,
    task.updatedAt,
    task.title,
    task.outputPath ?? '',
    task.outputBytes ?? 0,
    task.errorCode ?? '',
    task.error ?? '',
    (task.warnings ?? []).join('\n'),
    task.interrupted ? 1 : 0,
    task.qualityLabel ?? '',
    p?.percent ?? 0,
    p?.bytesDownloaded ?? 0,
    p?.totalBytes ?? 0,
    p?.bytesPerSec ?? 0,
    p?.segmentsDone ?? 0,
    p?.segmentsTotal ?? 0,
    p?.stage ?? '',
    p?.etaMs ?? 0,
  ].join('|');
}

/** A trustworthy total exists, so a determinate percentage is meaningful. */
export function hasKnownTotal(task: DownloadTask): boolean {
  const total = task.progress?.totalBytes;
  return typeof total === 'number' && Number.isFinite(total) && total > 0;
}

/**
 * Live captures with an unknown total (e.g. until-stopped) report percent 0
 * forever; rendering that as "0%" is false. They get an indeterminate bar.
 * Processing/verifying tasks without known duration metadata also report
 * percent 0 and fall back to an indeterminate bar.
 * A VOD task with a meaningful percent (derived from segment counts) stays
 * determinate even when the exact total byte count is unknown.
 */
export function isIndeterminateProgress(task: DownloadTask): boolean {
  const activeOrPaused = isActive(task.state) || task.state === 'paused';
  if (task.isLive && activeOrPaused) return true;
  const percent = task.progress?.percent;
  const hasPositivePercent = typeof percent === 'number' && Number.isFinite(percent) && percent > 0;
  if ((task.state === 'processing' || task.state === 'verifying') && !hasPositivePercent) {
    return true;
  }
  if (hasKnownTotal(task)) return false;
  if (hasPositivePercent) return false;
  return activeOrPaused;
}

export function progressFillClass(task: DownloadTask, indeterminate = isIndeterminateProgress(task)): string {
  const classes = ['progress-fill'];
  if (task.state === 'completed') classes.push('success');
  else if (task.state === 'failed') classes.push('failed');
  else if (task.state === 'paused') classes.push('paused');
  else if (task.state === 'queued') classes.push('queued');
  else if (task.state === 'cancelled') classes.push('cancelled');
  if (indeterminate) classes.push('indeterminate');
  return classes.join(' ');
}

function getKnownTotalBytes(task: DownloadTask): number | undefined {
  if (typeof task.outputBytes === 'number' && Number.isFinite(task.outputBytes) && task.outputBytes > 0) {
    return task.outputBytes;
  }
  const total = task.progress?.totalBytes;
  if (typeof total === 'number' && Number.isFinite(total) && total > 0) {
    return total;
  }
  return undefined;
}

export function formatProgressLeft(task: DownloadTask): string {
  const stage = task.progress?.stage?.trim() || '';
  const segmentsTotal = task.progress?.segmentsTotal ?? 0;
  const segmentsDone = task.progress?.segmentsDone ?? 0;
  const segmentText = segmentsTotal > 1 ? `${segmentsDone} / ${segmentsTotal} segments` : '';
  const downloadedText = formatBytes(task.progress?.bytesDownloaded);
  const knownTotal = getKnownTotalBytes(task);
  const bytesText = knownTotal ? `${downloadedText} of ${formatBytes(knownTotal)}` : downloadedText;

  if (isIndeterminateProgress(task)) {
    if (task.state === 'processing' || task.state === 'verifying') {
      const stageLabel = stage || (task.state === 'processing' ? 'Processing' : 'Verifying');
      const hasBytes = (task.progress?.bytesDownloaded ?? 0) > 0 || knownTotal !== undefined;
      return [stageLabel, hasBytes ? bytesText : '', segmentText].filter(Boolean).join(' • ');
    }
    return [stage, `${downloadedText} captured`, segmentText].filter(Boolean).join(' • ');
  }

  const percent = Math.round(task.progress?.percent || 0);
  return [stage, `${percent}%`, bytesText, segmentText].filter(Boolean).join(' • ');
}

export function formatProgressRight(task: DownloadTask): string {
  const elapsedMs = task.progress?.elapsedMs;
  const elapsed = elapsedMs ? `${formatDuration(Math.round(elapsedMs / 1000))} elapsed` : '';
  if (task.state === 'processing' || task.state === 'verifying') {
    return elapsed;
  }
  const speed = isActive(task.state) && task.progress?.bytesPerSec ? formatSpeed(task.progress.bytesPerSec) : '';
  if (isIndeterminateProgress(task)) {
    return [speed, elapsed].filter(Boolean).join(' • ');
  }
  const eta = isActive(task.state) && task.progress?.etaMs ? formatEta(task.progress.etaMs) : '';
  return [speed, eta].filter(Boolean).join(' • ');
}

export interface FinishedCounts {
  completed: number;
  failed: number;
  cancelled: number;
}

export function countFinishedTasks(tasks: readonly DownloadTask[]): FinishedCounts {
  const counts: FinishedCounts = { completed: 0, failed: 0, cancelled: 0 };
  for (const task of tasks) {
    if (task.state === 'completed') counts.completed += 1;
    else if (task.state === 'failed') counts.failed += 1;
    else if (task.state === 'cancelled') counts.cancelled += 1;
  }
  return counts;
}

export type ClearFinishedScope = 'completed' | 'failed' | 'cancelled';

export function completedClearConfirmation(count: number): string {
  return `Remove ${count} completed download${count === 1 ? '' : 's'}? This cannot be undone.`;
}

export function failedCancelledClearConfirmation(failed: number, cancelled: number): string {
  const total = failed + cancelled;
  return `Remove ${failed} failed and ${cancelled} cancelled download${total === 1 ? '' : 's'}? This cannot be undone.`;
}

export interface BulkActionCounts {
  pausable: number;
  resumable: number;
  retryable: number;
  cancellable: number;
  livePausable: number;
  liveResumable: number;
}

export function countBulkEligibleTasks(tasks: readonly DownloadTask[]): BulkActionCounts {
  const counts: BulkActionCounts = {
    pausable: 0,
    resumable: 0,
    retryable: 0,
    cancellable: 0,
    livePausable: 0,
    liveResumable: 0,
  };
  for (const task of tasks) {
    if (!isTerminal(task.state)) {
      counts.cancellable += 1;
    }
    if (task.state === 'queued' || isActive(task.state)) {
      if (task.isLive) counts.livePausable += 1;
      else counts.pausable += 1;
    } else if (task.state === 'paused') {
      if (task.isLive) counts.liveResumable += 1;
      else counts.resumable += 1;
    } else if (task.state === 'failed') {
      counts.retryable += 1;
    }
  }
  return counts;
}

export function cancelAllConfirmation(count: number): string {
  return `Cancel ${count} active, queued, or paused download${count === 1 ? '' : 's'}? Cancelled downloads cannot be resumed.`;
}

export function formatBulkActionStatus(
  action: BulkTaskAction,
  result: BulkTaskActionResult,
): { message: string; kind: 'success' | 'error' } {
  const { affected, skipped, failed } = result;
  const noun = affected === 1 ? 'download' : 'downloads';
  let summary = '';
  switch (action) {
    case 'pause':
      summary = affected > 0 ? `Paused ${affected} ${noun}.` : 'No downloads paused.';
      break;
    case 'resume':
      summary = affected > 0 ? `Resumed ${affected} ${noun}.` : 'No downloads resumed.';
      break;
    case 'retry':
      summary = affected > 0 ? `Retrying ${affected} failed ${noun}.` : 'No failed downloads retried.';
      break;
    case 'cancel':
      summary = affected > 0 ? `Cancelled ${affected} ${noun}.` : 'No downloads cancelled.';
      break;
  }

  const extras: string[] = [];
  if (skipped > 0) {
    if (action === 'pause' || action === 'resume') {
      extras.push(`${skipped} live recording${skipped === 1 ? '' : 's'} skipped (use Stop & Save)`);
    } else {
      extras.push(`${skipped} skipped`);
    }
  }
  if (failed > 0) {
    extras.push(`${failed} failed`);
  }

  const message = extras.length > 0 ? `${summary} ${extras.join('; ')}.` : summary;
  return { message, kind: failed > 0 ? 'error' : 'success' };
}

/**
 * First-party poster gate (mirrors the popup's privacy posture, plus origin
 * binding for the dashboard where tasks carry page/media URLs):
 * - http(s) only; http only when the task page itself is http
 * - never private/loopback/local/link-local hosts
 * - never URL credentials
 * - poster host must equal the task's page host or media host
 * Rejected URLs must never reach `img.src`; callers render the SVG fallback.
 */
export function isPrivateNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (host === '::' || host === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true; // fc00::/7 unique-local
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true; // fe80::/10 link-local
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a >= 224) return true; // multicast/reserved
  }
  return false;
}

function parseHost(raw?: string): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return null;
  }
}

export function sanitizePosterUrl(raw: unknown, pageUrl?: string, mediaUrl?: string): string | null {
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
  if (parsed.protocol === 'http:') {
    const pageHost = parseHost(pageUrl);
    let pageProtocol: string | null = null;
    try {
      pageProtocol = pageUrl ? new URL(pageUrl).protocol : null;
    } catch {
      pageProtocol = null;
    }
    if (!pageHost || pageProtocol !== 'http:') return null;
  }
  if (isPrivateNetworkHost(parsed.hostname)) return null;
  const allowedHosts = new Set<string>();
  for (const candidate of [pageUrl, mediaUrl]) {
    const host = parseHost(candidate);
    if (host) allowedHosts.add(host);
  }
  if (allowedHosts.size === 0 || !allowedHosts.has(parsed.host.toLowerCase())) return null;
  return parsed.href;
}

interface FocusDescriptor {
  taskId: string;
  action: string;
}

export class DashboardController {
  private tasks: DownloadTask[] = [];
  private currentFilter: 'all' | 'active' | 'queued' | 'completed' | 'failed' = 'all';
  private searchQuery = '';
  private currentSort: 'newest' | 'oldest' | 'name' | 'size' = 'newest';
  private uiPort: chrome.runtime.Port | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private refreshInFlight = false;
  private disposed = false;
  private loading = true;
  private stateError: string | null = null;
  private reconnecting = false;
  /** Last rendered snapshot signature; identical snapshots skip DOM work entirely. */
  private lastSnapshotSignature = '';
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private bulkActionInFlight = false;
  private nativeStatus: NativeStatus | null = null;
  private lastCompanionAnnouncement = '';

  async init(): Promise<void> {
    this.bindEvents();
    this.bindUnloadCleanup();
    this.setLoading(true);
    this.updateStatusPanels();
    await this.fetchInitialState();
    this.connectStreamingPort();
    this.syncPolling();
  }

  /** Release timers when the dashboard document is unloaded. */
  dispose(): void {
    this.disposed = true;
    this.clearReconnectTimer();
    this.stopPolling();
    if (this.statusTimer !== null) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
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

  private getFilterTabs(): HTMLButtonElement[] {
    return Array.from(document.querySelectorAll<HTMLButtonElement>('#filter-tabs .segment-btn'));
  }

  /** Apply a filter and keep the ARIA tab pattern in sync (roving tabindex). */
  private setFilter(filter: typeof this.currentFilter, tabs: HTMLButtonElement[] = this.getFilterTabs()): void {
    this.currentFilter = filter;
    let activeTabId = '';
    for (const tab of tabs) {
      const active = tab.getAttribute('data-filter') === filter;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
      if (active && tab.id) activeTabId = tab.id;
    }
    const panel = document.getElementById('tasks-container');
    if (panel && activeTabId) panel.setAttribute('aria-labelledby', activeTabId);
    this.renderTasks();
  }

  private bindEvents(): void {
    // Filter Tabs (ARIA tabs with roving tabindex)
    const filterButtons = this.getFilterTabs();
    filterButtons.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const target = e.currentTarget as HTMLElement;
        const filter = target.getAttribute('data-filter') as typeof this.currentFilter;
        if (!filter) return;
        this.setFilter(filter);
      });
    });

    const filterTabsContainer = document.getElementById('filter-tabs');
    filterTabsContainer?.addEventListener('keydown', (e: Event) => {
      const ke = e as KeyboardEvent;
      const supportedKeys = ['ArrowRight', 'ArrowLeft', 'Home', 'End'];
      if (!supportedKeys.includes(ke.key)) return;

      const buttons = this.getFilterTabs();
      if (buttons.length === 0) return;

      const targetEl = ke.target as HTMLElement | null;
      let currentIdx = buttons.findIndex((b) => b === targetEl || b === document.activeElement);
      if (currentIdx < 0) currentIdx = buttons.findIndex((b) => b.classList.contains('active'));
      if (currentIdx < 0) currentIdx = 0;

      let targetIndex = currentIdx;
      if (ke.key === 'ArrowRight') targetIndex = (currentIdx + 1) % buttons.length;
      else if (ke.key === 'ArrowLeft') targetIndex = (currentIdx - 1 + buttons.length) % buttons.length;
      else if (ke.key === 'Home') targetIndex = 0;
      else if (ke.key === 'End') targetIndex = buttons.length - 1;

      ke.preventDefault?.();
      const targetBtn = buttons[targetIndex];
      targetBtn?.focus?.();
      const nextFilter = targetBtn?.getAttribute('data-filter') as typeof this.currentFilter | null;
      if (nextFilter) this.setFilter(nextFilter, buttons);
    });

    // Search Input
    const searchInput = document.getElementById('search-input') as HTMLInputElement | null;
    searchInput?.addEventListener('input', () => {
      this.searchQuery = searchInput.value.trim().toLowerCase();
      this.renderTasks();
    });

    // Keyboard Shortcuts
    document.addEventListener('keydown', (e: Event) => {
      const ke = e as KeyboardEvent;
      const activeEl = document.activeElement;
      const targetEl = ke.target as HTMLElement | null;

      if (ke.key === 'Escape') {
        const isSearchFocused = activeEl === searchInput || targetEl === searchInput;
        if (isSearchFocused) {
          if (searchInput) {
            searchInput.value = '';
          }
          this.searchQuery = '';
          this.renderTasks();
          searchInput?.blur?.();
          return;
        }
      }

      if (ke.key === '/' && (ke.altKey || ke.ctrlKey || ke.metaKey)) {
        const activeTag = (activeEl?.tagName || targetEl?.tagName || '').toLowerCase();
        const isInputFocused = activeTag === 'input' || activeTag === 'select' || activeTag === 'textarea';

        if (!isInputFocused) {
          ke.preventDefault?.();
          searchInput?.focus?.();
        }
      }
    });

    // Sort Dropdown
    const sortSelect = document.getElementById('sort-select') as HTMLSelectElement;
    sortSelect?.addEventListener('change', () => {
      this.currentSort = sortSelect.value as typeof this.currentSort;
      this.renderTasks();
    });

    // Non-destructive scoped clearing: completed is cleared independently from
    // failed/cancelled (which retain error diagnostics until explicitly cleared).
    document.getElementById('btn-clear-completed')?.addEventListener('click', () => {
      void this.clearCompletedDownloads();
    });
    document.getElementById('btn-clear-failed-cancelled')?.addEventListener('click', () => {
      void this.clearFailedCancelledDownloads();
    });

    // Queue-wide bulk actions
    document.getElementById('btn-bulk-pause')?.addEventListener('click', () => {
      void this.executeBulkAction('pause');
    });
    document.getElementById('btn-bulk-resume')?.addEventListener('click', () => {
      void this.executeBulkAction('resume');
    });
    document.getElementById('btn-bulk-retry')?.addEventListener('click', () => {
      void this.executeBulkAction('retry');
    });
    document.getElementById('btn-bulk-cancel')?.addEventListener('click', () => {
      void this.executeBulkAction('cancel');
    });

    // Empty-state escape hatch when a search/filter produces no matches.
    document.getElementById('btn-clear-filters')?.addEventListener('click', () => {
      this.resetFilters();
    });

    // Settings Button
    document.getElementById('btn-open-settings')?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('settings/index.html') });
    });

    // Companion Status Pill & Warning Banner Setup Link
    document.getElementById('dashboard-host-status-pill')?.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('settings/index.html#companion-help-box') });
    });
    document.getElementById('link-dashboard-companion-setup')?.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.tabs.create({ url: chrome.runtime.getURL('settings/index.html#companion-help-box') });
    });

    // Retry the initial snapshot when the background service was unavailable.
    document.getElementById('btn-dashboard-retry')?.addEventListener('click', () => {
      void this.retryLoad();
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
          native?: NativeStatus;
        }) => {
          // Ignore late messages from a port that already disconnected.
          if (this.uiPort !== port) return;
          // A live message proves the port is healthy again.
          this.reconnectAttempt = 0;
          this.clearReconnectTimer();
          this.setReconnecting(false);

          if (msg.type === 'snapshot' && Array.isArray(msg.tasks)) {
            this.stateError = null;
            if (msg.native) {
              this.applyNativeStatus(msg.native, false);
            }
            this.applyTasks(msg.tasks);
            this.updateStatusPanels();
          } else if (msg.type === 'native.status' && msg.native) {
            this.applyNativeStatus(msg.native);
          } else if (msg.type === 'task.update' && msg.task) {
            const idx = this.tasks.findIndex((t) => t.id === msg.task!.id);
            if (idx >= 0) {
              this.tasks[idx] = msg.task;
            } else {
              this.tasks.push(msg.task);
            }
            this.applyTasks(this.tasks);
          } else if (msg.type === 'task.remove' && msg.taskId) {
            this.tasks = this.tasks.filter((t) => t.id !== msg.taskId);
            this.applyTasks(this.tasks, true);
          }
        },
      );
      port.onDisconnect.addListener(() => {
        if (this.uiPort !== port) return;
        this.uiPort = null;
        // Polling takes over immediately so progress does not freeze while
        // the service worker is suspended or restarting.
        this.syncPolling();
        this.scheduleReconnect();
      });
    } catch {
      this.uiPort = null;
      this.syncPolling();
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
      // Refresh from the service worker snapshot after reconnecting.
      void this.refreshTasks();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private async fetchInitialState(): Promise<void> {
    try {
      await this.refreshTasks();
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
      await this.refreshTasks();
    } finally {
      this.setLoading(false);
      this.updateStatusPanels();
    }
  }

  private setLoading(loading: boolean): void {
    this.loading = loading;
    document.getElementById('dashboard-loading')?.classList.toggle('hidden', !loading);
  }

  private setReconnecting(reconnecting: boolean): void {
    this.reconnecting = reconnecting;
    document.getElementById('dashboard-reconnect-status')?.classList.toggle('hidden', !reconnecting);
  }

  private updateStatusPanels(): void {
    const errorBanner = document.getElementById('dashboard-error-banner');
    const errorText = document.getElementById('dashboard-error-text');
    if (errorText) {
      errorText.textContent = this.stateError ? `Could not load downloads: ${this.stateError}` : '';
    }
    errorBanner?.classList.toggle('hidden', this.stateError === null);
    document.getElementById('dashboard-loading')?.classList.toggle('hidden', !this.loading);
    document.getElementById('dashboard-reconnect-status')?.classList.toggle('hidden', !this.reconnecting);
  }

  private isCompanionOffline(): boolean {
    return this.nativeStatus !== null && !this.nativeStatus.connected;
  }

  private applyNativeStatus(status: NativeStatus, rerenderOnChange = true): void {
    const wasOffline = this.isCompanionOffline();
    this.nativeStatus = status;
    this.renderCompanionStatus();
    const isNowOffline = this.isCompanionOffline();
    if (rerenderOnChange && wasOffline !== isNowOffline) {
      this.renderTasks();
    }
  }

  private renderCompanionStatus(): void {
    const native = this.nativeStatus;
    if (!native) return;

    const pill = document.getElementById('dashboard-host-status-pill');
    const label = document.getElementById('dashboard-host-status-text');
    const liveRegion = document.getElementById('dashboard-host-status-live');
    const banner = document.getElementById('dashboard-companion-banner');
    const bannerText = document.getElementById('dashboard-companion-banner-text');

    let visibleText = 'Connecting...';
    let pillStateClass = 'status-connecting';
    let accessibleName = 'Companion host: Connecting. Click to open settings.';
    let announcement = 'Companion host status: Connecting.';
    let title = 'Checking native companion status...';
    let showBanner = false;
    let bannerMessage = '';

    if (native.connected) {
      if (!native.ffmpeg || !native.ffprobe) {
        pillStateClass = 'status-warning';
        visibleText = 'FFmpeg Missing';
        accessibleName = 'Companion host: FFmpeg missing. Click to open settings.';
        announcement = 'Companion host status: FFmpeg missing. Stream remuxing is disabled.';
        title =
          'Native Companion Connected, but FFmpeg is not installed.\nStream remuxing is disabled.\nClick to view setup in Settings.';
        showBanner = true;
        bannerMessage = 'FFmpeg is missing. HLS, DASH, and Mediasite downloads require FFmpeg in Settings.';
      } else {
        pillStateClass = 'status-connected';
        visibleText = 'Connected';
        accessibleName = `Companion host: Connected (v${native.version || '1.0'}). Click to open settings.`;
        announcement = `Companion host status: Connected, version ${native.version || '1.0'}.`;
        title = `Native Companion Connected\nFFmpeg: ${native.ffmpeg || 'detected'}\nPlatform: ${native.platform || 'macOS'}`;
        showBanner = false;
      }
    } else {
      pillStateClass = 'status-disconnected';
      visibleText = 'Offline';
      accessibleName = 'Companion host: Offline. Click to open settings.';
      announcement = 'Companion host status: Offline.';
      title = native.error
        ? `Native Companion Disconnected: ${native.error}\nClick to view setup in Settings.`
        : 'Native Companion Offline.\nClick to view setup in Settings.';
      showBanner = true;
      bannerMessage =
        'VidDock companion is offline. Native downloads (HLS, DASH, Mediasite) cannot run until the companion reconnects.';
    }

    if (pill) {
      pill.className = `status-pill ${pillStateClass}`;
      pill.title = title;
      pill.setAttribute('aria-label', accessibleName);
    }
    if (label) {
      label.textContent = visibleText;
    }
    if (liveRegion && announcement !== this.lastCompanionAnnouncement) {
      liveRegion.textContent = announcement;
      this.lastCompanionAnnouncement = announcement;
    }
    if (banner) {
      banner.classList.toggle('hidden', !showBanner);
      if (bannerText && bannerMessage) {
        bannerText.textContent = bannerMessage;
      }
    }
  }

  private async refreshTasks(): Promise<void> {
    if (this.refreshInFlight) return;
    this.refreshInFlight = true;
    try {
      const res = await chrome.runtime.sendMessage<unknown, BgResponse<PopupState>>({
        type: 'getState',
      });
      if (res && res.ok && res.data) {
        this.stateError = null;
        this.setReconnecting(false);
        if (res.data.native) {
          this.applyNativeStatus(res.data.native, false);
        }
        this.applyTasks(res.data.tasks || []);
      } else {
        // Keep the last known snapshot; polling/reconnect will retry.
        this.stateError = res && !res.ok ? res.error : 'The background service did not return a state snapshot.';
      }
    } catch (error) {
      this.stateError = describeUiError(error);
    } finally {
      this.refreshInFlight = false;
      this.updateStatusPanels();
      this.syncPolling();
    }
  }

  private syncPolling(): void {
    if (this.disposed) {
      this.stopPolling();
      return;
    }
    const hasActiveTasks = this.tasks.some((task) => isActive(task.state));
    const shouldPoll = this.uiPort === null || hasActiveTasks;
    if (shouldPoll) {
      this.startPolling();
    } else {
      this.stopPolling();
    }
  }

  private startPolling(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = setInterval(() => {
      void this.refreshTasks();
    }, 1500);
  }

  private stopPolling(): void {
    if (this.pollTimer === null) return;
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private renderStats(): void {
    const activeTasks = this.tasks.filter((t) => isActive(t.state));
    const totalSpeed = activeTasks.reduce((sum, t) => sum + (t.progress?.bytesPerSec || 0), 0);

    const activeEl = document.getElementById('stat-active');
    const speedEl = document.getElementById('stat-speed');
    const totalEl = document.getElementById('stat-total');

    if (activeEl) activeEl.textContent = String(activeTasks.length);
    if (speedEl) speedEl.textContent = formatSpeed(totalSpeed);
    if (totalEl) totalEl.textContent = String(this.tasks.length);
  }

  private render(): void {
    this.renderStats();
    this.updateClearButtons();
    this.updateBulkButtons();
    this.renderTasks();
    this.syncPolling();
  }

  /** Apply a task snapshot, skipping DOM work when the visible snapshot is unchanged. */
  private applyTasks(tasks: DownloadTask[], force = false): void {
    const signature = tasks.map(taskSnapshotSignature).join('\n');
    this.tasks = tasks;
    if (!force && signature === this.lastSnapshotSignature) {
      this.syncPolling();
      return;
    }
    this.lastSnapshotSignature = signature;
    this.render();
  }

  private getFilteredTasks(): DownloadTask[] {
    let filtered = this.tasks.filter((task) => {
      if (this.currentFilter === 'active') return isActive(task.state);
      if (this.currentFilter === 'queued') return task.state === 'queued';
      if (this.currentFilter === 'completed') return task.state === 'completed';
      if (this.currentFilter === 'failed') return task.state === 'failed';
      return true;
    });

    if (this.searchQuery) {
      filtered = filtered.filter(
        (t) =>
          t.title.toLowerCase().includes(this.searchQuery) ||
          t.outputPath?.toLowerCase().includes(this.searchQuery) ||
          t.id.toLowerCase().includes(this.searchQuery),
      );
    }

    filtered.sort((a, b) => {
      switch (this.currentSort) {
        case 'newest':
          return b.createdAt - a.createdAt;
        case 'oldest':
          return a.createdAt - b.createdAt;
        case 'name':
          return a.title.localeCompare(b.title);
        case 'size':
          return (b.outputBytes || b.progress?.totalBytes || 0) - (a.outputBytes || a.progress?.totalBytes || 0);
        default:
          return 0;
      }
    });
    return filtered;
  }

  private renderTasks(): void {
    const container = document.getElementById('tasks-container');
    const emptyState = document.getElementById('dashboard-empty-state');
    if (!container || !emptyState) return;

    const filtered = this.getFilteredTasks();
    const focused = this.captureFocus(container);
    const scrollTop = this.getScrollTop();

    if (filtered.length === 0) {
      container.innerHTML = '';
      this.renderEmptyState(emptyState);
      this.restoreScroll(scrollTop);
      return;
    }

    this.hideEmptyState(emptyState);

    // Patch existing cards in place when id+state line up (progress updates
    // are the hot path and must not touch focusable buttons).
    const existing = Array.from(container.querySelectorAll<HTMLElement>('.task-card'));
    const canPatch =
      existing.length === filtered.length &&
      filtered.every((task, index) => {
        const card = existing[index];
        const cardOffline =
          task.state === 'queued' && task.engine === 'native' && this.isCompanionOffline() ? '1' : '0';
        return (
          card?.getAttribute('data-task-id') === task.id &&
          card?.getAttribute('data-task-state') === task.state &&
          card?.getAttribute('data-task-interrupted') === (task.interrupted ? '1' : '0') &&
          card?.getAttribute('data-native-offline') === cardOffline
        );
      });

    if (canPatch) {
      filtered.forEach((task, index) => this.updateTaskCard(existing[index]!, task));
    } else {
      container.innerHTML = '';
      for (const task of filtered) {
        container.appendChild(this.createTaskCard(task));
      }
    }

    this.restoreFocus(container, focused);
    this.restoreScroll(scrollTop);
  }

  private renderEmptyState(emptyState: HTMLElement): void {
    const hasFilters = Boolean(this.searchQuery) || this.currentFilter !== 'all';
    const title = document.getElementById('dashboard-empty-title');
    const desc = document.getElementById('dashboard-empty-desc');
    const clearBtn = document.getElementById('btn-clear-filters');
    if (title) {
      title.textContent = hasFilters ? 'No downloads match your search or filter' : 'No Download Tasks Found';
    }
    if (desc) {
      desc.textContent = hasFilters
        ? 'Try a different search, or clear the search and filter to see all downloads.'
        : 'Start downloading video streams from the VidDock extension popup to track their real-time progress here.';
    }
    clearBtn?.classList.toggle('hidden', !hasFilters);
    emptyState.classList.remove('hidden');
  }

  private hideEmptyState(emptyState: HTMLElement): void {
    emptyState.classList.add('hidden');
    document.getElementById('btn-clear-filters')?.classList.add('hidden');
  }

  private resetFilters(): void {
    const searchInput = document.getElementById('search-input') as HTMLInputElement | null;
    if (searchInput) searchInput.value = '';
    this.searchQuery = '';
    this.setFilter('all');
    searchInput?.focus?.();
  }

  private isFocusInside(container: HTMLElement, element: Element): boolean {
    let node: Element | null = element;
    while (node) {
      if (node === container) return true;
      node = node.parentElement;
    }
    return false;
  }

  private closestTaskCard(element: Element): HTMLElement | null {
    let node: Element | null = element;
    while (node) {
      if (node.classList && node.classList.contains('task-card')) return node as HTMLElement;
      node = node.parentElement;
    }
    return null;
  }

  /** Stable descriptor for the focused control, so it can survive a rebuild. */
  private captureFocus(container: HTMLElement): FocusDescriptor | null {
    if (typeof document === 'undefined') return null;
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body || !this.isFocusInside(container, active)) return null;
    const card = this.closestTaskCard(active);
    const taskId = card?.getAttribute('data-task-id');
    if (!taskId) return null;
    return { taskId, action: active.getAttribute('data-action') || '' };
  }

  private restoreFocus(container: HTMLElement, descriptor: FocusDescriptor | null): void {
    if (!descriptor) return;
    const card = Array.from(container.querySelectorAll<HTMLElement>('.task-card')).find(
      (candidate) => candidate.getAttribute('data-task-id') === descriptor.taskId,
    );
    if (!card) return;
    const target = descriptor.action ? card.querySelector<HTMLElement>(`[data-action="${descriptor.action}"]`) : null;
    (target ?? card.querySelector<HTMLElement>('button'))?.focus?.();
  }

  private getScrollTop(): number {
    if (typeof window !== 'undefined' && typeof window.scrollY === 'number') return window.scrollY;
    const scrolling = typeof document !== 'undefined' ? (document.scrollingElement as HTMLElement | null) : null;
    return scrolling?.scrollTop ?? 0;
  }

  private restoreScroll(scrollTop: number): void {
    if (!scrollTop || scrollTop <= 0) return;
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo(0, scrollTop);
      return;
    }
    const scrolling = typeof document !== 'undefined' ? (document.scrollingElement as HTMLElement | null) : null;
    if (scrolling) scrolling.scrollTop = scrollTop;
  }

  private createTaskCard(task: DownloadTask): HTMLElement {
    const card = document.createElement('div');
    card.className = 'task-card';
    card.setAttribute('data-task-id', task.id);
    card.setAttribute('data-task-state', task.state);
    card.setAttribute('data-task-interrupted', task.interrupted ? '1' : '0');
    card.setAttribute(
      'data-native-offline',
      task.state === 'queued' && task.engine === 'native' && this.isCompanionOffline() ? '1' : '0',
    );

    // Header
    const header = document.createElement('div');
    header.className = 'task-header';

    const posterUrl =
      (task as unknown as { posterUrl?: string; thumbnail?: string }).posterUrl ||
      (task as unknown as { posterUrl?: string; thumbnail?: string }).thumbnail;
    if (posterUrl) {
      header.appendChild(this.createPosterThumbnail(posterUrl, task));
    }

    const info = document.createElement('div');
    info.className = 'task-info';

    const title = document.createElement('h2');
    title.className = 'task-title';
    title.textContent = task.title;
    title.title = task.title;
    info.appendChild(title);

    const meta = document.createElement('div');
    meta.className = 'task-meta';

    const statusBadge = document.createElement('span');
    statusBadge.className = `task-status-badge status-badge-${task.state}`;
    statusBadge.textContent = task.state;
    meta.appendChild(statusBadge);

    if (task.state === 'queued' && task.interrupted === true) {
      const interruptedBadge = document.createElement('span');
      interruptedBadge.className = 'task-status-badge status-badge-interrupted';
      interruptedBadge.textContent = 'Interrupted';
      meta.appendChild(interruptedBadge);
    }

    if (task.isLive) {
      const liveBadge = document.createElement('span');
      liveBadge.className = 'badge-live';
      liveBadge.innerHTML = `<span class="live-dot"></span>LIVE`;
      meta.appendChild(liveBadge);
    }

    if (task.qualityLabel) {
      const q = document.createElement('span');
      q.textContent = `• Quality: ${task.qualityLabel}`;
      meta.appendChild(q);
    }

    const created = document.createElement('span');
    created.textContent = `• ${formatDate(task.createdAt)}`;
    meta.appendChild(created);

    if (task.outputPath) {
      const pathEl = document.createElement('span');
      pathEl.textContent = `• Saved to disk`;
      pathEl.title = task.outputPath;
      meta.appendChild(pathEl);
    }

    info.appendChild(meta);
    header.appendChild(info);

    // Actions
    const actions = document.createElement('div');
    actions.className = 'task-actions';

    const addAction = (
      action: string,
      label: string,
      className: string,
      onClick: () => void,
      ariaLabel = `${label}: ${task.title}`,
    ): HTMLButtonElement => {
      const button = document.createElement('button');
      button.className = className;
      button.textContent = label;
      button.setAttribute('data-action', action);
      button.setAttribute('aria-label', ariaLabel);
      button.addEventListener('click', onClick);
      actions.appendChild(button);
      return button;
    };

    if (isActive(task.state)) {
      if (task.isLive) {
        addAction(
          'stop',
          'Stop & Save',
          'btn-primary btn-sm btn-stop',
          () => this.executeAction(task.id, 'stop'),
          `Stop and save live recording: ${task.title}`,
        );
      } else {
        // The native host rejects pause for live captures; only Stop & Save
        // (and Cancel) are valid actions for an active live task.
        addAction(
          'pause',
          'Pause',
          'btn-secondary btn-sm btn-pause',
          () => this.executeAction(task.id, 'pause'),
          `Pause download: ${task.title}`,
        );
      }
      addAction(
        'cancel',
        'Cancel',
        'btn-danger btn-sm btn-cancel',
        () => this.executeAction(task.id, 'cancel'),
        `Cancel download: ${task.title}`,
      );
    } else if (task.state === 'paused') {
      if (task.isLive) {
        // A live DVR window advances; resuming would lose continuity. Offer an explicit new capture.
        addAction(
          'retry',
          'Start New',
          'btn-primary btn-sm',
          () => this.executeAction(task.id, 'retry'),
          `Start a new live capture for ${task.title}`,
        );
      } else {
        addAction('resume', 'Resume', 'btn-primary btn-sm', () => this.executeAction(task.id, 'resume'));
      }
      addAction(
        'cancel',
        'Cancel',
        'btn-danger btn-sm btn-cancel',
        () => this.executeAction(task.id, 'cancel'),
        `Cancel download: ${task.title}`,
      );
    } else if (task.state === 'completed') {
      if (task.outputPath) {
        addAction('open', 'Open', 'btn-secondary btn-sm', () => this.executeAction(task.id, 'open'));
        addAction('reveal', 'Reveal', 'btn-secondary btn-sm', () => this.executeAction(task.id, 'reveal'));
      }
      const btnRedownload = addAction(
        'redownload',
        'Download again',
        'btn-secondary btn-sm btn-redownload',
        () => {
          void this.redownloadTask(task, btnRedownload);
        },
        `Download again: ${task.title}`,
      );
      this.appendRemoveButton(actions, task);
    } else if (task.state === 'queued') {
      const isInterruptedRecovery = task.interrupted === true;
      const companionOffline = task.engine === 'native' && this.isCompanionOffline();
      // "Start Now" is a secondary convenience action, except for tasks that
      // were interrupted by a host disconnect — there it is the recovery CTA.
      const startBtn = addAction(
        'force-start',
        'Start Now',
        `${isInterruptedRecovery ? 'btn-primary' : 'btn-secondary'} btn-sm btn-start`,
        () => this.executeAction(task.id, 'force-start'),
        companionOffline
          ? `Start Now disabled for ${task.title}: companion is offline`
          : isInterruptedRecovery
            ? `Resume interrupted download ${task.title}`
            : `Start ${task.title} now`,
      );
      if (companionOffline) {
        startBtn.disabled = true;
        startBtn.title = 'Companion is offline. Reconnect the VidDock companion in Settings to start this download.';
      }
      addAction(
        'cancel',
        'Cancel',
        'btn-secondary btn-sm btn-cancel',
        () => this.executeAction(task.id, 'cancel'),
        `Cancel download: ${task.title}`,
      );
      this.appendRemoveButton(actions, task);
    } else if (task.state === 'failed' || task.state === 'cancelled') {
      addAction(
        'retry',
        'Retry',
        'btn-secondary btn-sm btn-retry',
        () => this.executeAction(task.id, 'retry'),
        `Retry download: ${task.title}`,
      );
      this.appendRemoveButton(actions, task);
    }

    header.appendChild(actions);
    card.appendChild(header);

    // Interrupted recovery notice for tasks reset to queued on companion disconnect
    if (task.state === 'queued' && task.interrupted === true) {
      const interruptedNotice = document.createElement('div');
      interruptedNotice.className = 'task-interrupted-notice';
      interruptedNotice.setAttribute('role', 'status');
      interruptedNotice.textContent =
        'Interrupted because the companion disconnected. Reconnect the companion and click Start Now to resume.';
      card.appendChild(interruptedNotice);
    }

    // Error banner if any
    if (task.error || task.errorCode) {
      const errBanner = document.createElement('div');
      errBanner.className = 'task-error-banner';

      const errText = document.createElement('div');
      errText.className = 'task-error-text';
      errText.textContent = `Error: ${getHumanReadableErrorMessage(task.errorCode, task.error)}`;
      errBanner.appendChild(errText);

      const code = task.errorCode;
      if (code === 'NO_FFMPEG') {
        const btnFfmpeg = document.createElement('button');
        btnFfmpeg.className = 'btn-secondary btn-sm btn-error-action';
        btnFfmpeg.textContent = 'Install FFmpeg';
        btnFfmpeg.addEventListener('click', () => {
          chrome.tabs.create({ url: chrome.runtime.getURL('settings/index.html#companion-help-box') });
        });
        errBanner.appendChild(btnFfmpeg);
      } else if (code === 'HTTP_401' || code === 'HTTP_403') {
        const btnReopen = document.createElement('button');
        btnReopen.className = 'btn-secondary btn-sm btn-error-action';
        btnReopen.textContent = 'Reopen Page to Refresh Session';
        btnReopen.addEventListener('click', () => {
          if (task.pageUrl) {
            chrome.tabs.create({ url: task.pageUrl });
          }
        });
        errBanner.appendChild(btnReopen);
      } else if (code === 'SEGMENT_MISSING') {
        const btnRetry = document.createElement('button');
        btnRetry.className = 'btn-secondary btn-sm btn-error-action';
        btnRetry.textContent = 'Retry Download';
        btnRetry.addEventListener('click', () => {
          this.executeAction(task.id, 'retry');
        });
        errBanner.appendChild(btnRetry);
      } else if (code === 'DISK_FULL') {
        const btnClean = document.createElement('button');
        btnClean.className = 'btn-secondary btn-sm btn-error-action';
        btnClean.textContent = 'Clean Work Cache';
        btnClean.addEventListener('click', async () => {
          try {
            await chrome.runtime.sendMessage({ type: 'cacheClear' });
          } catch {}
          chrome.tabs.create({ url: chrome.runtime.getURL('settings/index.html#diagnostic-section') });
        });
        errBanner.appendChild(btnClean);
      }

      card.appendChild(errBanner);
    }

    // Warning banner if any
    this.updateWarningBanner(card, task);

    // Progress Section (determinate, or indeterminate for live/unknown totals)
    card.appendChild(this.buildProgressSection(task));

    return card;
  }

  /** Poster thumbnails are attacker-influenced; only first-party safe URLs get img.src. */
  private createPosterThumbnail(rawUrl: string, task: DownloadTask): HTMLElement {
    const container = document.createElement('div');
    container.className = 'task-thumbnail-container';
    const safeUrl = sanitizePosterUrl(rawUrl, task.pageUrl, task.sourceUrl);
    if (!safeUrl) {
      container.appendChild(this.createThumbnailFallback());
      return container;
    }
    const img = document.createElement('img');
    img.className = 'task-thumbnail';
    img.width = 80;
    img.height = 50;
    img.alt = `Thumbnail for ${task.title}`;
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
    fallback.className = 'task-thumbnail-fallback';
    fallback.setAttribute('aria-hidden', 'true');
    fallback.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="4"/><polygon points="10 9 16 12 10 15 10 9" fill="currentColor" fill-opacity="0.3"/></svg>`;
    return fallback;
  }

  private appendRemoveButton(actions: HTMLElement, task: DownloadTask): void {
    const button = document.createElement('button');
    button.className = 'icon-button btn-remove';
    button.title = 'Remove download';
    button.setAttribute('data-action', 'remove');
    button.setAttribute('aria-label', `Remove download: ${task.title}`);
    button.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;
    button.addEventListener('click', () => this.executeAction(task.id, 'remove'));
    actions.appendChild(button);
  }

  private renderWarningBannerContent(banner: HTMLElement, warnings: readonly string[]): void {
    banner.innerHTML = '';
    const label = document.createElement('span');
    label.className = 'task-warning-label';
    label.textContent = warnings.length === 1 ? 'Warning:' : 'Warnings:';
    banner.appendChild(label);

    if (warnings.length === 1) {
      const text = document.createElement('span');
      text.className = 'task-warning-text';
      text.textContent = warnings[0]!;
      banner.appendChild(text);
    } else {
      const list = document.createElement('ul');
      list.className = 'task-warning-list';
      for (const warning of warnings) {
        const item = document.createElement('li');
        item.textContent = warning;
        list.appendChild(item);
      }
      banner.appendChild(list);
    }
  }

  private updateWarningBanner(card: HTMLElement, task: DownloadTask): void {
    const warnings = (task.warnings ?? []).filter((w) => typeof w === 'string' && w.trim().length > 0);
    let banner = card.querySelector<HTMLElement>('.task-warning-banner');
    if (warnings.length === 0) {
      if (banner) {
        if (typeof banner.remove === 'function') banner.remove();
        else if (banner.parentElement && typeof banner.parentElement.removeChild === 'function') {
          banner.parentElement.removeChild(banner);
        } else {
          banner.classList.add('hidden');
          banner.innerHTML = '';
        }
      }
      return;
    }
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'task-warning-banner';
      banner.setAttribute('role', 'status');
      const progressSection = card.querySelector<HTMLElement>('.task-progress-section');
      if (progressSection && typeof card.insertBefore === 'function') {
        card.insertBefore(banner, progressSection);
      } else {
        card.appendChild(banner);
      }
    }
    banner.classList.remove('hidden');
    this.renderWarningBannerContent(banner, warnings);
  }

  private liveProgressText(task: DownloadTask): string {
    return `Live capture — ${formatBytes(task.progress?.bytesDownloaded)} captured`;
  }

  private indeterminateValueText(task: DownloadTask): string {
    if (task.state === 'processing' || task.state === 'verifying') {
      return task.progress?.stage?.trim() || (task.state === 'processing' ? 'Processing' : 'Verifying');
    }
    return this.liveProgressText(task);
  }

  private indeterminateAriaLabel(task: DownloadTask): string {
    if (task.isLive && task.state !== 'processing' && task.state !== 'verifying') {
      return `Live capture progress for ${task.title}`;
    }
    return `Download progress for ${task.title}`;
  }

  private progressLeftText(task: DownloadTask): string {
    return formatProgressLeft(task);
  }

  private progressRightText(task: DownloadTask): string {
    return formatProgressRight(task);
  }

  private buildProgressSection(task: DownloadTask): HTMLElement {
    const section = document.createElement('div');
    section.className = 'task-progress-section';

    const indeterminate = isIndeterminateProgress(task);
    const track = document.createElement('div');
    track.className = `progress-track${indeterminate ? ' indeterminate' : ''}`;
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');

    const fill = document.createElement('div');
    if (indeterminate) {
      track.setAttribute('aria-valuetext', this.indeterminateValueText(task));
      track.setAttribute('aria-label', this.indeterminateAriaLabel(task));
      fill.className = progressFillClass(task, true);
      fill.style.width = '';
    } else {
      const percent = Math.round(task.progress?.percent || 0);
      track.setAttribute('aria-valuenow', String(percent));
      track.setAttribute('aria-label', `Download progress for ${task.title}`);
      if (task.state === 'failed') track.setAttribute('aria-valuetext', `Failed at ${percent}%`);
      fill.className = progressFillClass(task, false);
      fill.style.width = `${Math.min(100, Math.max(0, task.progress?.percent || 0))}%`;
    }
    track.appendChild(fill);
    section.appendChild(track);

    const metaRow = document.createElement('div');
    metaRow.className = 'task-progress-meta';

    const leftMeta = document.createElement('span');
    leftMeta.className = 'task-progress-left';
    leftMeta.textContent = this.progressLeftText(task);
    metaRow.appendChild(leftMeta);

    const rightMeta = document.createElement('span');
    rightMeta.className = 'task-progress-right';
    rightMeta.textContent = this.progressRightText(task);
    metaRow.appendChild(rightMeta);

    section.appendChild(metaRow);
    return section;
  }

  /** Cheap in-place update for the hot progress path (no focusable DOM replaced). */
  private updateTaskCard(card: HTMLElement, task: DownloadTask): void {
    card.setAttribute('data-task-state', task.state);
    const titleEl = card.querySelector<HTMLElement>('.task-title');
    if (titleEl && titleEl.textContent !== task.title) {
      titleEl.textContent = task.title;
      titleEl.title = task.title;
    }
    this.updateWarningBanner(card, task);
    this.updateProgressSection(card, task);
  }

  private updateProgressSection(card: HTMLElement, task: DownloadTask): void {
    const track = card.querySelector<HTMLElement>('.progress-track');
    const fill = card.querySelector<HTMLElement>('.progress-fill');
    const left = card.querySelector<HTMLElement>('.task-progress-left');
    const right = card.querySelector<HTMLElement>('.task-progress-right');
    const indeterminate = isIndeterminateProgress(task);
    const percent = Math.round(task.progress?.percent || 0);

    if (track) {
      if (indeterminate) {
        track.removeAttribute('aria-valuenow');
        track.setAttribute('aria-valuetext', this.indeterminateValueText(task));
        track.setAttribute('aria-label', this.indeterminateAriaLabel(task));
        track.classList.add('indeterminate');
      } else {
        track.setAttribute('aria-valuenow', String(percent));
        track.setAttribute('aria-label', `Download progress for ${task.title}`);
        track.classList.remove('indeterminate');
        if (task.state === 'failed') track.setAttribute('aria-valuetext', `Failed at ${percent}%`);
        else track.removeAttribute('aria-valuetext');
      }
    }
    if (fill) {
      fill.className = progressFillClass(task, indeterminate);
      fill.style.width = indeterminate ? '' : `${Math.min(100, Math.max(0, task.progress?.percent || 0))}%`;
    }
    if (left) left.textContent = this.progressLeftText(task);
    if (right) right.textContent = this.progressRightText(task);
  }

  private showStatus(message: string, kind: 'success' | 'error' = 'success'): void {
    const el = document.getElementById('dashboard-status');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden', 'dashboard-status-error', 'dashboard-status-success');
    el.classList.add(kind === 'error' ? 'dashboard-status-error' : 'dashboard-status-success');
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    el.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    if (this.statusTimer !== null) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => {
      el.classList.add('hidden');
      this.statusTimer = null;
    }, 6000);
  }

  /** Keep the two clear affordances scoped and in sync with the task snapshot. */
  private updateClearButtons(): void {
    const counts = countFinishedTasks(this.tasks);
    const completedBtn = document.getElementById('btn-clear-completed') as HTMLButtonElement | null;
    if (completedBtn) {
      completedBtn.textContent = 'Clear completed';
      completedBtn.disabled = counts.completed === 0;
    }
    const secondaryBtn = document.getElementById('btn-clear-failed-cancelled') as HTMLButtonElement | null;
    if (secondaryBtn) {
      const failedCancelled = counts.failed + counts.cancelled;
      secondaryBtn.textContent = `Clear failed & cancelled (${failedCancelled})`;
      secondaryBtn.classList.toggle('hidden', failedCancelled === 0);
      secondaryBtn.disabled = failedCancelled === 0;
    }
  }

  private getBulkButton(action: BulkTaskAction): HTMLButtonElement | null {
    const ids: Record<BulkTaskAction, string> = {
      pause: 'btn-bulk-pause',
      resume: 'btn-bulk-resume',
      retry: 'btn-bulk-retry',
      cancel: 'btn-bulk-cancel',
    };
    return document.getElementById(ids[action]) as HTMLButtonElement | null;
  }

  private getFocusedBulkAction(): BulkTaskAction | null {
    if (typeof document === 'undefined') return null;
    const active = document.activeElement;
    if (!active) return null;
    const actions: BulkTaskAction[] = ['pause', 'resume', 'retry', 'cancel'];
    for (const action of actions) {
      if (this.getBulkButton(action) === active) return action;
    }
    return null;
  }

  /**
   * Sync the four queue-wide bulk buttons with live eligible counts.
   * When the currently focused bulk button becomes disabled, move focus predictably
   * to the reciprocal enabled control (or toolbar container) rather than dropping to body.
   */
  private updateBulkButtons(): void {
    const counts = countBulkEligibleTasks(this.tasks);
    const focusedAction = this.getFocusedBulkAction();

    const configs: Array<{ action: BulkTaskAction; label: string; count: number }> = [
      { action: 'pause', label: 'Pause all', count: counts.pausable },
      { action: 'resume', label: 'Resume all', count: counts.resumable },
      { action: 'retry', label: 'Retry failed', count: counts.retryable },
      { action: 'cancel', label: 'Cancel all', count: counts.cancellable },
    ];

    for (const { action, label, count } of configs) {
      const btn = this.getBulkButton(action);
      if (!btn) continue;
      const text = `${label} (${count})`;
      btn.textContent = text;
      btn.setAttribute('aria-label', text);
      btn.disabled = count === 0;
    }

    if (focusedAction) {
      const focusedBtn = this.getBulkButton(focusedAction);
      if (focusedBtn?.disabled) {
        const fallbackOrder: Record<BulkTaskAction, BulkTaskAction[]> = {
          pause: ['resume', 'retry', 'cancel'],
          resume: ['pause', 'retry', 'cancel'],
          retry: ['pause', 'resume', 'cancel'],
          cancel: ['retry', 'pause', 'resume'],
        };
        let moved = false;
        for (const candidate of fallbackOrder[focusedAction]) {
          const btn = this.getBulkButton(candidate);
          if (btn && !btn.disabled) {
            btn.focus?.();
            moved = true;
            break;
          }
        }
        if (!moved) {
          document.getElementById('bulk-actions-toolbar')?.focus?.();
        }
      }
    }
  }

  private async executeBulkAction(action: BulkTaskAction): Promise<void> {
    if (this.bulkActionInFlight) return;
    const counts = countBulkEligibleTasks(this.tasks);

    if (action === 'pause' && counts.pausable === 0) {
      this.showStatus(
        counts.livePausable > 0
          ? `No pausable downloads. ${counts.livePausable} live recording${counts.livePausable === 1 ? '' : 's'} skipped (use Stop & Save).`
          : 'No queued or active downloads to pause.',
      );
      return;
    }
    if (action === 'resume' && counts.resumable === 0) {
      this.showStatus(
        counts.liveResumable > 0
          ? `No resumable downloads. ${counts.liveResumable} live recording${counts.liveResumable === 1 ? '' : 's'} skipped (use Stop & Save).`
          : 'No paused downloads to resume.',
      );
      return;
    }
    if (action === 'retry' && counts.retryable === 0) {
      this.showStatus('No failed downloads to retry.');
      return;
    }
    if (action === 'cancel') {
      if (counts.cancellable === 0) {
        this.showStatus('No active, queued, or paused downloads to cancel.');
        return;
      }
      if (!this.confirmDestructive(cancelAllConfirmation(counts.cancellable))) return;
    }

    const toolbar = document.getElementById('bulk-actions-toolbar');
    this.bulkActionInFlight = true;
    toolbar?.setAttribute('aria-busy', 'true');
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'bulkTaskAction',
        action,
      })) as BgResponse<BulkTaskActionResult> | undefined;

      if (!res || !res.ok) {
        throw new Error(res && !res.ok ? res.error : 'The background service rejected the bulk action.');
      }

      await this.refreshTasks();
      const { message, kind } = formatBulkActionStatus(action, res.data);
      this.showStatus(message, kind);
    } catch (error) {
      this.showStatus(`Bulk action failed: ${describeUiError(error)}`, 'error');
    } finally {
      this.bulkActionInFlight = false;
      toolbar?.removeAttribute('aria-busy');
    }
  }

  private confirmDestructive(message: string): boolean {
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
    return window.confirm(message);
  }

  /** Clear only completed tasks; failed/cancelled diagnostics are left intact. */
  private async clearCompletedDownloads(): Promise<void> {
    const counts = countFinishedTasks(this.tasks);
    if (counts.completed === 0) {
      this.showStatus('No completed downloads to clear.');
      return;
    }
    if (!this.confirmDestructive(completedClearConfirmation(counts.completed))) return;
    await this.sendClearFinished(['completed'], counts.completed);
  }

  /** Clear failed/cancelled only after an exact-count confirmation. */
  private async clearFailedCancelledDownloads(): Promise<void> {
    const counts = countFinishedTasks(this.tasks);
    const total = counts.failed + counts.cancelled;
    if (total === 0) {
      this.showStatus('No failed or cancelled downloads to clear.');
      return;
    }
    if (!this.confirmDestructive(failedCancelledClearConfirmation(counts.failed, counts.cancelled))) return;
    await this.sendClearFinished(['failed', 'cancelled'], total);
  }

  private async sendClearFinished(scopes: ClearFinishedScope[], localCount: number): Promise<void> {
    try {
      // Round-2 background contract; typed locally so this UI does not depend
      // on a shared-type change. The legacy `clearCompleted` is no longer used.
      const message: { type: 'clearFinished'; scopes: ClearFinishedScope[] } = { type: 'clearFinished', scopes };
      const res = (await chrome.runtime.sendMessage(message)) as
        { ok?: boolean; data?: { removed?: number }; error?: string } | undefined;
      if (res && res.ok === false) {
        throw new Error(res.error || 'The background service rejected the clear request.');
      }
      const removed = typeof res?.data?.removed === 'number' ? res.data.removed : localCount;
      this.tasks = this.tasks.filter((task) => !scopes.includes(task.state as ClearFinishedScope));
      this.applyTasks(this.tasks, true);
      this.showStatus(`Removed ${removed} finished download${removed === 1 ? '' : 's'}.`);
    } catch (error) {
      this.showStatus(`Could not clear finished downloads: ${describeUiError(error)}`, 'error');
    }
  }

  /** Ask the background to start a fresh download from a finished task's stored request. */
  private async redownloadTask(task: DownloadTask, button?: HTMLButtonElement): Promise<void> {
    if (button) {
      button.disabled = true;
      button.textContent = 'Starting…';
    }
    try {
      // Message contract owned by the background workstream; typed locally so
      // this UI does not depend on a shared-type change.
      const message: { type: 'redownload'; taskId: string } = { type: 'redownload', taskId: task.id };
      const res = (await chrome.runtime.sendMessage(message)) as { ok?: boolean; error?: string } | undefined;
      if (res && res.ok === false) {
        throw new Error(res.error || 'The background service rejected the re-download request.');
      }
      this.showStatus(`Queued a new download for “${task.title}”.`);
      if (button) {
        button.disabled = false;
        button.textContent = 'Download again';
      }
    } catch (error) {
      this.showStatus(`Could not start a new download: ${describeUiError(error)}`, 'error');
      if (button) {
        button.disabled = false;
        button.textContent = 'Download again';
      }
    }
  }

  private async executeAction(
    taskId: string,
    action: 'pause' | 'resume' | 'cancel' | 'stop' | 'retry' | 'remove' | 'open' | 'reveal' | 'force-start' | 'start',
  ): Promise<void> {
    try {
      await chrome.runtime.sendMessage({
        type: 'taskAction',
        taskId,
        action,
      });
    } catch {}
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    const controller = new DashboardController();
    controller.init();
  });
}
