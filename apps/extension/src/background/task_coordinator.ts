import type {
  BrowserHlsMetadata,
  ClearableTaskScope,
  DownloadTask,
  DualStreamLayout,
  MediaItem,
  NativeDownloadRequest,
  NativeStatus,
  NativeSubtitle,
  NativeTrack,
  OffscreenHlsCancelledEvent,
  OffscreenHlsFailedEvent,
  OffscreenHlsProgressEvent,
  OffscreenHlsReadyEvent,
  Settings,
  StartDownloadParams,
  StorageStatus,
  TaskInfo,
} from '@viddock/shared';
import {
  DEFAULT_SETTINGS,
  applyFilenameTemplate,
  assessBrowserHlsEligibility,
  canTransition,
  emptyProgress,
  isActive,
  isHttpUrl,
  isTerminal,
  sanitizeFilename,
} from '@viddock/shared';
import { collectCookiesForRequest, hlsManifestUrlsForDownload, requestUrlsForDownload } from './cookies.ts';
import { mediaStore } from './media_store.ts';
import { type NativeClient, nativeClient } from './native_client.ts';
import { type OffscreenHlsBridge, offscreenManager } from './offscreen_manager.ts';

const CHROME_POLL_INTERVAL_MS = 750;
const MAX_BUFFERED_DELTAS_PER_ID = 64;
/** Bound best-effort cleanup of a previous host run so retry cannot hang on a dead host. */
const HOST_RUN_CLEANUP_TIMEOUT_MS = 1500;

export class HostNotInstalledError extends Error {
  readonly code = 'HOST_NOT_INSTALLED';

  constructor(message = 'Install the VidDock companion to download HLS, DASH, and Mediasite streams.') {
    super(message);
    this.name = 'HostNotInstalledError';
  }
}
/** Terminal task history is capped; active/queued/paused tasks are never evicted. */
const DEFAULT_TERMINAL_TASK_CAP = 100;
/** Terminal tasks older than this are pruned regardless of the count cap (signed-URL retention). */
const DEFAULT_TERMINAL_TASK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Coalescing window for progress-only persistence (state changes still persist immediately). */
const PERSIST_PROGRESS_WINDOW_MS = 1000;
/** Bounded retry delay after a failed chrome.storage.local write. */
const STORAGE_RETRY_DELAY_MS = 500;
/** Heartbeat cadence while native work is active (keeps the MV3 service worker alive). */
const NATIVE_KEEPALIVE_INTERVAL_MS = 20_000;
const NATIVE_KEEPALIVE_TIMEOUT_MS = 10_000;

export interface TaskCoordinatorOptions {
  /** Maximum number of terminal (completed/failed/cancelled) task records retained. */
  terminalTaskCap?: number;
  /** Maximum age (ms) of a terminal task record before it is pruned. */
  terminalTaskMaxAgeMs?: number;
  /** Optional offscreen bridge override (used by tests). */
  offscreen?: OffscreenHlsBridge;
}

