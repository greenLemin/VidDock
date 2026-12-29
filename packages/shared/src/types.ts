/** Core domain types shared by the extension and the native companion. */

export type MediaKind = 'direct' | 'hls' | 'dash';

export interface Quality {
  /** Stable identifier within a MediaItem. */
  id: string;
  label: string;
  height?: number;
  width?: number;
  bandwidth?: number;
  codecs?: string;
  frameRate?: number;
  /** HLS variant playlist URL (absolute) or DASH representation id. */
  ref: string;
  /** HLS: audio group the variant references (if any). */
  audioGroup?: string;
  sizeBytes?: number;
}

export interface AudioTrack {
  id: string;
  label: string;
  language?: string;
  /** HLS media-playlist URL or DASH representation id. */
  ref: string;
  groupId?: string;
  isDefault?: boolean;
  bandwidth?: number;
}

export interface SubtitleTrack {
  id: string;
  label: string;
  language?: string;
  url: string;
  format: 'vtt' | 'srt' | 'ttml' | 'unknown';
}

/** Layout strategies for multi-feed / dual-stream video presentations (e.g. Mediasite camera + slides). */
export type DualStreamLayout = 'separate' | 'side-by-side' | 'pip' | 'multi-track';

/** Metadata for an individual slide within a presentation. */
export interface MediasiteSlide {
  /** 0-based sequential slide index in presentation order. */
  index: number;
  /** Slide title or name (if available). */
  title?: string;
  /** Presentation timestamp in milliseconds. */
  timeMs: number;
  /** Presentation timestamp in seconds (timeMs / 1000). */
  timeSec: number;
  /** Absolute or resolved URL to the slide thumbnail image (if available). */
  thumbnailUrl?: string;
}

export interface MediasiteMediaUrl {
  url: string;
  mimeType: string;
  kind: MediaKind | 'smooth';
  /** Derived (unverified) alternative URL, e.g. HLS for a Smooth Streaming manifest. */
  derivedHls?: string;
}

export interface MediasiteStream {
  index: number;
  streamType?: number;
  label: string;
  urls: MediasiteMediaUrl[];
  /** True when the stream is only slide images (no downloadable video). */
  slidesOnly: boolean;
  slides?: MediasiteSlide[];
}

export interface MediasiteCaption {
  url: string;
  language?: string;
  label: string;
}

export interface MediasitePresentation {
  title: string;
  durationSec?: number;
  presenters: string[];
  streams: MediasiteStream[];
  slides: MediasiteSlide[];
  captions: MediasiteCaption[];
  presentationId?: string;
  layout?: DualStreamLayout;
}

export type MediaSource = 'network' | 'dom' | 'mediasite';

export interface MediaItem {
  id: string;
  tabId: number;
  kind: MediaKind;
  /** Manifest URL (hls/dash) or file URL (direct). */
  url: string;
  title: string;
  pageUrl: string;
  durationSec?: number;
  qualities: Quality[];
  audioTracks: AudioTrack[];
  subtitles: SubtitleTrack[];
  mimeType?: string;
  sizeBytes?: number;
  thumbnail?: string;
  source: MediaSource;
  /** Items belonging to the same presentation (e.g. Mediasite) share a group id. */
  groupId?: string;
  /** Human label for multi-feed presentations, e.g. "Primary video". */
  trackLabel?: string;
  hasVideo: boolean;
  hasAudio: boolean;
  isLive?: boolean;
  /** Set when VidDock cannot download this stream (DRM, live, ...). */
  unsupportedReason?: string;
  detectedAt: number;
  /** Suggested or active dual-stream layout for multi-track presentations. */
  layout?: DualStreamLayout;
  /** Timed image slides associated with this presentation (e.g. Mediasite image-slide decks). */
  slides?: MediasiteSlide[];
}

export type LiveMode = 'dvr' | 'duration' | 'until_stopped';

export type TaskState =
  'queued' | 'preparing' | 'downloading' | 'processing' | 'verifying' | 'completed' | 'paused' | 'failed' | 'cancelled';

export interface TaskProgress {
  bytesDownloaded: number;
  totalBytes?: number;
  bytesPerSec: number;
  segmentsDone: number;
  segmentsTotal: number;
  /** 0..100 */
  percent: number;
  stage?: string;
  elapsedMs: number;
  etaMs?: number;
}

export interface TaskInfo {
  id: string;
  /** Host-side run generation. Updates from an older run must be ignored after retry/restart. */
  runId?: string;
  title: string;
  state: TaskState;
  progress: TaskProgress;
  outputPath?: string;
  outputBytes?: number;
  error?: string;
  errorCode?: string;
  warnings?: string[];
  isLive?: boolean;
  liveMode?: LiveMode;
  createdAt: number;
  updatedAt: number;
}

