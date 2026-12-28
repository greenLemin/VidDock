/** Extension-internal messaging (popup / manager <-> service worker, content scripts -> service worker). */
import type { DownloadTask, DualStreamLayout, LiveMode, MediaItem, Settings, TaskProgress } from './types.ts';

export interface NativeStatus {
  connected: boolean;
  /** Native protocol version reported by the companion host handshake. */
  protocol?: number;
  version?: string;
  ffmpeg?: string;
  ffprobe?: string;
  platform?: string;
  defaultOutputDir?: string;
  error?: string;
}

export interface StartDownloadParams {
  itemId: string;
  qualityId?: string;
  audioId?: string;
  subtitleIds?: string[];
  container?: Settings['container'];
  /** Download every feed of a presentation group into one multi-track file. */
  mergeGroup?: boolean;
  /** Dual-stream layout for multi-track presentations (default: multi-track). */
  layout?: DualStreamLayout;
  liveMode?: LiveMode;
  liveDurationSeconds?: number;
}

/** Terminal task states that history-clear requests may target individually. */
export type ClearableTaskScope = 'completed' | 'failed' | 'cancelled';

export type BgRequest =
  | { type: 'getState'; tabId?: number }
  | { type: 'refresh'; tabId: number }
  | { type: 'startDownload'; params: StartDownloadParams }
  | {
      type: 'taskAction';
      taskId: string;
      action: 'pause' | 'resume' | 'cancel' | 'stop' | 'retry' | 'remove' | 'open' | 'reveal' | 'start' | 'force-start';
    }
  | { type: 'clearCompleted' }
  /** Remove only the requested terminal task scopes; returns `{ removed }`. */
  | { type: 'clearFinished'; scopes: ClearableTaskScope[] }
  /** Re-submit a terminal task's stored request as a brand-new task (history is left untouched). */
  | { type: 'redownload'; taskId: string }
  | { type: 'getSettings' }
  | { type: 'setSettings'; settings: Partial<Settings> }
  | { type: 'nativeStatus' }
  | { type: 'diagnostics' }
  | { type: 'cacheInfo' }
  | { type: 'cacheClear' };

/** Health of `chrome.storage.local` writes, surfaced to the UI so silent data-loss stops. */
export interface StorageStatus {
  healthy: boolean;
  warning?: string;
}

export interface PopupState {
  tabId: number;
  tabTitle: string;
  tabUrl: string;
  items: MediaItem[];
  tasks: DownloadTask[];
  settings: Settings;
  native: NativeStatus;
  scanning: boolean;
  /** Present when the background reports storage-write health (may be omitted by older callers). */
  storage?: StorageStatus;
}

export type BgResponse<T = unknown> = { ok: true; data: T } | { ok: false; error: string };

export interface DomMediaItem {
  url: string;
  kind: 'video' | 'audio';
  title?: string;
  duration?: number;
  poster?: string;
  blob?: boolean;
  width?: number;
  height?: number;
  drmDetected?: boolean;
  unsupportedReason?: string;
}

export interface DomMediaReport {
  type: 'domMedia';
  pageTitle: string;
  pageUrl: string;
  media: DomMediaItem[];
  ogTitle?: string;
  isIframe?: boolean;
}

export interface DetectedMediaItem {
  id?: string;
  url: string;
  title: string;
  source: 'video_tag' | 'network_sniff' | 'mediasite' | 'iframe';
  protocol: 'direct' | 'hls' | 'dash' | 'mediasite';
  quality?: string;
  posterUrl?: string;
  duration?: number;
  drmDetected: boolean;
  unsupportedReason?: string;
  width?: number;
  height?: number;
}

export interface MediaDetectedReport {
  type: 'MEDIA_DETECTED';
  media: DetectedMediaItem;
  pageUrl?: string;
  pageTitle?: string;
  isIframe?: boolean;
}

export interface MediasiteReport {
  type: 'mediasiteOptions';
  pageUrl: string;
  payload: unknown;
}

export type ContentReport = DomMediaReport | MediasiteReport | MediaDetectedReport;

/** Commands sent from the background service worker to the MV3 offscreen document. */
export interface OffscreenHlsStartCommand {
  target: 'offscreen';
  type: 'offscreen.hls.start';
  taskId: string;
  runId: string;
  url: string;
  variantUrl?: string;
  audioUrl?: string;
  audioOnly?: boolean;
  fileName: string;
  options: {
    segmentConcurrency: number;
    maxRetries: number;
    retryBaseMs: number;
  };
}

export interface OffscreenHlsCancelCommand {
  target: 'offscreen';
  type: 'offscreen.hls.cancel';
  taskId: string;
  runId?: string;
}

export interface OffscreenHlsCleanupCommand {
  target: 'offscreen';
  type: 'offscreen.hls.cleanup';
  taskId: string;
  runId?: string;
}

export interface OffscreenHlsListActiveCommand {
  target: 'offscreen';
  type: 'offscreen.hls.listActive';
}

export type OffscreenCommand =
  OffscreenHlsStartCommand | OffscreenHlsCancelCommand | OffscreenHlsCleanupCommand | OffscreenHlsListActiveCommand;

/** Events sent from the MV3 offscreen document back to the background service worker. */
export interface OffscreenHlsProgressEvent {
  target: 'background';
  type: 'offscreen.hls.progress';
  taskId: string;
  runId: string;
  state: 'preparing' | 'downloading';
  progress: TaskProgress;
}

export interface OffscreenHlsReadyEvent {
  target: 'background';
  type: 'offscreen.hls.ready';
  taskId: string;
  runId: string;
  blobUrl: string;
  ext: string;
  outputBytes: number;
  segmentsTotal: number;
}

export interface OffscreenHlsFailedEvent {
  target: 'background';
  type: 'offscreen.hls.failed';
  taskId: string;
  runId: string;
  error: string;
  errorCode: string;
}

export interface OffscreenHlsCancelledEvent {
  target: 'background';
  type: 'offscreen.hls.cancelled';
  taskId: string;
  runId: string;
}

export type OffscreenEvent =
  OffscreenHlsProgressEvent | OffscreenHlsReadyEvent | OffscreenHlsFailedEvent | OffscreenHlsCancelledEvent;