/** New extension-side task id. Must satisfy the protocol's TASK_ID pattern. */
function createTaskId(): string {
  return `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function deepCloneTask(task: DownloadTask): DownloadTask {
  try {
    return structuredClone(task);
  } catch {
    return JSON.parse(JSON.stringify(task)) as DownloadTask;
  }
}

/** Deep clone with request credentials removed. Safe for storage and UI transport. */
export function sanitizeTaskForStorage(task: DownloadTask): DownloadTask {
  const copy = deepCloneTask(task);
  if (copy.request?.headers) {
    delete copy.request.headers.cookie;
    delete copy.request.headers.cookies;
  }
  return copy;
}

/** UI-facing copy. Identical to storage sanitization: credentials never leave memory. */
export function sanitizeTaskForUi(task: DownloadTask): DownloadTask {
  return sanitizeTaskForStorage(task);
}

/** Query parameters that commonly carry credentials or signatures; removed from long-term storage. */
const CREDENTIAL_QUERY_PARAM_PATTERN = /^(token|sig|signature|expires|exp|auth|key|policy|x-amz-.+)$/i;

/**
 * Native work that justifies the periodic watchdog alarm. Only work the alarm can actually act on
 * counts: active tasks, and queued tasks marked interrupted (which need a fresh host run). A user-
 * paused task has nothing to recover, and a plain queued task is resumed on host reconnect — counting
 * either would wake the service worker every 60 s forever (the PERF-2 failure mode).
 */
export function isWatchdogRelevantTask(task: Pick<DownloadTask, 'engine' | 'state' | 'interrupted'>): boolean {
  if (task.engine !== 'native') return false;
  return isActive(task.state) || (task.state === 'queued' && task.interrupted === true);
}

/** Remove credential-ish query parameters from a URL. Non-URL values are returned unchanged. */
export function redactUrlCredentials(raw: string | undefined): string | undefined {
  if (!raw) return raw;
  try {
    const url = new URL(raw);
    let changed = false;
    for (const name of Array.from(url.searchParams.keys())) {
      if (CREDENTIAL_QUERY_PARAM_PATTERN.test(name)) {
        url.searchParams.delete(name);
        changed = true;
      }
    }
    return changed ? url.toString() : raw;
  } catch {
    return raw;
  }
}

/**
 * Persisted copy for terminal tasks: cookies are already stripped and signed/credential query
 * parameters are removed so completed history does not retain reusable tokens indefinitely.
 * The in-memory record (used for resume/re-download in this service-worker lifetime) is untouched;
 * re-downloading after a restart may require re-opening the source page to mint fresh tokens.
 */
export function sanitizeTerminalTaskForStorage(task: DownloadTask): DownloadTask {
  const copy = sanitizeTaskForStorage(task);
  copy.sourceUrl = redactUrlCredentials(copy.sourceUrl) ?? copy.sourceUrl;
  copy.pageUrl = redactUrlCredentials(copy.pageUrl) ?? copy.pageUrl;
  if (copy.request) {
    for (const track of copy.request.tracks) {
      track.url = redactUrlCredentials(track.url) ?? track.url;
      if (track.type === 'hls') {
        if (track.variantUrl) track.variantUrl = redactUrlCredentials(track.variantUrl);
        if (track.audioUrl) track.audioUrl = redactUrlCredentials(track.audioUrl);
      }
    }
    for (const subtitle of copy.request.subtitles) {
      subtitle.url = redactUrlCredentials(subtitle.url) ?? subtitle.url;
    }
    if (copy.request.headers?.referer) {
      copy.request.headers.referer = redactUrlCredentials(copy.request.headers.referer);
    }
  }
  if (copy.browserHls) {
    if (copy.browserHls.variantUrl) copy.browserHls.variantUrl = redactUrlCredentials(copy.browserHls.variantUrl);
    if (copy.browserHls.audioUrl) copy.browserHls.audioUrl = redactUrlCredentials(copy.browserHls.audioUrl);
  }
  return copy;
}

function siteFromPageUrl(pageUrl: string): string | undefined {
  try {
    return new URL(pageUrl).hostname;
  } catch {
    return undefined;
  }
}

function selectedAudioTrack(
  item: MediaItem,
  audioId: string | undefined,
): MediaItem['audioTracks'][number] | undefined {
  return (
    item.audioTracks.find((track) => track.id === audioId) ||
    item.audioTracks.find((track) => track.isDefault) ||
    item.audioTracks[0]
  );
}

/** HLS variant refs are only usable when they are absolute http(s) URLs, not the manifest itself. */
function hlsVariantUrl(item: MediaItem, ref: string | undefined): string | undefined {
  if (!ref || ref === item.url) return undefined;
  return isHttpUrl(ref) ? ref : undefined;
}

/** DASH video refs are representation ids, never URLs, and never the manifest URL itself. */
function dashVideoRepId(item: MediaItem, ref: string | undefined): string | undefined {
  if (!ref || ref === item.url || isHttpUrl(ref)) return undefined;
  return ref;
}

function dashAudioRepId(item: MediaItem, ref: string | undefined): string | undefined {
  if (!ref || ref === item.url || isHttpUrl(ref)) return undefined;
  return ref;
}

function absoluteAudioUrl(item: MediaItem, ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  if (isHttpUrl(ref)) return ref;
  try {
    const resolved = new URL(ref, item.url).toString();
    return isHttpUrl(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function filterSubtitles(subtitles: MediaItem['subtitles'], subtitleIds: string[] | undefined): MediaItem['subtitles'] {
  if (subtitleIds === undefined) return subtitles;
  const allowed = new Set(subtitleIds);
  return subtitles.filter((subtitle) => allowed.has(subtitle.id));
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Host-run generation id. Must satisfy the protocol's TASK_ID pattern. */
function createRunId(): string {
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Referers must never carry page query strings or fragments (signed-token leak). */
function buildReferer(pageUrl: string | undefined): string | undefined {
  if (!pageUrl) return undefined;
  try {
    const url = new URL(pageUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return pageUrl;
    return `${url.origin}${url.pathname}`;
  } catch {
    // Preserve legacy/opaque values; callers only need to avoid leaking parsed URL tokens.
    return pageUrl;
  }
}

export class TaskCoordinator {
  private tasks = new Map<string, DownloadTask>();
  private uiPorts = new Set<chrome.runtime.Port>();
  private settings: Settings = { ...DEFAULT_SETTINGS };
  private initPromise: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private chromePollTimer: ReturnType<typeof setInterval> | null = null;
  private chromeRefreshInFlight = false;
  private chromeDeltaBuffer = new Map<number, chrome.downloads.DownloadDelta[]>();
  private chromeSamples = new Map<string, { bytes: number; at: number }>();
  /** In-flight completion metadata backfills; tests await these through flushPersistence(). */
  private chromeBackfills = new Set<Promise<void>>();
  private cancelledByUser = new Set<string>();
  /** Per-task operation chain: start/retry runs do not interleave with each other. */
  private taskOperations = new Map<string, Promise<void>>();
  /** Incremented whenever a task's in-flight start must be abandoned. */
  private taskGenerations = new Map<string, number>();
  private nativeConnected = false;
  private configSynced = false;
  /** Pending coalesced progress-only write (see schedulePersistTasks). */
  private persistProgressTimer: ReturnType<typeof setTimeout> | null = null;
  /** Heartbeat interval kept only while a native download is active. */
  private nativeKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  /** Tasks a recovery pass is currently resuming (prevents duplicate download.start). */
  private resumeInFlight = new Set<string>();
  /**
   * Tasks whose native start is still being provisioned (persist → cookie collection → send).
   * A watchdog/reconnect recovery pass must not submit a second download.start for these.
   */
  private provisioningTasks = new Set<string>();
  /** Tasks whose download.start was submitted but not yet acknowledged by a host update. */
  private nativeStartsPending = new Set<string>();
  /** notificationId -> taskId for action buttons (cleared when the task leaves history). */
  private notificationTaskIds = new Map<string, string>();
  /** Listeners notified when background resource use may have changed (watchdog gating). */
  private workStateListeners = new Set<() => void>();
  /** Last emitted resource signature so progress ticks cannot churn the watchdog alarm. */
  private workStateSignature = '';
  private readonly terminalTaskCap: number;
  private readonly terminalTaskMaxAgeMs: number;
  /** chrome.storage.local write health, surfaced to UI snapshots so data-loss is not silent. */
  private storageHealthy = true;
  private persistWarning: string | undefined;
  private readonly offscreen: OffscreenHlsBridge;

  constructor(
    private client: NativeClient = nativeClient,
    options: TaskCoordinatorOptions = {},
  ) {
    this.terminalTaskCap = Math.max(1, options.terminalTaskCap ?? DEFAULT_TERMINAL_TASK_CAP);
    this.terminalTaskMaxAgeMs = Math.max(1, options.terminalTaskMaxAgeMs ?? DEFAULT_TERMINAL_TASK_MAX_AGE_MS);
    this.offscreen = options.offscreen ?? offscreenManager;
    this.client.onTaskUpdate?.((taskInfo) => this.handleNativeTaskUpdate(taskInfo));
    this.client.onStatusChange?.((status) => this.handleNativeStatus(status));
  }

  /** Current storage-write health, included in UI snapshots and `getState` responses. */
  getStorageStatus(): StorageStatus {
    return this.storageHealthy ? { healthy: true } : { healthy: false, warning: this.persistWarning };
  }

  /**
   * Observe background-resource changes (native work / host port) so the watchdog alarm can be
   * armed only while it is useful. Returns an unsubscribe function.
   */
  onWorkStateChange(listener: () => void): () => void {
    this.workStateListeners.add(listener);
    return () => this.workStateListeners.delete(listener);
  }

  private emitWorkStateChange(): void {
    for (const listener of this.workStateListeners) {
      try {
        listener();
      } catch {}
    }
  }

  /** Emit only when the amount of watchdog-relevant native work actually changed. */
  private emitWorkStateChangeIfChanged(): void {
    const nativeWork = Array.from(this.tasks.values()).filter(isWatchdogRelevantTask).length;
    const signature = `${nativeWork}|${this.nativeConnected}`;
    if (signature === this.workStateSignature) return;
    this.workStateSignature = signature;
    this.emitWorkStateChange();
  }

  private taskGeneration(taskId: string): number {
    return this.taskGenerations.get(taskId) ?? 0;
  }

  private bumpTaskGeneration(taskId: string): number {
    const next = this.taskGeneration(taskId) + 1;
    this.taskGenerations.set(taskId, next);
    return next;
  }

  private generationChanged(taskId: string, generation: number): boolean {
    return this.taskGeneration(taskId) !== generation;
  }

  /** A brand-new start must stop if the user cancelled while it was provisioning. */
  private startInvalidated(taskId: string, generation: number): boolean {
    return this.cancelledByUser.has(taskId) || this.generationChanged(taskId, generation);
  }

  /** Serialize mutations for one task without blocking cancellations on a slow start. */
  private queueTaskOperation<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.taskOperations.get(taskId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const gate = result.then(
      () => undefined,
      () => undefined,
    );
    this.taskOperations.set(taskId, gate);
    void gate.then(() => {
      if (this.taskOperations.get(taskId) === gate) this.taskOperations.delete(taskId);
    });
    return result;
  }

  /** Bound a best-effort cleanup RPC even if the client ignores its own timeout parameter. */
  private async awaitCleanup(request: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, HOST_RUN_CLEANUP_TIMEOUT_MS);
    });
    try {
      await Promise.race([
        request.then(
          () => undefined,
          () => undefined,
        ),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Cancel and remove a previous host-side run so a retry cannot be ignored as a duplicate. */
  private async cancelHostRun(taskId: string): Promise<void> {
    try {
      await this.awaitCleanup(
        this.client.sendRequest({ type: 'download.cancel', taskId }, HOST_RUN_CLEANUP_TIMEOUT_MS),
      );
    } catch {}
    try {
      await this.awaitCleanup(
        this.client.sendRequest({ type: 'download.remove', taskId }, HOST_RUN_CLEANUP_TIMEOUT_MS),
      );
    } catch {}
  }

  init(): Promise<void> {
    if (!this.initPromise) {
      // Set the promise before any await so concurrent callers share the same hydration.
      this.initPromise = this.hydrate();
    }
    return this.initPromise;
  }

  private async hydrate(): Promise<void> {
    try {
      const stored = await chrome.storage.local.get(['settings', 'tasks']);
      if (stored.settings && typeof stored.settings === 'object') {
        this.settings = { ...DEFAULT_SETTINGS, ...(stored.settings as Partial<Settings>) };
      }
      if (stored.tasks && typeof stored.tasks === 'object') {
        const entries: [string, DownloadTask][] = Array.isArray(stored.tasks)
          ? stored.tasks.filter(Boolean).map((task: DownloadTask) => [task.id, task] as const)
          : (Object.entries(stored.tasks) as [string, DownloadTask][]);

        for (const [id, storedTask] of entries) {
          if (!storedTask || typeof storedTask !== 'object') continue;
          // Drop legacy credentials before anything enters memory; they are rehydrated on demand.
          const task = sanitizeTaskForStorage(storedTask);
          const taskId = task.id || id;
          if (!task.id) task.id = taskId;
          if (isActive(task.state)) {
            task.state = 'queued';
            task.interrupted = true;
            if (task.progress) {
              task.progress.bytesPerSec = 0;
              task.progress.etaMs = undefined;
            }
            task.updatedAt = Date.now();
          }
          this.tasks.set(taskId, task);
        }

        if (entries.length > 0) {
          // Re-persist the scrubbed snapshot immediately.
          await this.persistTasks();
        }
      }
    } catch {}

    try {
      this.nativeConnected = Boolean(this.client.getStatus?.().connected);
    } catch {
      this.nativeConnected = false;
    }

    await this.reconcileChromeTasks();
    await this.syncActiveBadges();
    if (this.nativeConnected) this.syncNativeConfig();
  }

  registerUiPort(port: chrome.runtime.Port): void {
    this.uiPorts.add(port);
    port.onDisconnect.addListener(() => {
      this.uiPorts.delete(port);
      this.updateChromePolling();
    });

    void (async () => {
      await this.init();
      if (!this.uiPorts.has(port)) return;
      await this.refreshChromeProgress();
      if (!this.uiPorts.has(port)) return;
      this.postSnapshot(port);
      this.updateChromePolling();
    })().catch(() => {});
  }

  private postSnapshot(port: chrome.runtime.Port): void {
    try {
      port.postMessage({
        type: 'snapshot',
        tasks: this.getTasks(),
        settings: { ...this.settings },
        storage: this.getStorageStatus(),
        native: this.client.getStatus(),
      });
    } catch {
      this.uiPorts.delete(port);
      this.updateChromePolling();
    }
  }

  getTasks(): DownloadTask[] {
    return Array.from(this.tasks.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((task) => sanitizeTaskForUi(task));
  }

  getTask(id: string): DownloadTask | undefined {
    // Internal/test accessor: the in-memory task keeps credentials for this SW lifetime.
    // UI-facing paths must use getTasks()/broadcast snapshots, which sanitize copies.
    return this.tasks.get(id);
  }

  async getSettings(): Promise<Settings> {
    await this.init();
    return { ...this.settings };
  }

  async setSettings(partial: Partial<Settings>): Promise<Settings> {
    await this.init();
    this.settings = { ...this.settings, ...partial };
    try {
      await this.writeStorage({ settings: this.settings });
    } catch {}

    if (partial.maxSimultaneous !== undefined) {
      this.configSynced = false;
      this.syncNativeConfig();
    }

    return { ...this.settings };
  }

  async startDownload(params: StartDownloadParams): Promise<{ taskId: string }> {
    await this.init();
    const item = await mediaStore.getItemById(params.itemId);
    if (!item) {
      throw new Error(`Media item ${params.itemId} not found`);
    }

    const audioOnly =
      (params as { selectedQuality?: string }).selectedQuality === 'audio-only' || params.qualityId === 'audio-only';
    const layout = params.layout || item.layout || this.settings.dualStreamLayout || 'side-by-side';
    const canUseChrome = item.kind === 'direct' && !audioOnly && this.settings.directViaChrome;
    const browserHlsCheck = assessBrowserHlsEligibility(item, {
      qualityId: params.qualityId,
      audioId: params.audioId,
      audioOnly,
      allowSeparateFeed: layout === 'separate',
    });
    const canUseBrowserHls = !this.nativeConnected && this.offscreen.isAvailable() && browserHlsCheck.eligible;
    const nativeStatus = this.client.getStatus?.();
    if (!canUseChrome && !canUseBrowserHls && !this.nativeConnected && nativeStatus?.error) {
      if (item.kind === 'hls' && browserHlsCheck.reason === 'split-audio') {
        throw new HostNotInstalledError(
          'This HLS stream has separate video and audio tracks. Install the VidDock companion for audio-video muxing.',
        );
      }
      if (item.isLive) {
        throw new HostNotInstalledError('Install the VidDock companion to record live streams.');
      }
      throw new HostNotInstalledError();
    }

    if (item.groupId) {
      const tabMedia = await mediaStore.getTabMedia(item.tabId);
      const groupItems = tabMedia.filter((m) => m.groupId === item.groupId);

      if (groupItems.length > 1) {
        if (layout === 'separate') {
          let firstTaskId = '';
          for (const feedItem of groupItems) {
            const { taskId } = await this.startSingleStreamDownload(
              feedItem,
              {
                ...params,
                itemId: feedItem.id,
                qualityId: feedItem.id === item.id ? params.qualityId : undefined,
                layout: 'separate',
              },
              'separate',
            );
            if (!firstTaskId) firstTaskId = taskId;
          }
          return { taskId: firstTaskId };
        } else {
          return this.startBundledMediasiteDownload(item, groupItems, params, layout);
        }
      }
    }

    return this.startSingleStreamDownload(item, params, layout);
  }

  private async startBundledMediasiteDownload(
    primaryItem: MediaItem,
    groupItems: MediaItem[],
    params: StartDownloadParams,
    layout: DualStreamLayout,
  ): Promise<{ taskId: string }> {
    const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const selectedQuality = primaryItem.qualities.find((q) => q.id === params.qualityId) ?? primaryItem.qualities[0];
    const qualityLabel = selectedQuality?.label || 'Default';

    const presentationTitle =
      primaryItem.title.replace(/ - (Primary video|Secondary video|Slides|Audio|Presentation video).*$/i, '').trim() ||
      primaryItem.title;

    const safeBaseName = applyFilenameTemplate(this.settings.filenameTemplate, {
      title: presentationTitle,
      quality: qualityLabel,
      id: taskId,
      site: siteFromPageUrl(primaryItem.pageUrl),
    });

    const videoItems = groupItems.filter((m) => m.hasVideo);
    const audioItems = groupItems.filter((m) => !m.hasVideo && m.hasAudio);

    const getScore = (m: MediaItem) => {
      const text = `${m.trackLabel || ''} ${m.title || ''}`;
      let score = 0;
      if (/slide|presentation|screen|content|secondary|type\s*1/i.test(text)) score += 100;
      if (/camera|presenter|primary|type\s*0/i.test(text)) score -= 100;
      return score;
    };

    if (layout === 'pip' && videoItems.length >= 2) {
      videoItems.sort((a, b) => getScore(b) - getScore(a));
    } else if (layout === 'side-by-side' && videoItems.length > 2) {
      const sorted = [...videoItems].sort((a, b) => getScore(b) - getScore(a));
      const slidesItem = sorted[0]!;
      const cameraItem = sorted[sorted.length - 1]!;
      const rest = sorted.slice(1, -1);
      videoItems.length = 0;
      videoItems.push(cameraItem, slidesItem, ...rest);
    }

    const tracks: NativeTrack[] = [];
    for (const vItem of videoItems) {
      const q =
        vItem.id === primaryItem.id
          ? (vItem.qualities.find((x) => x.id === params.qualityId) ?? vItem.qualities[0])
          : vItem.qualities[0];
      const selectedAudio = vItem.audioTracks.find((a) => a.id === params.audioId);
      const audioUrl = absoluteAudioUrl(vItem, selectedAudio?.ref);
      const audioRepId = dashAudioRepId(vItem, selectedAudio?.ref);

      if (vItem.kind === 'hls') {
        tracks.push({
          type: 'hls',
          url: vItem.url,
          variantUrl: hlsVariantUrl(vItem, q?.ref),
          audioUrl,
          label: vItem.trackLabel || vItem.title,
        });
      } else if (vItem.kind === 'dash') {
        tracks.push({
          type: 'dash',
          url: vItem.url,
          videoRepId: dashVideoRepId(vItem, q?.ref),
          audioRepId,
          label: vItem.trackLabel || vItem.title,
        });
      } else {
        tracks.push({
          type: 'direct',
          url: vItem.url,
          label: vItem.trackLabel || vItem.title,
        });
      }
    }

    for (const aItem of audioItems) {
      if (aItem.kind === 'hls') {
        tracks.push({
          type: 'hls',
          url: aItem.url,
          label: aItem.trackLabel || 'Audio',
          audioOnly: true,
        });
      } else if (aItem.kind === 'dash') {
        tracks.push({
          type: 'dash',
          url: aItem.url,
          label: aItem.trackLabel || 'Audio',
          audioOnly: true,
        });
      } else {
        tracks.push({
          type: 'direct',
          url: aItem.url,
          label: aItem.trackLabel || 'Audio',
          audioOnly: true,
        });
      }
    }

    const subtitlesMap = new Map<string, NativeSubtitle>();
    const allowedSubtitleIds = params.subtitleIds === undefined ? undefined : new Set(params.subtitleIds);
    for (const gi of groupItems) {
      for (const subtitle of gi.subtitles) {
        if (allowedSubtitleIds && !allowedSubtitleIds.has(subtitle.id)) continue;
        if (!subtitlesMap.has(subtitle.url)) {
          subtitlesMap.set(subtitle.url, {
            url: subtitle.url,
            language: subtitle.language,
            label: subtitle.label,
          });
        }
      }
    }
    const subtitles = Array.from(subtitlesMap.values());

    const maxDuration = Math.max(...groupItems.map((g) => g.durationSec || 0), primaryItem.durationSec || 0);

    const runId = createRunId();
    const nativeRequest: NativeDownloadRequest = {
      taskId,
      runId,
      title: presentationTitle,
      fileName: safeBaseName,
      outputDir: this.settings.outputDir || undefined,
      container: params.container || this.settings.container,
      tracks,
      subtitles,
      subtitleMode: this.settings.subtitleMode,
      headers: {
        referer: buildReferer(primaryItem.pageUrl),
      },
      options: {
        segmentConcurrency: this.settings.segmentConcurrency,
        maxRetries: this.settings.maxRetries,
        retryBaseMs: this.settings.retryBaseMs,
        segmentToleranceRate: this.settings.segmentToleranceRate,
      },
      expectedDurationSec: maxDuration > 0 ? maxDuration : undefined,
      layout,
    };

    const task: DownloadTask = {
      id: taskId,
      runId,
      engine: 'native',
      kind: primaryItem.kind,
      title: presentationTitle,
      sourceUrl: primaryItem.url,
      pageUrl: primaryItem.pageUrl,
      qualityLabel,
      thumbnail: primaryItem.thumbnail,
      state: 'queued',
      progress: emptyProgress(),
      request: nativeRequest,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.provisioningTasks.add(taskId);
    this.tasks.set(taskId, task);
    const generation = this.taskGeneration(taskId);
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();

    await this.queueTaskOperation(taskId, async () => {
      await this.persistTasks();
      if (this.startInvalidated(taskId, generation)) return;

      await this.attachCookies(nativeRequest);
      if (this.startInvalidated(taskId, generation)) return;

      task.updatedAt = Date.now();
      await this.persistTasks();
      if (this.startInvalidated(taskId, generation)) return;

      this.nativeStartsPending.add(taskId);
      this.client
        .sendRequest({
          type: 'download.start',
          request: nativeRequest,
        })
        .catch((err: unknown) => {
          this.handleNativeStartError(task, err, runId);
        });
    }).finally(() => this.provisioningTasks.delete(taskId));

    return { taskId };
  }

  private async startSingleStreamDownload(
    item: MediaItem,
    params: StartDownloadParams,
    layout?: DualStreamLayout,
  ): Promise<{ taskId: string }> {
    const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const isAudioOnly =
      (params as { selectedQuality?: string }).selectedQuality === 'audio-only' || params.qualityId === 'audio-only';
    const selectedQuality = item.qualities.find((q) => q.id === params.qualityId) ?? item.qualities[0];
    const qualityLabel = isAudioOnly ? 'Audio' : selectedQuality?.label || 'Default';
    const safeBaseName = applyFilenameTemplate(this.settings.filenameTemplate, {
      title: item.title,
      quality: qualityLabel,
      id: taskId,
      site: siteFromPageUrl(item.pageUrl),
    });

    // Determine engine: companion takes precedence when connected so users get lossless remuxing.
    const isDirect = item.kind === 'direct';
    const browserHlsEligible =
      !this.nativeConnected &&
      this.offscreen.isAvailable() &&
      assessBrowserHlsEligibility(item, {
        qualityId: params.qualityId,
        audioId: params.audioId,
        audioOnly: isAudioOnly,
        allowSeparateFeed: layout === 'separate',
      }).eligible;

    if (browserHlsEligible) {
      const primaryAudio = isAudioOnly ? selectedAudioTrack(item, params.audioId) : undefined;
      const browserHls: BrowserHlsMetadata = {
        variantUrl: !isAudioOnly ? hlsVariantUrl(item, selectedQuality?.ref) : undefined,
        audioUrl: isAudioOnly ? absoluteAudioUrl(item, primaryAudio?.ref) : undefined,
        audioOnly: isAudioOnly || undefined,
        fileName: safeBaseName,
      };
      return this.startBrowserHlsDownload(item, qualityLabel, browserHls);
    }

    const engine: 'chrome' | 'native' = !isAudioOnly && isDirect && this.settings.directViaChrome ? 'chrome' : 'native';

    if (engine === 'chrome' && typeof chrome !== 'undefined' && chrome.downloads) {
      const fileName = this.chromeFileName(
        {
          id: taskId,
          title: item.title,
          qualityLabel,
          pageUrl: item.pageUrl,
          sourceUrl: item.url,
        },
        item.mimeType,
      );

      // Insert the task before starting the download so early DownloadDeltas can be buffered.
      const task: DownloadTask = {
        id: taskId,
        engine: 'chrome',
        kind: item.kind,
        title: item.title,
        sourceUrl: item.url,
        pageUrl: item.pageUrl,
        qualityLabel,
        thumbnail: item.thumbnail,
        state: 'preparing',
        progress: emptyProgress(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.tasks.set(taskId, task);
      const generation = this.taskGeneration(taskId);
      this.broadcastTaskUpdate(task);
      this.syncActiveBadges();

      await this.queueTaskOperation(taskId, async () => {
        await this.persistTasks();
        if (this.startInvalidated(taskId, generation)) return;

        try {
          const downloadId = await chrome.downloads.download({
            url: item.url,
            filename: fileName,
            saveAs: false,
          });
          if (this.startInvalidated(taskId, generation)) {
            // Cancelled while Chrome was creating the download: stop it before it writes bytes.
            await chrome.downloads.cancel(downloadId).catch(() => {});
            return;
          }
          task.chromeDownloadId = downloadId;
          task.state = 'downloading';
          task.updatedAt = Date.now();
          this.flushChromeDeltas(task);
          await this.persistTasks();
          if (this.startInvalidated(taskId, generation)) return;
          this.broadcastTaskUpdate(task);
          this.updateChromePolling();
        } catch (err: unknown) {
          if (!this.startInvalidated(taskId, generation)) {
            task.state = 'failed';
            task.error = err instanceof Error ? err.message : String(err);
          }
          task.updatedAt = Date.now();
          await this.persistTasks();
          this.broadcastTaskUpdate(task);
          this.syncActiveBadges();
          this.updateChromePolling();
        }
      });
      return { taskId };
    }

    // Engine: native companion
    const pageUrl = item.pageUrl || '';
    const tracks: NativeTrack[] = [];

    if (isAudioOnly) {
      const primaryAudio = selectedAudioTrack(item, params.audioId);

      if (item.kind === 'hls') {
        const audioUrl = absoluteAudioUrl(item, primaryAudio?.ref);
        tracks.push({
          type: 'hls',
          url: audioUrl ?? item.url,
          ...(audioUrl && audioUrl !== item.url ? { audioUrl } : {}),
          label: 'Audio',
          audioOnly: true,
        });
      } else if (item.kind === 'dash') {
        if (item.hasVideo && !primaryAudio) {
          throw new Error('This stream has no separate audio track');
        }
        // An audio-only DASH manifest has no renditions: the manifest itself is the audio source.
        const audioRef = item.hasVideo ? primaryAudio?.ref : (selectedQuality?.ref ?? primaryAudio?.ref);
        tracks.push({
          type: 'dash',
          url: item.url,
          audioRepId: dashAudioRepId(item, audioRef),
          label: 'Audio',
          audioOnly: true,
        });
      } else {
        const directAudioUrl = absoluteAudioUrl(item, primaryAudio?.ref);
        if (directAudioUrl) {
          tracks.push({
            type: 'direct',
            url: directAudioUrl,
            label: 'Audio',
            audioOnly: true,
          });
        } else if (!item.hasVideo) {
          tracks.push({
            type: 'direct',
            url: item.url,
            label: 'Audio',
            audioOnly: true,
          });
        } else {
          throw new Error('This stream has no separate audio track');
        }
      }
    } else if (item.kind === 'hls') {
      const selectedAudio = item.audioTracks.find((a) => a.id === params.audioId);
      tracks.push({
        type: 'hls',
        url: item.url,
        variantUrl: hlsVariantUrl(item, selectedQuality?.ref),
        audioUrl: absoluteAudioUrl(item, selectedAudio?.ref),
        label: item.trackLabel,
      });
    } else if (item.kind === 'dash') {
      const selectedAudio = item.audioTracks.find((a) => a.id === params.audioId);
      tracks.push({
        type: 'dash',
        url: item.url,
        videoRepId: dashVideoRepId(item, selectedQuality?.ref),
        audioRepId: dashAudioRepId(item, selectedAudio?.ref),
        label: item.trackLabel,
      });
    } else {
      tracks.push({
        type: 'direct',
        url: item.url,
        label: item.trackLabel,
      });
    }

    const subtitles: NativeSubtitle[] = filterSubtitles(item.subtitles, params.subtitleIds).map((subtitle) => ({
      url: subtitle.url,
      language: subtitle.language,
      label: subtitle.label,
    }));

    const runId = createRunId();
    const nativeRequest: NativeDownloadRequest = {
      taskId,
      runId,
      title: item.title,
      fileName: safeBaseName,
      outputDir: this.settings.outputDir || undefined,
      container: isAudioOnly ? params.container || 'auto' : params.container || this.settings.container,
      tracks,
      subtitles,
      subtitleMode: this.settings.subtitleMode,
      headers: {
        referer: buildReferer(pageUrl),
      },
      options: {
        segmentConcurrency: this.settings.segmentConcurrency,
        maxRetries: this.settings.maxRetries,
        retryBaseMs: this.settings.retryBaseMs,
        segmentToleranceRate: this.settings.segmentToleranceRate,
        liveMode: params.liveMode ?? (item.isLive ? 'dvr' : undefined),
        liveDurationSeconds: params.liveDurationSeconds,
      },
      expectedDurationSec: item.durationSec,
      layout: layout || params.layout || item.layout || 'multi-track',
    };

    const task: DownloadTask = {
      id: taskId,
      runId,
      engine: 'native',
      kind: item.kind,
      title: item.title,
      sourceUrl: item.url,
      pageUrl,
      qualityLabel,
      thumbnail: item.thumbnail,
      state: 'queued',
      progress: emptyProgress(),
      request: nativeRequest,
      isLive: item.isLive,
      liveMode: params.liveMode ?? (item.isLive ? 'dvr' : undefined),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Make the task visible before cookie collection so Cancel can interrupt provisioning.
    this.provisioningTasks.add(taskId);
    this.tasks.set(taskId, task);
    const generation = this.taskGeneration(taskId);
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();

    await this.queueTaskOperation(taskId, async () => {
      await this.persistTasks();
      if (this.startInvalidated(taskId, generation)) return;

      await this.attachCookies(nativeRequest);
      if (this.startInvalidated(taskId, generation)) return;

      task.updatedAt = Date.now();
      await this.persistTasks();
      if (this.startInvalidated(taskId, generation)) return;

      this.nativeStartsPending.add(taskId);
      this.client
        .sendRequest({
          type: 'download.start',
          request: nativeRequest,
        })
        .catch((err: unknown) => {
          this.handleNativeStartError(task, err, runId);
        });
    }).finally(() => this.provisioningTasks.delete(taskId));

    return { taskId };
  }

  private isBrowserHlsTask(task: Pick<DownloadTask, 'engine' | 'kind'>): boolean {
    return task.engine === 'chrome' && task.kind === 'hls';
  }

  private async startBrowserHlsDownload(
    item: MediaItem,
    qualityLabel: string,
    browserHls: BrowserHlsMetadata,
  ): Promise<{ taskId: string }> {
    const taskId = createTaskId();
    const runId = createRunId();

    const task: DownloadTask = {
      id: taskId,
      runId,
      engine: 'chrome',
      kind: 'hls',
      title: item.title,
      sourceUrl: item.url,
      pageUrl: item.pageUrl || '',
      qualityLabel,
      thumbnail: item.thumbnail,
      state: 'preparing',
      progress: emptyProgress(),
      browserHls,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.tasks.set(taskId, task);
    const generation = this.taskGeneration(taskId);
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();

    await this.queueTaskOperation(taskId, async () => {
      await this.persistTasks();
      if (this.startInvalidated(taskId, generation)) return;

      try {
        await this.offscreen.startJob({
          target: 'offscreen',
          type: 'offscreen.hls.start',
          taskId,
          runId,
          url: item.url,
          variantUrl: browserHls.variantUrl,
          audioUrl: browserHls.audioUrl,
          audioOnly: browserHls.audioOnly,
          fileName: browserHls.fileName || sanitizeFilename(item.title),
          options: {
            segmentConcurrency: this.settings.segmentConcurrency,
            maxRetries: this.settings.maxRetries,
            retryBaseMs: this.settings.retryBaseMs,
          },
        });
      } catch (err: unknown) {
        if (!this.startInvalidated(taskId, generation)) {
          task.state = 'failed';
          task.error = err instanceof Error ? err.message : String(err);
          task.errorCode = 'OFFSCREEN_START_FAILED';
        }
        task.updatedAt = Date.now();
        await this.persistTasks();
        this.broadcastTaskUpdate(task);
        this.syncActiveBadges();
      }
    });

    return { taskId };
  }

  private async restartBrowserHlsTask(task: DownloadTask, generation: number): Promise<void> {
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;
    if (!this.offscreen.isAvailable()) {
      task.state = 'failed';
      task.error = 'Browser HLS download engine is unavailable.';
      task.errorCode = 'OFFSCREEN_UNAVAILABLE';
      task.updatedAt = Date.now();
      await this.persistTasks();
      this.broadcastTaskUpdate(task);
      this.syncActiveBadges();
      return;
    }

    const previousDownloadId = task.chromeDownloadId;
    if (previousDownloadId !== undefined) this.chromeDeltaBuffer.delete(previousDownloadId);
    const previousRunId = task.runId;
    const runId = createRunId();
    task.runId = runId;
    task.chromeDownloadId = undefined;
    task.state = 'preparing';
    task.error = undefined;
    task.errorCode = undefined;
    task.interrupted = false;
    task.progress = emptyProgress();
    task.updatedAt = Date.now();

    if (previousRunId) {
      await this.offscreen.cancelJob(task.id, previousRunId).catch(() => {});
    }
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;

    await this.persistTasks();
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;

    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();

    const safeBaseName =
      task.browserHls?.fileName ||
      applyFilenameTemplate(this.settings.filenameTemplate, {
        title: task.title,
        quality: task.qualityLabel || 'Default',
        id: task.id,
        site: siteFromPageUrl(task.pageUrl),
      });

    this.cancelledByUser.delete(task.id);
    try {
      await this.offscreen.startJob({
        target: 'offscreen',
        type: 'offscreen.hls.start',
        taskId: task.id,
        runId,
        url: task.sourceUrl,
        variantUrl: task.browserHls?.variantUrl,
        audioUrl: task.browserHls?.audioUrl,
        audioOnly: task.browserHls?.audioOnly,
        fileName: safeBaseName,
        options: {
          segmentConcurrency: this.settings.segmentConcurrency,
          maxRetries: this.settings.maxRetries,
          retryBaseMs: this.settings.retryBaseMs,
        },
      });
    } catch (err: unknown) {
      if (!this.generationChanged(task.id, generation)) {
        task.state = 'failed';
        task.error = err instanceof Error ? err.message : String(err);
        task.errorCode = 'OFFSCREEN_START_FAILED';
      }
      task.updatedAt = Date.now();
      await this.persistTasks();
      this.broadcastTaskUpdate(task);
      this.syncActiveBadges();
    }
  }

  private async redownloadBrowserHlsTask(source: DownloadTask): Promise<DownloadTask> {
    if (!this.offscreen.isAvailable()) {
      throw new Error('Browser HLS downloads are unavailable; cannot re-download this task');
    }

    const taskId = createTaskId();
    const runId = createRunId();
    const task: DownloadTask = {
      id: taskId,
      runId,
      engine: 'chrome',
      kind: 'hls',
      title: source.title,
      sourceUrl: source.sourceUrl,
      pageUrl: source.pageUrl,
      qualityLabel: source.qualityLabel,
      thumbnail: source.thumbnail,
      state: 'preparing',
      progress: emptyProgress(),
      browserHls: source.browserHls ? { ...source.browserHls } : undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.tasks.set(task.id, task);
    const generation = this.taskGeneration(task.id);
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();
    await this.queueTaskOperation(task.id, () => this.restartBrowserHlsTask(task, generation));
    return sanitizeTaskForUi(task);
  }

  handleOffscreenHlsProgress(event: OffscreenHlsProgressEvent): void {
    const task = this.tasks.get(event.taskId);
    if (!task || !this.isBrowserHlsTask(task)) return;
    if (this.cancelledByUser.has(task.id) || isTerminal(task.state)) return;
    if (task.runId !== undefined && task.runId !== event.runId) return;

    const prevState = task.state;
    // Allow recovery from 'queued' after an MV3 service worker idle/restart while offscreen kept running.
    if (task.state === 'queued' || canTransition(task.state, event.state)) {
      task.state = event.state;
    }
    task.interrupted = false;
    task.progress = event.progress;
    task.updatedAt = Date.now();

    if (prevState === task.state) {
      this.schedulePersistTasks();
    } else {
      void this.persistTasks();
    }
    this.broadcastTaskUpdate(task);
    if (prevState !== task.state) {
      this.syncActiveBadges();
    }
  }

  async handleOffscreenHlsReady(event: OffscreenHlsReadyEvent): Promise<void> {
    const task = this.tasks.get(event.taskId);
    if (
      !task ||
      !this.isBrowserHlsTask(task) ||
      this.cancelledByUser.has(event.taskId) ||
      isTerminal(task.state) ||
      (task.runId !== undefined && task.runId !== event.runId)
    ) {
      await this.offscreen.cleanupJob(event.taskId, event.runId).catch(() => {});
      return;
    }

    const generation = this.taskGeneration(task.id);
    const baseName = sanitizeFilename(
      task.browserHls?.fileName ||
        applyFilenameTemplate(this.settings.filenameTemplate, {
          title: task.title,
          quality: task.qualityLabel || 'Default',
          id: task.id,
          site: siteFromPageUrl(task.pageUrl),
        }),
    );
    const safeExt = event.ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'ts';
    const finalFileName = `${baseName}.${safeExt}`;

    if (typeof chrome === 'undefined' || !chrome.downloads?.download) {
      task.state = 'failed';
      task.error = 'Chrome downloads API is unavailable.';
      task.errorCode = 'CHROME_DOWNLOADS_UNAVAILABLE';
      task.updatedAt = Date.now();
      await this.persistTasks();
      this.broadcastTaskUpdate(task);
      this.syncActiveBadges();
      await this.offscreen.cleanupJob(event.taskId, event.runId).catch(() => {});
      return;
    }

    try {
      const downloadId = await chrome.downloads.download({
        url: event.blobUrl,
        filename: finalFileName,
        saveAs: false,
      });

      if (
        this.tasks.get(task.id) !== task ||
        this.startInvalidated(task.id, generation) ||
        (task.runId !== undefined && task.runId !== event.runId)
      ) {
        await chrome.downloads.cancel(downloadId).catch(() => {});
        await this.offscreen.cleanupJob(event.taskId, event.runId).catch(() => {});
        return;
      }

      task.chromeDownloadId = downloadId;
      task.outputBytes = event.outputBytes;
      task.progress.bytesDownloaded = event.outputBytes;
      task.progress.totalBytes = event.outputBytes;
      task.progress.segmentsDone = event.segmentsTotal;
      task.progress.segmentsTotal = event.segmentsTotal;
      task.progress.percent = Math.min(99, Math.max(task.progress.percent || 0, 99));
      task.progress.stage = 'saving';
      task.state = 'downloading';
      task.interrupted = false;
      task.updatedAt = Date.now();

      this.flushChromeDeltas(task);
      await this.persistTasks();
      this.broadcastTaskUpdate(task);
      this.syncActiveBadges();
      this.updateChromePolling();
    } catch (err: unknown) {
      await this.offscreen.cleanupJob(event.taskId, event.runId).catch(() => {});
      if (!this.startInvalidated(task.id, generation) && !isTerminal(task.state)) {
        task.state = 'failed';
        task.error = err instanceof Error ? err.message : String(err);
        task.errorCode = 'CHROME_DOWNLOAD_FAILED';
        task.progress.bytesPerSec = 0;
        task.progress.etaMs = undefined;
        task.updatedAt = Date.now();
        await this.persistTasks();
        this.broadcastTaskUpdate(task);
        this.syncActiveBadges();
        this.notifyUser(task);
      }
    }
  }

  async handleOffscreenHlsFailed(event: OffscreenHlsFailedEvent): Promise<void> {
    await this.offscreen.markTaskInactive(event.taskId).catch(() => {});
    const task = this.tasks.get(event.taskId);
    if (!task || !this.isBrowserHlsTask(task)) return;
    if (this.cancelledByUser.has(task.id) || isTerminal(task.state)) return;
    if (task.runId !== undefined && task.runId !== event.runId) return;

    task.state = 'failed';
    task.error = event.error;
    task.errorCode = event.errorCode;
    task.interrupted = false;
    task.progress.bytesPerSec = 0;
    task.progress.etaMs = undefined;
    task.updatedAt = Date.now();

    await this.persistTasks();
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();
    this.notifyUser(task);
  }

  async handleOffscreenHlsCancelled(event: OffscreenHlsCancelledEvent): Promise<void> {
    await this.offscreen.markTaskInactive(event.taskId).catch(() => {});
  }

  private chromeExtension(item: { url: string; mimeType?: string }): string {
    let ext = 'mp4';
    try {
      const urlExtMatch = /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(new URL(item.url, 'http://localhost').pathname);
      if (urlExtMatch?.[1]) {
        const parsedExt = urlExtMatch[1].toLowerCase();
        if (/^(mp4|m4v|webm|mov|mkv|mp3|m4a|aac|ogg|oga|opus|flac|wav)$/.test(parsedExt)) {
          ext = parsedExt;
        }
      } else if (item.mimeType) {
        if (item.mimeType.includes('webm')) ext = 'webm';
        else if (item.mimeType.includes('mp3') || item.mimeType.includes('mpeg')) ext = 'mp3';
        else if (item.mimeType.includes('aac')) ext = 'aac';
        else if (item.mimeType.includes('ogg')) ext = 'ogg';
        else if (item.mimeType.includes('wav')) ext = 'wav';
        else if (item.mimeType.includes('flac')) ext = 'flac';
      }
    } catch {}
    return ext;
  }

  /**
   * Filename derivation shared by the initial Chrome download and every retry/redownload, so a
   * retried task lands under the same template-derived name instead of a differently-cased title.
   */
  private chromeFileName(
    task: Pick<DownloadTask, 'id' | 'title' | 'qualityLabel' | 'pageUrl' | 'sourceUrl'>,
    mimeType?: string,
  ): string {
    const base = applyFilenameTemplate(this.settings.filenameTemplate, {
      title: task.title,
      quality: task.qualityLabel || 'Default',
      id: task.id,
      site: siteFromPageUrl(task.pageUrl),
    });
    return `${base}.${this.chromeExtension({ url: task.sourceUrl, mimeType })}`;
  }

  private async attachCookies(request: NativeDownloadRequest): Promise<void> {
    if (!request.headers) request.headers = {};
    if (request.headers.referer) {
      const referer = buildReferer(request.headers.referer);
      if (referer) request.headers.referer = referer;
      else delete request.headers.referer;
    }

    // HLS playlists can reference key/init/rendition origins that the host then fetches.
    // DASH manifests are intentionally excluded: their refs are representation ids.
    const cookies = await collectCookiesForRequest(
      requestUrlsForDownload(request),
      hlsManifestUrlsForDownload(request),
    );
    delete request.headers.cookie;
    if (Object.keys(cookies).length > 0) {
      request.headers.cookies = cookies;
    } else {
      delete request.headers.cookies;
    }
  }

  async handleTaskAction(
    taskId: string,
    action: 'pause' | 'resume' | 'cancel' | 'stop' | 'retry' | 'remove' | 'open' | 'reveal' | 'start' | 'force-start',
  ): Promise<void> {
    // Capture before any await so a Cancel that lands while init/queueing runs wins the race.
    const entryGeneration = this.taskGeneration(taskId);
    await this.init();
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);

    if (action === 'remove') {
      this.bumpTaskGeneration(taskId);
      if (task.engine === 'native') {
        this.client.sendRequest({ type: 'download.remove', taskId }).catch(() => {});
      } else {
        if (this.isBrowserHlsTask(task)) {
          void this.offscreen.cancelJob(taskId, task.runId).catch(() => {});
        }
        if (task.chromeDownloadId && typeof chrome !== 'undefined' && chrome.downloads) {
          chrome.downloads.erase({ id: task.chromeDownloadId }).catch(() => {});
        }
      }
      this.cancelledByUser.delete(taskId);
      this.chromeSamples.delete(taskId);
      this.nativeStartsPending.delete(taskId);
      this.forgetNotificationForTask(taskId);
      if (task.chromeDownloadId !== undefined) this.chromeDeltaBuffer.delete(task.chromeDownloadId);
      this.tasks.delete(taskId);
      // Keep the bumped generation as a tombstone so an in-flight start cannot resurrect the task.
      await this.persistTasks();
      this.broadcastTaskRemoval(taskId);
      this.syncActiveBadges();
      this.updateChromePolling();
      return;
    }

    if (action === 'start' || action === 'force-start' || action === 'retry') {
      this.chromeSamples.delete(taskId);

      if (this.isBrowserHlsTask(task)) {
        await this.queueTaskOperation(taskId, () => this.restartBrowserHlsTask(task, entryGeneration));
        return;
      }

      if (task.engine === 'chrome' && typeof chrome !== 'undefined' && chrome.downloads) {
        await this.queueTaskOperation(taskId, () => this.restartChromeTask(task, entryGeneration));
        return;
      }

      if (task.engine === 'native') {
        this.provisioningTasks.add(taskId);
        await this.queueTaskOperation(taskId, () => this.restartNativeTask(task, entryGeneration)).finally(() =>
          this.provisioningTasks.delete(taskId),
        );
      }
      return;
    }

    if (action === 'stop') {
      // Once cancelled (or terminal), Stop & Save must not resurrect the task or publish a file.
      if (isTerminal(task.state) || this.cancelledByUser.has(task.id)) return;
      if (task.engine === 'native') {
        this.client.sendRequest({ type: 'download.stop', taskId }).catch((err: unknown) => {
          console.warn('[TaskCoordinator] Failed to send download.stop:', err);
        });
      }
      return;
    }

    if (action === 'cancel') {
      // A cancel racing the final host/Chrome update must never downgrade a terminal task.
      if (isTerminal(task.state)) return;
      // Bump before any await: a start that is still collecting cookies must abandon its send.
      this.bumpTaskGeneration(taskId);
      this.cancelledByUser.add(taskId);
      this.chromeSamples.delete(taskId);
      this.nativeStartsPending.delete(taskId);
      if (task.engine === 'native') {
        this.client.sendRequest({ type: 'download.cancel', taskId }).catch(() => {});
      } else {
        if (this.isBrowserHlsTask(task)) {
          void this.offscreen.cancelJob(taskId, task.runId).catch(() => {});
        }
        if (task.chromeDownloadId && typeof chrome !== 'undefined' && chrome.downloads) {
          chrome.downloads.cancel(task.chromeDownloadId).catch(() => {});
        }
      }
      task.state = 'cancelled';
      if (task.progress) {
        task.progress.bytesPerSec = 0;
        task.progress.etaMs = undefined;
      }
      task.updatedAt = Date.now();
      await this.persistTasks();
      this.broadcastTaskUpdate(task);
      this.syncActiveBadges();
      this.updateChromePolling();
      return;
    }

    if (action === 'resume' && task.engine === 'native') {
      if (task.isLive) {
        throw new Error('Live recordings cannot be resumed. Use Retry to start a new capture.');
      }
      // Resume can be invoked after the browser/host restarted, when the host no longer knows the
      // job. Fall back to a fresh host run instead of leaving the task paused forever.
      await this.queueTaskOperation(taskId, () => this.resumeNativeTask(task, entryGeneration)).finally(() =>
        this.provisioningTasks.delete(taskId),
      );
      return;
    }

    if (task.engine === 'native') {
      switch (action) {
        case 'pause':
          if (task.isLive) {
            throw new Error('Live recordings cannot be paused; use Stop & Save.');
          }
          await this.client.sendRequest({ type: 'download.pause', taskId });
          break;
        case 'open':
          if (task.outputPath) {
            await this.client.sendRequest({ type: 'file.open', path: task.outputPath });
          }
          break;
        case 'reveal':
          if (task.outputPath) {
            await this.client.sendRequest({ type: 'file.reveal', path: task.outputPath });
          }
          break;
      }
    } else if (task.chromeDownloadId && typeof chrome !== 'undefined' && chrome.downloads) {
      switch (action) {
        case 'pause':
          await chrome.downloads.pause(task.chromeDownloadId);
          break;
        case 'resume':
          await chrome.downloads.resume(task.chromeDownloadId);
          break;
        case 'open':
          chrome.downloads.open(task.chromeDownloadId);
          break;
        case 'reveal':
          chrome.downloads.show(task.chromeDownloadId);
          break;
      }
    }
  }

  /**
   * Restart a Chrome-backed task. The generation captured before queueing aborts the restart if a
   * Cancel/Remove landed while credentials or persistence were being prepared.
   */
  private async restartChromeTask(task: DownloadTask, generation: number): Promise<void> {
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;
    if (typeof chrome === 'undefined' || !chrome.downloads) return;

    const previousDownloadId = task.chromeDownloadId;
    if (previousDownloadId !== undefined) this.chromeDeltaBuffer.delete(previousDownloadId);
    task.chromeDownloadId = undefined;
    task.state = 'preparing';
    task.error = undefined;
    task.errorCode = undefined;
    task.interrupted = false;
    if (task.progress) {
      task.progress.bytesPerSec = 0;
      task.progress.etaMs = undefined;
    }
    task.updatedAt = Date.now();
    await this.persistTasks();
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;

    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();

    // Keep the same template-derived filename on retry (title alone would lose the template,
    // quality and site placeholders) and the original file extension.
    const fileName = this.chromeFileName(task);
    // The new attempt is ready: stop suppressing host/download events for this task.
    this.cancelledByUser.delete(task.id);

    try {
      const downloadId = await chrome.downloads.download({
        url: task.sourceUrl,
        filename: fileName,
        saveAs: false,
      });
      if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) {
        await chrome.downloads.cancel(downloadId).catch(() => {});
        return;
      }
      task.chromeDownloadId = downloadId;
      task.state = 'downloading';
      task.updatedAt = Date.now();
      this.flushChromeDeltas(task);
      await this.persistTasks();
      if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;
      this.broadcastTaskUpdate(task);
      this.updateChromePolling();
    } catch (err: unknown) {
      if (!this.generationChanged(task.id, generation)) {
        task.state = 'failed';
        task.error = err instanceof Error ? err.message : String(err);
      }
      task.updatedAt = Date.now();
      await this.persistTasks();
      this.broadcastTaskUpdate(task);
      this.syncActiveBadges();
      this.updateChromePolling();
    }
  }

  /** Rebuild a persisted native request from the task when no full request was saved. */
  private ensureNativeRequest(task: DownloadTask): NativeDownloadRequest {
    if (!task.request) {
      task.request = {
        taskId: task.id,
        title: task.title,
        fileName: sanitizeFilename(task.title),
        container: this.settings.container,
        tracks: [
          {
            type: task.kind === 'dash' ? 'dash' : task.kind === 'hls' ? 'hls' : 'direct',
            url: task.sourceUrl,
          },
        ],
        subtitles: [],
        subtitleMode: this.settings.subtitleMode,
        headers: { referer: buildReferer(task.pageUrl) },
        options: {
          segmentConcurrency: this.settings.segmentConcurrency,
          maxRetries: this.settings.maxRetries,
          retryBaseMs: this.settings.retryBaseMs,
          segmentToleranceRate: this.settings.segmentToleranceRate,
        },
        layout: this.settings.dualStreamLayout || 'side-by-side',
      };
    }
    task.request.taskId = task.id;
    return task.request;
  }

  /**
   * Restart a native task in a brand-new host run. The old host job is cancelled/removed first so
   * the host cannot treat the new start as a duplicate of a still-running job.
   */
  private async restartNativeTask(task: DownloadTask, generation: number): Promise<void> {
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;

    const request = this.ensureNativeRequest(task);

    // New run id before any await: late updates from the previous run are ignored from here on.
    const runId = createRunId();
    task.runId = runId;
    request.runId = runId;

    await this.cancelHostRun(task.id);
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;

    // Always refresh credentials from the live cookie jar before asking the host to start.
    await this.attachCookies(request);
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;

    task.state = 'queued';
    task.error = undefined;
    task.errorCode = undefined;
    task.interrupted = false;
    if (task.progress) {
      task.progress.bytesPerSec = 0;
      task.progress.etaMs = undefined;
    }
    task.updatedAt = Date.now();
    await this.persistTasks();
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;

    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();

    // The new attempt is ready: stop suppressing host updates, then send without further awaits.
    this.cancelledByUser.delete(task.id);
    this.client
      .sendRequest({
        type: 'download.start',
        request,
      })
      .catch((err: unknown) => {
        this.handleNativeStartError(task, err, runId);
      });
  }

  /**
   * Resume a paused native task. The host may have restarted and forgotten the job, in which case
   * `download.resume` fails. Rebuild a fresh run from the persisted request instead of leaving the
   * task stuck in `paused` forever.
   */
  private async resumeNativeTask(task: DownloadTask, generation: number): Promise<void> {
    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;
    if (isTerminal(task.state) || this.cancelledByUser.has(task.id)) return;

    try {
      await this.client.sendRequest({ type: 'download.resume', taskId: task.id });
      return;
    } catch {
      // Unknown task / disconnected host: fall through to a brand-new run below.
    }

    if (this.tasks.get(task.id) !== task || this.generationChanged(task.id, generation)) return;
    if (isTerminal(task.state) || isActive(task.state) || this.cancelledByUser.has(task.id)) return;

    const request = this.ensureNativeRequest(task);
    // New run id before any await: late updates from the previous run are ignored from here on.
    const runId = createRunId();
    task.runId = runId;
    request.runId = runId;

    // A stale job (the host may have rejected resume for a reason other than "unknown task")
    // must not be allowed to absorb or block the replacement start.
    await this.cancelHostRun(task.id);
    if (this.tasks.get(task.id) !== task || task.runId !== runId) return;
    if (this.generationChanged(task.id, generation)) return;
    if (isTerminal(task.state) || isActive(task.state) || this.cancelledByUser.has(task.id)) return;

    // Credentials are intentionally not persisted; collect them again for this attempt.
    await this.attachCookies(request);
    if (this.tasks.get(task.id) !== task || task.runId !== runId) return;
    if (this.generationChanged(task.id, generation)) return;
    if (isTerminal(task.state) || isActive(task.state) || this.cancelledByUser.has(task.id)) return;

    task.state = 'queued';
    task.error = undefined;
    task.errorCode = undefined;
    task.interrupted = true;
    if (task.progress) {
      task.progress.bytesPerSec = 0;
      task.progress.etaMs = undefined;
    }
    task.updatedAt = Date.now();
    await this.persistTasks();
    if (this.tasks.get(task.id) !== task || task.runId !== runId) return;
    if (this.generationChanged(task.id, generation)) return;
    if (isTerminal(task.state) || isActive(task.state) || this.cancelledByUser.has(task.id)) return;

    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();

    // The new attempt is ready: stop suppressing host updates, then send without further awaits.
    this.cancelledByUser.delete(task.id);
    this.nativeStartsPending.add(task.id);
    this.client
      .sendRequest({
        type: 'download.start',
        request,
      })
      .catch((err: unknown) => {
        this.handleNativeStartError(task, err, runId);
      });
  }

  /**
   * Re-download a terminal task as a brand-new task, reusing the stored request (native) or
   * source URL/filename derivation (Chrome). The historical task is never mutated; credentials
   * are re-collected from the live cookie jar exactly like a retry.
   */
  async redownload(taskId: string): Promise<DownloadTask> {
    await this.init();
    const source = this.tasks.get(taskId);
    if (!source) throw new Error(`Task ${taskId} not found`);
    if (!isTerminal(source.state)) {
      throw new Error('Only completed, failed or cancelled tasks can be re-downloaded');
    }

    if (this.isBrowserHlsTask(source)) {
      return this.redownloadBrowserHlsTask(source);
    }
    if (source.engine === 'chrome') {
      return this.redownloadChromeTask(source);
    }
    return this.redownloadNativeTask(source);
  }

  private async redownloadNativeTask(source: DownloadTask): Promise<DownloadTask> {
    const taskId = createTaskId();
    const runId = createRunId();
    // Clone the stored request so the historical task keeps its original taskId/runId.
    const request = source.request ? deepCloneTask(source).request : undefined;
    if (request) {
      request.taskId = taskId;
      request.runId = runId;
    }

    const task: DownloadTask = {
      id: taskId,
      runId,
      engine: 'native',
      kind: source.kind,
      title: source.title,
      sourceUrl: source.sourceUrl,
      pageUrl: source.pageUrl,
      qualityLabel: source.qualityLabel,
      thumbnail: source.thumbnail,
      state: 'queued',
      progress: emptyProgress(),
      request,
      isLive: source.isLive,
      liveMode: source.liveMode,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.provisioningTasks.add(taskId);
    this.tasks.set(taskId, task);
    const generation = this.taskGeneration(taskId);
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();
    await this.queueTaskOperation(taskId, () => this.restartNativeTask(task, generation)).finally(() =>
      this.provisioningTasks.delete(taskId),
    );
    return sanitizeTaskForUi(task);
  }

  private async redownloadChromeTask(source: DownloadTask): Promise<DownloadTask> {
    if (typeof chrome === 'undefined' || !chrome.downloads) {
      throw new Error('Chrome downloads are unavailable; cannot re-download this task');
    }

    const task: DownloadTask = {
      id: createTaskId(),
      engine: 'chrome',
      kind: source.kind,
      title: source.title,
      sourceUrl: source.sourceUrl,
      pageUrl: source.pageUrl,
      qualityLabel: source.qualityLabel,
      thumbnail: source.thumbnail,
      state: 'preparing',
      progress: emptyProgress(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.tasks.set(task.id, task);
    const generation = this.taskGeneration(task.id);
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();
    await this.queueTaskOperation(task.id, () => this.restartChromeTask(task, generation));
    return sanitizeTaskForUi(task);
  }

  /** Remove one terminal task through the shared removal path (host job / Chrome record cleanup). */
  private removeTerminalTask(id: string, task: DownloadTask): void {
    this.bumpTaskGeneration(id);
    if (task.engine === 'native') {
      this.client.sendRequest({ type: 'download.remove', taskId: id }).catch(() => {});
    } else {
      if (this.isBrowserHlsTask(task)) {
        void this.offscreen.cleanupJob(id, task.runId).catch(() => {});
      }
      if (task.chromeDownloadId && typeof chrome !== 'undefined' && chrome.downloads) {
        chrome.downloads.erase({ id: task.chromeDownloadId }).catch(() => {});
      }
    }
    this.cancelledByUser.delete(id);
    this.chromeSamples.delete(id);
    this.nativeStartsPending.delete(id);
    this.forgetNotificationForTask(id);
    if (task.chromeDownloadId !== undefined) this.chromeDeltaBuffer.delete(task.chromeDownloadId);
    this.tasks.delete(id);
    this.broadcastTaskRemoval(id);
  }

  async clearCompleted(): Promise<void> {
    await this.init();
    let changed = false;
    for (const [id, task] of this.tasks.entries()) {
      if (task.state === 'completed' || task.state === 'cancelled' || task.state === 'failed') {
        this.removeTerminalTask(id, task);
        changed = true;
      }
    }
    if (changed) {
      await this.persistTasks();
      this.syncActiveBadges();
      this.updateChromePolling();
    }
  }

  /**
   * Remove only the requested terminal scopes (dashboard "clear finished" control). The legacy
   * `clearCompleted` contract (all terminal states) is intentionally left unchanged.
   */
  async clearFinished(scopes: readonly ClearableTaskScope[]): Promise<{ removed: number }> {
    await this.init();
    const allowed = new Set<ClearableTaskScope>(Array.isArray(scopes) ? scopes : []);
    let removed = 0;
    for (const [id, task] of this.tasks.entries()) {
      const state = task.state;
      if ((state !== 'completed' && state !== 'failed' && state !== 'cancelled') || !allowed.has(state)) continue;
      this.removeTerminalTask(id, task);
      removed += 1;
    }
    if (removed > 0) {
      await this.persistTasks();
      this.syncActiveBadges();
      this.updateChromePolling();
    }
    return { removed };
  }

  async resumeQueuedTasks(): Promise<void> {
    await this.init();
    if (!this.nativeConnected) return;

    let changed = false;
    for (const task of this.tasks.values()) {
      if (task.engine === 'native' && task.state === 'queued' && (task.interrupted || task.request)) {
        if (!task.request) continue;
        // A concurrent recovery pass (watchdog tick + reconnect) must not double-submit this task.
        if (this.resumeInFlight.has(task.id)) continue;
        // A start is still being provisioned (persisting, collecting cookies): let it settle.
        if (this.provisioningTasks.has(task.id)) continue;
        // A start was already submitted and not yet acknowledged by the host: let it settle.
        if (this.nativeStartsPending.has(task.id)) continue;

        this.resumeInFlight.add(task.id);
        try {
          const generation = this.taskGeneration(task.id);
          // A fresh host run: stale updates from a pre-restart run must not mutate this task.
          const runId = createRunId();
          task.runId = runId;
          task.request.runId = runId;

          // Credentials are intentionally not persisted; collect them again for this attempt.
          await this.attachCookies(task.request);
          if (
            this.tasks.get(task.id) !== task ||
            task.state !== 'queued' ||
            this.cancelledByUser.has(task.id) ||
            this.generationChanged(task.id, generation)
          ) {
            continue;
          }

          task.interrupted = false;
          task.updatedAt = Date.now();
          changed = true;
          this.broadcastTaskUpdate(task);

          this.nativeStartsPending.add(task.id);
          this.client
            .sendRequest({
              type: 'download.start',
              request: task.request,
            })
            .catch((err: unknown) => {
              this.handleNativeStartError(task, err, runId);
            });
        } finally {
          this.resumeInFlight.delete(task.id);
        }
      }
    }
    if (changed) {
      await this.persistTasks();
      this.syncActiveBadges();
    }
  }

  private handleNativeStartError(task: DownloadTask, err: unknown, runId?: string): void {
    if (runId !== undefined && task.runId !== runId) return;
    this.nativeStartsPending.delete(task.id);
    if (this.cancelledByUser.has(task.id) || isTerminal(task.state)) return;
    if (!this.nativeConnected) {
      // The host went away before acknowledging the request: keep the task resumable.
      task.state = 'queued';
      task.interrupted = true;
      task.error = undefined;
      task.errorCode = undefined;
      if (task.progress) {
        task.progress.bytesPerSec = 0;
        task.progress.etaMs = undefined;
      }
    } else {
      task.state = 'failed';
      task.error = err instanceof Error ? err.message : String(err);
    }
    task.updatedAt = Date.now();
    this.persistTasks().catch(() => {});
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();
  }

  handleNativeTaskUpdate(info: TaskInfo): void {
    const existing = this.tasks.get(info.id);
    if (!existing) return;
    if (this.cancelledByUser.has(info.id)) return;
    // The host echoes runId on every update; a late update from an older run must not mutate us.
    if (info.runId !== undefined && existing.runId !== undefined && info.runId !== existing.runId) return;

    // Any update proves the host accepted the submitted start; recovery may submit again on failure.
    this.nativeStartsPending.delete(info.id);

    const sameState = existing.state === info.state;
    if (isTerminal(existing.state)) {
      // Terminal states may only receive same-state progress; never resurrect or replace them.
      if (!sameState) return;
      existing.progress = info.progress;
      existing.outputPath = info.outputPath ?? existing.outputPath;
      existing.outputBytes = info.outputBytes ?? existing.outputBytes;
      existing.error = info.error;
      existing.errorCode = info.errorCode;
      existing.warnings = info.warnings ?? existing.warnings;
      existing.updatedAt = Date.now();
      this.schedulePersistTasks();
      this.broadcastTaskUpdate(existing);
      return;
    }

    if (!canTransition(existing.state, info.state)) return;

    const prevState = existing.state;
    existing.state = info.state;
    existing.progress = info.progress;
    existing.outputPath = info.outputPath ?? existing.outputPath;
    existing.outputBytes = info.outputBytes ?? existing.outputBytes;
    existing.error = info.error;
    existing.errorCode = info.errorCode;
    existing.warnings = info.warnings ?? existing.warnings;
    existing.updatedAt = Date.now();
    if (isActive(info.state)) {
      existing.interrupted = false;
    }

    if (prevState === info.state) {
      // Progress-only tick: coalesce the full-map write instead of one write per tick.
      this.schedulePersistTasks();
    } else {
      this.persistTasks();
    }
    this.broadcastTaskUpdate(existing);

    if (prevState !== info.state) {
      this.syncActiveBadges();
      if (info.state === 'completed' || info.state === 'failed') {
        this.notifyUser(existing);
      }
    }
  }

  /** Handle a Chrome DownloadDelta. Deltas that arrive before the download id is known are buffered. */
  handleChromeDownloadDelta(delta: chrome.downloads.DownloadDelta): void {
    let task: DownloadTask | undefined;
    for (const candidate of this.tasks.values()) {
      if (candidate.chromeDownloadId === delta.id) {
        task = candidate;
        break;
      }
    }

    if (!task) {
      const hasPendingChromeTask = Array.from(this.tasks.values()).some(
        (candidate) =>
          candidate.engine === 'chrome' && candidate.chromeDownloadId === undefined && !isTerminal(candidate.state),
      );
      if (!hasPendingChromeTask) return;

      if (!this.chromeDeltaBuffer.has(delta.id) && this.chromeDeltaBuffer.size >= 32) {
        const oldestId = this.chromeDeltaBuffer.keys().next().value;
        if (oldestId !== undefined) this.chromeDeltaBuffer.delete(oldestId);
      }
      const buffered = this.chromeDeltaBuffer.get(delta.id) ?? [];
      if (buffered.length < MAX_BUFFERED_DELTAS_PER_ID) buffered.push(delta);
      this.chromeDeltaBuffer.set(delta.id, buffered);
      return;
    }

    this.applyChromeDelta(task, delta);
  }

  private flushChromeDeltas(task: DownloadTask): void {
    if (task.chromeDownloadId === undefined) return;
    const buffered = this.chromeDeltaBuffer.get(task.chromeDownloadId);
    if (!buffered) return;
    this.chromeDeltaBuffer.delete(task.chromeDownloadId);
    for (const delta of buffered) {
      this.applyChromeDelta(task, delta);
    }
  }

  private applyChromeDelta(task: DownloadTask, delta: chrome.downloads.DownloadDelta): void {
    if (this.cancelledByUser.has(task.id) || isTerminal(task.state)) return;

    const prevState = task.state;
    let changed = false;
    let completedNow = false;

    if (delta.state) {
      if (delta.state.current === 'complete') {
        task.state = 'completed';
        task.progress.percent = 100;
        changed = true;
        completedNow = true;
      } else if (delta.state.current === 'interrupted') {
        const reason = delta.error?.current;
        if (reason === 'USER_CANCELED') {
          // Chrome's Downloads UI cancel is a user cancellation, not a failure: no failure
          // notification and no retry banner.
          task.state = 'cancelled';
          task.error = undefined;
          task.errorCode = undefined;
        } else {
          task.state = 'failed';
          task.error = reason
            ? `Download interrupted: ${reason}. Retry to continue.`
            : 'Download interrupted. Retry to continue.';
          task.errorCode = 'DOWNLOAD_INTERRUPTED';
        }
        task.progress.bytesPerSec = 0;
        task.progress.etaMs = undefined;
        changed = true;
      } else if (
        delta.state.current === 'in_progress' &&
        (task.state === 'queued' || task.state === 'preparing' || task.state === 'paused')
      ) {
        task.state = 'downloading';
        changed = true;
      }
    }

    if (delta.paused && !isTerminal(task.state)) {
      if (delta.paused.current === true && task.state !== 'paused') {
        task.state = 'paused';
        task.progress.bytesPerSec = 0;
        task.progress.etaMs = undefined;
        changed = true;
      } else if (delta.paused.current === false && task.state === 'paused') {
        task.state = 'downloading';
        changed = true;
      }
    }

    const totalBytes = finitePositive(delta.totalBytes?.current);
    if (totalBytes !== undefined) {
      task.progress.totalBytes = totalBytes;
      if (!isTerminal(task.state)) {
        task.progress.percent = clampPercent(((task.progress.bytesDownloaded || 0) / totalBytes) * 100);
      }
      changed = true;
    }

    if (delta.filename?.current) {
      task.outputPath = delta.filename.current;
      changed = true;
    }

    if (task.state === 'completed') {
      // Completion means every byte is on disk, even though DownloadDelta never reports bytesReceived.
      const finalBytes = finitePositive(task.progress.totalBytes) ?? finiteNonNegative(task.progress.bytesDownloaded);
      if (finalBytes !== undefined) task.progress.bytesDownloaded = finalBytes;
      task.progress.percent = 100;
      task.progress.bytesPerSec = 0;
      task.progress.etaMs = undefined;
    }

    // Filename/size fields can arrive after the terminal `complete` delta. Backfill them once from
    // the download manager so a completed Chrome task still exposes Open/Reveal and a real size.
    if (completedNow) this.scheduleChromeCompletionBackfill(task);

    if (!changed) return;
    task.updatedAt = Date.now();
    if (prevState === task.state && !isTerminal(task.state)) {
      // Progress-only delta: coalesce writes instead of rewriting the whole task map.
      this.schedulePersistTasks();
    } else {
      this.persistTasks();
    }
    this.broadcastTaskUpdate(task);
    this.syncActiveBadges();
    if (isTerminal(task.state)) {
      this.chromeSamples.delete(task.id);
      if (this.isBrowserHlsTask(task)) {
        void this.offscreen.cleanupJob(task.id, task.runId).catch(() => {});
      }
      this.updateChromePolling();
      if (prevState !== task.state && (task.state === 'completed' || task.state === 'failed')) {
        this.notifyUser(task);
      }
    }
  }

  private scheduleChromeCompletionBackfill(task: DownloadTask): void {
    const promise = this.backfillChromeCompletion(task)
      .catch(() => {})
      .finally(() => {
        this.chromeBackfills.delete(promise);
      });
    this.chromeBackfills.add(promise);
  }

  /**
   * A `complete` delta carries no filename/file size. Query the download manager once and apply
   * the metadata even though the task is already terminal; never resurrect or downgrade it.
   */
  private async backfillChromeCompletion(task: DownloadTask): Promise<void> {
    if (task.engine !== 'chrome' || task.chromeDownloadId === undefined) return;
    if (typeof chrome === 'undefined' || typeof chrome.downloads?.search !== 'function') return;

    let item: chrome.downloads.DownloadItem | undefined;
    try {
      [item] = await chrome.downloads.search({ id: task.chromeDownloadId });
    } catch {
      return;
    }
    if (!item || this.tasks.get(task.id) !== task || task.state !== 'completed') return;
    if (this.cancelledByUser.has(task.id)) return;

    const currentBytes = finiteNonNegative(task.progress.bytesDownloaded) ?? 0;
    const currentTotal = finitePositive(task.progress.totalBytes);
    const searchedTotal = finitePositive(item.totalBytes) ?? finitePositive(item.fileSize);
    const searchedFileSize = finitePositive(item.fileSize);
    const searchedBytes = finiteNonNegative(item.bytesReceived) ?? 0;
    // Ignore stale searches that report fewer bytes than an already-applied delta.
    const finalBytes = Math.max(
      currentBytes,
      currentTotal ?? 0,
      searchedTotal ?? 0,
      searchedFileSize ?? 0,
      searchedBytes,
    );

    let changed = false;
    if (item.filename && item.filename !== task.outputPath) {
      task.outputPath = item.filename;
      changed = true;
    }
    if (searchedTotal !== undefined && searchedTotal > (currentTotal ?? 0)) {
      task.progress.totalBytes = searchedTotal;
      changed = true;
    }
    if (finalBytes > 0 && task.progress.bytesDownloaded !== finalBytes) {
      task.progress.bytesDownloaded = finalBytes;
      changed = true;
    }
    const finalOutputBytes = searchedFileSize ?? finalBytes;
    if (finalOutputBytes > 0 && (task.outputBytes ?? 0) < finalOutputBytes) {
      task.outputBytes = finalOutputBytes;
      changed = true;
    }
    if (task.progress.percent !== 100) {
      task.progress.percent = 100;
      changed = true;
    }
    if (task.progress.bytesPerSec !== 0) {
      task.progress.bytesPerSec = 0;
      changed = true;
    }
    if (task.progress.etaMs !== undefined) {
      task.progress.etaMs = undefined;
      changed = true;
    }

    if (!changed) return;
    task.updatedAt = Date.now();
    await this.persistTasks();
    this.broadcastTaskUpdate(task);
  }

  /** Reconcile persisted Chrome tasks with the browser's download manager after a SW restart. */
  private async reconcileChromeTasks(): Promise<void> {
    const hasDownloadsSearch = typeof chrome !== 'undefined' && typeof chrome.downloads?.search === 'function';

    let changed = false;
    let activeOffscreen: Map<string, string> | null = null;
    for (const task of this.tasks.values()) {
      if (task.engine !== 'chrome' || isTerminal(task.state) || this.cancelledByUser.has(task.id)) continue;

      if (task.chromeDownloadId === undefined) {
        if (this.isBrowserHlsTask(task)) {
          if (activeOffscreen === null) {
            const list = await this.offscreen.listActiveTasks().catch(() => []);
            activeOffscreen = new Map(list.map((entry) => [entry.taskId, entry.runId]));
          }
          const activeRunId = activeOffscreen.get(task.id);
          if (activeRunId && (!task.runId || task.runId === activeRunId)) {
            task.state = 'downloading';
            task.interrupted = false;
            task.updatedAt = Date.now();
            changed = true;
            continue;
          }
          this.failMissingChromeTask(task, 'Browser HLS download was interrupted by a browser restart.');
          changed = true;
          continue;
        }
        if (!hasDownloadsSearch) continue;
        this.failMissingChromeTask(task, 'Chrome download was not started before the service worker restarted.');
        changed = true;
        continue;
      }

      if (!hasDownloadsSearch) continue;

      try {
        const [item] = await chrome.downloads.search({ id: task.chromeDownloadId });
        if (!item) {
          this.failMissingChromeTask(task);
          changed = true;
        } else if (this.applyChromeItem(task, item, { notify: false, persist: false })) {
          changed = true;
        }
      } catch {
        this.failMissingChromeTask(task, 'Chrome download could not be located.');
        changed = true;
      }
    }
    if (changed) await this.persistTasks();
  }

  private failMissingChromeTask(task: DownloadTask, detail?: string): void {
    if (this.cancelledByUser.has(task.id) || isTerminal(task.state)) return;
    task.state = 'failed';
    task.errorCode = 'CHROME_DOWNLOAD_LOST';
    task.error = detail
      ? `${detail} Retry to start again.`
      : 'Chrome download is no longer available. Retry to start again.';
    task.progress.bytesPerSec = 0;
    task.progress.etaMs = undefined;
    task.updatedAt = Date.now();
    this.chromeSamples.delete(task.id);
  }

  /** Poll only while a UI port is open and at least one Chrome download is active. */
  async refreshChromeProgress(): Promise<void> {
    await this.init();
    if (this.chromeRefreshInFlight) return;
    if (typeof chrome === 'undefined' || typeof chrome.downloads?.search !== 'function') return;

    this.chromeRefreshInFlight = true;
    try {
      const targets = Array.from(this.tasks.values()).filter(
        (task) => task.engine === 'chrome' && task.chromeDownloadId !== undefined && !isTerminal(task.state),
      );
      await Promise.all(
        targets.map(async (task) => {
          try {
            const [item] = await chrome.downloads.search({ id: task.chromeDownloadId });
            if (!item) {
              this.failMissingChromeTask(task);
              this.persistTasks();
              this.broadcastTaskUpdate(task);
              return;
            }
            this.applyChromeItem(task, item);
          } catch {
            // Transient search failure: leave the task alone and try again on the next tick.
          }
        }),
      );
    } finally {
      this.chromeRefreshInFlight = false;
      this.updateChromePolling();
    }
  }

  private applyChromeItem(
    task: DownloadTask,
    item: chrome.downloads.DownloadItem,
    options: { notify?: boolean; persist?: boolean } = {},
  ): boolean {
    const { notify = true, persist = true } = options;
    if (this.cancelledByUser.has(task.id) || isTerminal(task.state)) return false;

    const prevState = task.state;
    const now = Date.now();
    const bytes = finiteNonNegative(item.bytesReceived) ?? finiteNonNegative(task.progress.bytesDownloaded) ?? 0;
    const total =
      finitePositive(item.totalBytes) ?? finitePositive(item.fileSize) ?? finitePositive(task.progress.totalBytes);

    const previousSample = this.chromeSamples.get(task.id);
    let bytesPerSec = finiteNonNegative(task.progress.bytesPerSec) ?? 0;
    if (previousSample && bytes >= previousSample.bytes) {
      const elapsedSeconds = (now - previousSample.at) / 1000;
      if (elapsedSeconds > 0) {
        bytesPerSec = Math.max(0, Math.round((bytes - previousSample.bytes) / elapsedSeconds));
      }
    } else if (previousSample) {
      bytesPerSec = 0;
    }
    this.chromeSamples.set(task.id, { bytes, at: now });

    task.progress.bytesDownloaded = bytes;
    task.progress.bytesPerSec = bytesPerSec;
    task.progress.elapsedMs = Math.max(0, now - task.createdAt);
    if (total !== undefined) {
      task.progress.totalBytes = total;
      task.progress.percent = clampPercent((bytes / total) * 100);
      if (bytesPerSec > 0) {
        const remainingBytes = Math.max(0, total - bytes);
        task.progress.etaMs = Math.round((remainingBytes / bytesPerSec) * 1000);
      } else {
        task.progress.etaMs = undefined;
      }
    } else {
      task.progress.etaMs = undefined;
    }

    if (item.filename) task.outputPath = item.filename;

    if (item.state === 'complete') {
      task.state = 'completed';
      // Complete means all bytes are on disk; never leave a stale pre-completion sample.
      const finalBytes = total ?? bytes;
      task.progress.bytesDownloaded = finalBytes;
      task.progress.percent = 100;
      task.outputBytes = finitePositive(item.fileSize) ?? total ?? finalBytes;
      task.progress.bytesPerSec = 0;
      task.progress.etaMs = undefined;
    } else if (item.state === 'interrupted') {
      if (item.error === 'USER_CANCELED') {
        // The user cancelled this download in Chrome's own Downloads UI, not a failure.
        task.state = 'cancelled';
        task.error = undefined;
        task.errorCode = undefined;
      } else {
        task.state = 'failed';
        task.errorCode = 'DOWNLOAD_INTERRUPTED';
        task.error = item.error
          ? `Download interrupted: ${item.error}. Retry to continue.`
          : 'Download interrupted. Retry to continue.';
      }
      task.progress.bytesPerSec = 0;
      task.progress.etaMs = undefined;
    } else if (item.paused) {
      task.state = 'paused';
      task.progress.bytesPerSec = 0;
      task.progress.etaMs = undefined;
    } else if (task.state === 'queued' || task.state === 'preparing' || task.state === 'paused') {
      task.state = 'downloading';
    }

    task.updatedAt = now;
    if (persist) {
      if (prevState === task.state && !isTerminal(task.state)) {
        // Progress-only poll tick: coalesce the full-map write.
        this.schedulePersistTasks();
      } else {
        this.persistTasks();
      }
      this.broadcastTaskUpdate(task);
      this.syncActiveBadges();
    }
    if (isTerminal(task.state)) {
      this.chromeSamples.delete(task.id);
      if (this.isBrowserHlsTask(task)) {
        void this.offscreen.cleanupJob(task.id, task.runId).catch(() => {});
      }
      this.updateChromePolling();
      if (notify && prevState !== task.state && (task.state === 'completed' || task.state === 'failed')) {
        this.notifyUser(task);
      }
    }
    return true;
  }

  private updateChromePolling(): void {
    const hasUi = this.uiPorts.size > 0;
    const hasActiveChrome = Array.from(this.tasks.values()).some(
      (task) => task.engine === 'chrome' && !isTerminal(task.state),
    );

    if (!hasUi || !hasActiveChrome) {
      if (this.chromePollTimer) {
        clearInterval(this.chromePollTimer);
        this.chromePollTimer = null;
      }
      return;
    }

    if (this.chromePollTimer) return;
    this.chromePollTimer = setInterval(() => {
      void this.refreshChromeProgress().catch(() => {});
    }, CHROME_POLL_INTERVAL_MS);
  }

  private handleNativeStatus(status: NativeStatus): void {
    if (!status.connected) {
      this.nativeConnected = false;
      this.configSynced = false;
      // The host died: any submitted start was never (or no longer) running.
      this.nativeStartsPending.clear();
      this.updateNativeKeepalive();
      let changed = false;
      for (const task of this.tasks.values()) {
        if (task.engine !== 'native' || isTerminal(task.state)) continue;
        // Abort any in-flight start that was provisioning while the host went away.
        this.bumpTaskGeneration(task.id);
        if (!isActive(task.state)) continue;
        task.state = 'queued';
        task.interrupted = true;
        if (task.progress) {
          task.progress.bytesPerSec = 0;
          task.progress.etaMs = undefined;
        }
        task.updatedAt = Date.now();
        this.broadcastTaskUpdate(task);
        changed = true;
      }
      if (changed) {
        this.persistTasks().catch(() => {});
        this.syncActiveBadges();
      }
      this.broadcastNativeStatus(status);
      this.emitWorkStateChange();
      return;
    }

    this.nativeConnected = true;
    this.broadcastNativeStatus(status);
    this.emitWorkStateChange();
    void this.onNativeConnected().catch(() => {});
  }

  private broadcastNativeStatus(status: NativeStatus): void {
    for (const port of this.uiPorts) {
      try {
        port.postMessage({ type: 'native.status', native: status });
      } catch {
        this.uiPorts.delete(port);
        this.updateChromePolling();
      }
    }
  }

  private async onNativeConnected(): Promise<void> {
    await this.init();
    this.syncNativeConfig();
    await this.resumeQueuedTasks();
    this.updateNativeKeepalive();
  }

  private syncNativeConfig(): void {
    if (!this.nativeConnected || this.configSynced) return;
    this.configSynced = true;
    this.client
      .sendRequest({
        type: 'config',
        maxSimultaneous: this.settings.maxSimultaneous,
      })
      .catch(() => {
        this.configSynced = false;
      });
  }

  private broadcastTaskUpdate(task: DownloadTask): void {
    const sanitized = sanitizeTaskForUi(task);
    for (const port of this.uiPorts) {
      try {
        port.postMessage({ type: 'task.update', task: sanitized });
      } catch {
        this.uiPorts.delete(port);
        this.updateChromePolling();
      }
    }
  }

  private broadcastTaskRemoval(taskId: string): void {
    for (const port of this.uiPorts) {
      try {
        port.postMessage({ type: 'task.remove', taskId });
      } catch {
        this.uiPorts.delete(port);
        this.updateChromePolling();
      }
    }
  }

  public broadcastMediaUpdate(tabId: number, item: MediaItem): void {
    for (const port of this.uiPorts) {
      try {
        port.postMessage({ type: 'media.detected', tabId, item });
      } catch {
        this.uiPorts.delete(port);
        this.updateChromePolling();
      }
    }
  }

  public broadcastMediaClear(tabId: number): void {
    for (const port of this.uiPorts) {
      try {
        port.postMessage({ type: 'media.cleared', tabId });
      } catch {
        this.uiPorts.delete(port);
        this.updateChromePolling();
      }
    }
  }

  private notificationButtonsFor(task: DownloadTask): string[] | undefined {
    if (task.state === 'completed') return ['Open file', 'Show in folder'];
    if (task.state === 'failed') return ['Retry', 'Open dashboard'];
    return undefined;
  }

  /** Chrome only renders notification buttons when the onButtonClicked event exists. */
  private notificationButtonsSupported(): boolean {
    try {
      return (
        typeof chrome !== 'undefined' &&
        Boolean(chrome.notifications) &&
        typeof chrome.notifications.onButtonClicked?.addListener === 'function'
      );
    } catch {
      return false;
    }
  }

  /**
   * Map a notification button click to the task action it should trigger. Returns null for
   * notifications that no longer map to a task (e.g. history was cleared).
   */
  getNotificationButtonAction(
    notificationId: string,
    buttonIndex: number,
  ): { taskId: string; action: 'open' | 'reveal' | 'retry' | 'dashboard' } | null {
    const taskId =
      this.notificationTaskIds.get(notificationId) ??
      // Notification buttons must keep working after a service-worker restart, when the in-memory
      // map is gone: the notification id is deterministic (`viddock_<taskId>`).
      (notificationId.startsWith('viddock_') ? notificationId.slice('viddock_'.length) : undefined);
    if (!taskId) return null;
    const task = this.tasks.get(taskId);
    if (!task) return null;
    if (task.state === 'completed') {
      return { taskId, action: buttonIndex === 0 ? 'open' : 'reveal' };
    }
    if (task.state === 'failed') {
      return { taskId, action: buttonIndex === 0 ? 'retry' : 'dashboard' };
    }
    return null;
  }

  private async notifyUser(task: DownloadTask): Promise<void> {
    if (!this.settings.notifications) return;
    if (task.state === 'cancelled' || this.cancelledByUser.has(task.id)) return;
    try {
      if (typeof chrome === 'undefined' || !chrome.notifications) return;
      const isSuccess = task.state === 'completed';
      const notificationId = `viddock_${task.id}`;
      const options: chrome.notifications.NotificationOptions<true> = {
        type: 'basic',
        iconUrl: 'icons/icon-128.png',
        title: isSuccess ? 'VidDock Download Complete' : 'VidDock Download Failed',
        message: isSuccess
          ? `Successfully downloaded: ${task.title}`
          : `Failed downloading: ${task.title} (${task.error || 'Unknown error'})`,
      };
      const buttons = this.notificationButtonsSupported() ? this.notificationButtonsFor(task) : undefined;
      if (buttons) options.buttons = buttons.map((title) => ({ title }) as chrome.notifications.ButtonOptions);

      try {
        await chrome.notifications.create(notificationId, options);
      } catch (err) {
        // Degrade gracefully on platforms/builds that reject notification buttons.
        if (!options.buttons) throw err;
        delete options.buttons;
        await chrome.notifications.create(notificationId, options);
      }
      this.notificationTaskIds.set(notificationId, task.id);
    } catch {}
  }

  private async syncActiveBadges(): Promise<void> {
    // Task lifecycle changed: let the watchdog gate re-evaluate its alarm (only on real changes).
    this.emitWorkStateChangeIfChanged();
    this.updateNativeKeepalive();
    const activeCount = Array.from(this.tasks.values()).filter((t) => isActive(t.state)).length;
    try {
      if (typeof chrome !== 'undefined' && chrome.tabs) {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (activeTab?.id) {
          await mediaStore.updateTabBadge(activeTab.id, activeCount);
        }
      }
    } catch {}
  }

  /**
   * Keep the MV3 service worker alive while a native job is active: the host's update stream is
   * mostly one-way, so send a lightweight `hello` that also counts as extension activity.
   */
  private updateNativeKeepalive(): void {
    const hasActiveNative =
      this.nativeConnected &&
      Array.from(this.tasks.values()).some((task) => task.engine === 'native' && isActive(task.state));

    if (hasActiveNative) {
      if (this.nativeKeepaliveTimer !== null) return;
      this.nativeKeepaliveTimer = setInterval(() => {
        this.client.sendRequest({ type: 'hello' }, NATIVE_KEEPALIVE_TIMEOUT_MS).catch(() => {});
      }, NATIVE_KEEPALIVE_INTERVAL_MS);
      return;
    }

    if (this.nativeKeepaliveTimer !== null) {
      clearInterval(this.nativeKeepaliveTimer);
      this.nativeKeepaliveTimer = null;
    }
  }

  /** Await all queued storage writes and completion backfills (used by tests and shutdown-sensitive callers). */
  async flushPersistence(): Promise<void> {
    const pendingBackfills = Array.from(this.chromeBackfills);
    if (pendingBackfills.length > 0) {
      await Promise.allSettled(pendingBackfills);
    }
    if (this.persistProgressTimer !== null) {
      await this.persistTasks();
    }
    await this.persistChain;
  }

  /**
   * Coalesce progress-only writes: at most one full snapshot write per window. A fixed window is
   * used instead of a trailing debounce so a continuous 500 ms host update stream still persists
   * progress at least once per second while the service worker is alive.
   */
  private schedulePersistTasks(): void {
    if (this.persistProgressTimer !== null) return;
    this.persistProgressTimer = setTimeout(() => {
      this.persistProgressTimer = null;
      this.persistTasks().catch(() => {});
    }, PERSIST_PROGRESS_WINDOW_MS);
  }

  /** Evict expired terminal tasks plus the oldest overflow beyond the history cap. */
  private pruneTerminalTasks(): string[] {
    const now = Date.now();
    const terminal: DownloadTask[] = [];
    for (const task of this.tasks.values()) {
      if (isTerminal(task.state)) terminal.push(task);
    }
    if (terminal.length === 0) return [];

    const evict = new Set<DownloadTask>();
    for (const task of terminal) {
      // Age-based retention bound: terminal history must not keep signed URLs indefinitely.
      if (now - task.updatedAt > this.terminalTaskMaxAgeMs) evict.add(task);
    }
    const remaining = terminal.filter((task) => !evict.has(task));
    const overflow = remaining.length - this.terminalTaskCap;
    if (overflow > 0) {
      remaining.sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt);
      for (const task of remaining.slice(0, overflow)) evict.add(task);
    }
    if (evict.size === 0) return [];

    const evicted: string[] = [];
    for (const task of evict) {
      this.tasks.delete(task.id);
      this.cancelledByUser.delete(task.id);
      this.chromeSamples.delete(task.id);
      this.nativeStartsPending.delete(task.id);
      if (task.chromeDownloadId !== undefined) this.chromeDeltaBuffer.delete(task.chromeDownloadId);
      this.forgetNotificationForTask(task.id);
      evicted.push(task.id);
    }
    return evicted;
  }

  /** Drop the notification-id mapping for a task that left history. */
  private forgetNotificationForTask(taskId: string): void {
    for (const [notificationId, mappedTaskId] of this.notificationTaskIds) {
      if (mappedTaskId === taskId) this.notificationTaskIds.delete(notificationId);
    }
  }

  private markStorageHealthy(): void {
    this.storageHealthy = true;
    this.persistWarning = undefined;
  }

  private markStorageUnhealthy(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.storageHealthy = false;
    this.persistWarning = `Storage write failed${message ? `: ${message}` : ''}. Changes may not survive a restart.`;
  }

  /** Write chrome.storage.local with one bounded retry; failures surface via getStorageStatus(). */
  private async writeStorage(items: Record<string, unknown>): Promise<void> {
    try {
      await chrome.storage.local.set(items);
      this.markStorageHealthy();
      return;
    } catch {
      // Fall through to a single delayed retry: transient quota/IO stalls are the common case.
    }
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, STORAGE_RETRY_DELAY_MS));
      await chrome.storage.local.set(items);
      this.markStorageHealthy();
    } catch (error) {
      this.markStorageUnhealthy(error);
      throw error;
    }
  }

  private persistTasks(): Promise<void> {
    // A newer immediate snapshot supersedes any pending coalesced progress write.
    if (this.persistProgressTimer !== null) {
      clearTimeout(this.persistProgressTimer);
      this.persistProgressTimer = null;
    }
    for (const evictedId of this.pruneTerminalTasks()) {
      this.broadcastTaskRemoval(evictedId);
    }

    const serialized: Record<string, DownloadTask> = {};
    for (const [id, task] of this.tasks.entries()) {
      // Terminal history is long-lived, so strip signed/credential query parameters from it;
      // the in-memory record keeps them for resume/re-download within this SW lifetime.
      serialized[id] = isTerminal(task.state) ? sanitizeTerminalTaskForStorage(task) : sanitizeTaskForStorage(task);
    }

    // Chain writes so an older snapshot can never overwrite a newer one.
    this.persistChain = this.persistChain.then(async () => {
      try {
        await this.writeStorage({ tasks: serialized });
      } catch {}
    });
    return this.persistChain;
  }
}

export const taskCoordinator = new TaskCoordinator();