/** A task as tracked by the extension (may be backed by Chrome downloads or the native host). */
export interface DownloadTask extends TaskInfo {
  engine: 'chrome' | 'native';
  kind: MediaKind;
  sourceUrl: string;
  pageUrl: string;
  qualityLabel?: string;
  /** Poster/thumbnail URL copied from the detected item (already validated at the detection boundary). */
  thumbnail?: string;
  /** Chrome download id, when engine === 'chrome'. */
  chromeDownloadId?: number;
  /** Request stored for resume/retry (never includes credentials). */
  request?: NativeDownloadRequest;
  /** Set to true when an active download was interrupted by host disconnect or service worker restart. */
  interrupted?: boolean;
}

export type Container = 'auto' | 'mp4' | 'mkv' | 'webm';

export interface RequestHeaders {
  /**
   * Legacy single-origin cookie header. Only applied to the primary track origin by the host.
   * New callers must use `cookies` so credentials are scoped per origin.
   * @deprecated
   */
  cookie?: string;
  /** Per-origin Cookie header values. Keys are http(s) origins, e.g. `https://media.example.com`. */
  cookies?: Record<string, string>;
  referer?: string;
  userAgent?: string;
}

export interface DownloadOptions {
  segmentConcurrency: number;
  maxRetries: number;
  retryBaseMs: number;
  segmentToleranceRate?: number;
  liveMode?: LiveMode;
  liveDurationSeconds?: number;
}

export interface NativeSlide {
  /** Absolute http(s) URL to the slide image. */
  url: string;
  /** Presentation timestamp in seconds (>= 0). */
  timeSec: number;
  /** Optional slide title or label. */
  title?: string;
}

export type NativeTrack =
  | {
      type: 'hls';
      /** Master or media playlist URL. */
      url: string;
      /** Selected variant playlist URL (absolute), when `url` is a master playlist. */
      variantUrl?: string;
      /** Selected separate audio playlist URL. */
      audioUrl?: string;
      label?: string;
      /** When true, only the audio rendition is downloaded (audio-only request). */
      audioOnly?: boolean;
    }
  | {
      type: 'dash';
      url: string;
      videoRepId?: string;
      audioRepId?: string;
      label?: string;
      /** When true, only the selected audio representation is downloaded. */
      audioOnly?: boolean;
    }
  | { type: 'direct'; url: string; label?: string; audioOnly?: boolean }
  | {
      type: 'slides';
      /** Optional representative slide URL (first slide). */
      url?: string;
      /** Timed slide images synthesized into a video track via FFmpeg concat demuxer. */
      slides: NativeSlide[];
      label?: string;
      audioOnly?: boolean;
    };

export interface NativeSubtitle {
  url: string;
  language?: string;
  label?: string;
}

export interface NativeDownloadRequest {
  taskId: string;
  /** Unique per start/retry attempt. The host echoes it on every TaskInfo update. */
  runId?: string;
  title: string;
  /** Base file name without extension. Sanitized again by the host. */
  fileName: string;
  /** Output directory; the host restricts this to the user's home directory. */
  outputDir?: string;
  container: Container;
  tracks: NativeTrack[];
  subtitles: NativeSubtitle[];
  subtitleMode: 'none' | 'separate' | 'embed';
  headers: RequestHeaders;
  options: DownloadOptions;
  expectedDurationSec?: number;
  /** Dual-stream layout for multi-track presentations (default: multi-track). */
  layout?: DualStreamLayout;
  /** Optional presentation-level timed image slides to synthesize into a video track. */
  slides?: NativeSlide[];
}

export interface Settings {
  preferredQuality: 'best' | 1080 | 720 | 480 | 360;
  container: Container;
  filenameTemplate: string;
  maxSimultaneous: number;
  segmentConcurrency: number;
  maxRetries: number;
  retryBaseMs: number;
  notifications: boolean;
  theme: 'system' | 'light' | 'dark';
  subtitleMode: 'none' | 'separate' | 'embed';
  outputDir: string;
  /** Use Chrome's download manager for plain files instead of the companion. */
  directViaChrome: boolean;
  /** Minimum size for network-detected plain media files (bytes). */
  minDirectBytes: number;
  /** User's dual-stream layout preference for multi-feed presentations. */
  dualStreamLayout: DualStreamLayout;
  segmentToleranceRate?: number;
}

export const DEFAULT_SETTINGS: Settings = {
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
};
