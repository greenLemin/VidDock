/** Extension-internal messaging (popup / manager <-> service worker, content scripts -> service worker). */
import type { DownloadTask, DualStreamLayout, LiveMode, MediaItem, Settings } from './types.ts';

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

/** Queue-wide bulk actions supported by the Dashboard toolbar and coordinator. */
export type BulkTaskAction = 'pause' | 'resume' | 'retry' | 'cancel';

/** Outcome counts returned by `bulkTaskAction`. */
export interface BulkTaskActionResult {
  affected: number;
  skipped: number;
  failed: number;
}

export type BgRequest =
  | { type: 'getState'; tabId?: number }
  | { type: 'refresh'; tabId: number }
  | { type: 'startDownload'; params: StartDownloadParams }
  | {
      type: 'taskAction';
      taskId: string;
      action: 'pause' | 'resume' | 'cancel' | 'stop' | 'retry' | 'remove' | 'open' | 'reveal' | 'start' | 'force-start';
    }
  /** Queue-wide bulk action across eligible tasks; returns `{ affected, skipped, failed }`. */
  | { type: 'bulkTaskAction'; action: BulkTaskAction }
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
