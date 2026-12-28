/**
 * Shared diagnostic types and privacy-first sanitizer used by both the native companion
 * and the browser extension. All diagnostic data stays local; no telemetry is ever sent.
 */
import type { CacheInfoData, HelloData } from './protocol.ts';
import type { Container, DownloadTask, DualStreamLayout, LiveMode, MediaKind, TaskState } from './types.ts';

export type HostDiagnosticLogLevel = 'info' | 'warn' | 'error';

export interface HostDiagnosticLogEntry {
  timestamp: string;
  level: HostDiagnosticLogLevel;
  message: string;
  code?: string;
}

export interface HostTaskCounts {
  total: number;
  active: number;
  queued: number;
  paused: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export interface HostLogBufferStats {
  maxEntries: number;
  maxBytes: number;
  dropped: number;
}

/** Extended native-host `diagnostics` response (backwards-compatible with HelloData + tasks). */
export interface HostDiagnosticsData extends HelloData {
  tasks: number;
  taskCounts: HostTaskCounts;
  cache: CacheInfoData;
  logs: HostDiagnosticLogEntry[];
  logBuffer: HostLogBufferStats;
}

/** Privacy-safe task summary for diagnostic bundles (never contains URLs, titles, or credentials). */
export interface SanitizedTaskDiagnostic {
  engine: 'chrome' | 'native';
  kind: MediaKind;
  state: TaskState;
  interrupted?: boolean;
  isLive?: boolean;
  liveMode?: LiveMode;
  errorCode?: string;
  error?: string;
  warnings?: string[];
  container?: Container;
  layout?: DualStreamLayout;
  trackCount?: number;
  subtitleCount?: number;
  progress: {
    percent: number;
    bytesDownloaded: number;
    totalBytes?: number;
    segmentsDone: number;
    segmentsTotal: number;
    stage?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface ExtensionTaskSummaryCounts extends HostTaskCounts {
  interrupted: number;
}

export interface CompanionDiagnosticSnapshot {
  connected: boolean;
  error?: string;
  protocol?: number;
  version?: string;
  platform?: string;
  node?: string;
  ffmpeg?: string;
  ffprobe?: string;
  defaultOutputDir?: string;
  tasks?: number;
  taskCounts?: HostTaskCounts;
  cache?: CacheInfoData;
  logs: HostDiagnosticLogEntry[];
  logBuffer?: HostLogBufferStats;
}

export interface DiagnosticReport {
  schemaVersion: 1;
  generatedAt: string;
  privacyNotice: string;
  extension: {
    version: string;
    manifestVersion: number;
    platform: string;
  };
  storage: {
    healthy: boolean;
    warning?: string;
  };
  companion: CompanionDiagnosticSnapshot;
  tasks: {
    counts: ExtensionTaskSummaryCounts;
    focusedTask?: SanitizedTaskDiagnostic;
    recentFailures: SanitizedTaskDiagnostic[];
  };
}

export const DIAGNOSTIC_PRIVACY_NOTICE =
  'Sanitized local diagnostic report. Cookies, authorization headers, signed query parameters, page/media URLs, titles, and local usernames have been removed. Nothing is uploaded automatically — review before sharing.';

export const MAX_DIAGNOSTIC_TEXT_LENGTH = 512;

export interface SanitizeTextOptions {
  homeDir?: string;
  maxLength?: number;
  redactStrings?: readonly string[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replace local user home directory paths (macOS, Linux, Windows, and optional explicit homeDir)
 * with `~` so local OS usernames never appear in diagnostic output.
 */
export function redactHomePaths(input: string, homeDir?: string): string {
  let out = input;

  if (homeDir && homeDir.length > 1) {
    const trimmed = homeDir.replace(/[\\/]+$/, '');
    if (trimmed.length > 1) {
      const normalized = trimmed.replace(/\\/g, '/');
      out = out.replace(new RegExp(escapeRegExp(trimmed), 'gi'), '~');
      if (normalized !== trimmed) {
        out = out.replace(new RegExp(escapeRegExp(normalized), 'gi'), '~');
      }
    }
  }

  // Windows: C:\Users\<username> or C:/Users/<username> (must run before POSIX /Users match)
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`<>:;,)]+/g, '~');
  out = out.replace(/[A-Za-z]:\/Users\/[^/\s"'`<>:;,)]+/g, '~');
  // macOS: /Users/<username>
  out = out.replace(/\/Users\/[^/\s"'`<>:;,)]+/g, '~');
  // Linux: /home/<username>
  out = out.replace(/\/home\/[^/\s"'`<>:;,)]+/g, '~');

  return out;
}

/**
 * Sanitize free-form diagnostic text (errors, warnings, host log messages):
 * - strips raw HTTP(S) URLs (including signed query strings, page URLs, media URLs)
 * - strips Authorization / Bearer / Basic / Cookie / Set-Cookie values
 * - strips standalone credential query parameter assignments (token=, sig=, x-amz-*, etc.)
 * - replaces local home directory usernames with `~`
 * - optionally redacts known sensitive literals (such as a task's lecture title)
 */
export function sanitizeDiagnosticText(input: string | undefined, opts: SanitizeTextOptions = {}): string | undefined {
  if (input === undefined || input === null) return undefined;
  let out = String(input);
  if (!out) return '';

  // 1. Replace any explicit sensitive strings (e.g., known task title or filename).
  if (opts.redactStrings) {
    for (const raw of opts.redactStrings) {
      const literal = raw.trim();
      if (literal.length >= 3) {
        out = out.replace(new RegExp(escapeRegExp(literal), 'gi'), '[redacted-title]');
      }
    }
  }

  // 2. Replace any http(s) URLs so page URLs, media URLs, and signed query strings never leak.
  out = out.replace(/https?:\/\/[^\s"'<>)\]]+/gi, '[redacted-url]');

  // 3. Strip Authorization / Bearer / Basic headers and tokens.
  out = out.replace(/\b(authorization\s*[:=]\s*)(?:bearer|basic|token)?\s*[^\s,;'"\r\n]+/gi, '$1[redacted]');
  out = out.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]');

  // 4. Strip Cookie / Set-Cookie header lines and inline cookie assignments.
  out = out.replace(/\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[redacted]');

  // 5. Strip standalone signed/credential query parameters if any survived outside a URL.
  out = out.replace(
    /\b(token|sig|signature|expires|exp|auth|key|policy|x-amz-[a-z0-9_-]+|sessionid|session|sid|access_token|id_token)=[^&\s"'<>]+/gi,
    '$1=[redacted]',
  );

  // 6. Replace local home directory paths and usernames with `~`.
  out = redactHomePaths(out, opts.homeDir);

  // 7. Normalize control characters (except spaces) and bound length.
  out = out.replace(/[\r\n\t]+/g, ' ').trim();
  const maxLength = opts.maxLength ?? MAX_DIAGNOSTIC_TEXT_LENGTH;
  if (out.length > maxLength) {
    out = `${out.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return out;
}

function toIsoTimestamp(ms: number | undefined): string {
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
    return new Date(ms).toISOString();
  }
  return new Date(0).toISOString();
}

/**
 * Project a DownloadTask down to non-identifying diagnostic metadata.
 * Raw URLs, titles, file paths, thumbnails, and request headers are omitted completely.
 */
export function sanitizeTaskForDiagnostics(
  task: DownloadTask,
  opts: { homeDir?: string } = {},
): SanitizedTaskDiagnostic {
  const redactStrings: string[] = [];
  if (task.title) redactStrings.push(task.title);
  if (task.request?.title) redactStrings.push(task.request.title);
  if (task.request?.fileName) redactStrings.push(task.request.fileName);

  const textOpts: SanitizeTextOptions = {
    homeDir: opts.homeDir,
    redactStrings,
  };

  const sanitizedError = task.error ? sanitizeDiagnosticText(task.error, textOpts) : undefined;
  const sanitizedWarnings =
    task.warnings && task.warnings.length > 0
      ? task.warnings.map((w) => sanitizeDiagnosticText(w, textOpts)).filter((w): w is string => Boolean(w))
      : undefined;

  const progress = task.progress;
  const summary: SanitizedTaskDiagnostic = {
    engine: task.engine,
    kind: task.kind,
    state: task.state,
    progress: {
      percent: typeof progress?.percent === 'number' && Number.isFinite(progress.percent) ? progress.percent : 0,
      bytesDownloaded:
        typeof progress?.bytesDownloaded === 'number' && Number.isFinite(progress.bytesDownloaded)
          ? progress.bytesDownloaded
          : 0,
      ...(typeof progress?.totalBytes === 'number' && Number.isFinite(progress.totalBytes)
        ? { totalBytes: progress.totalBytes }
        : {}),
      segmentsDone:
        typeof progress?.segmentsDone === 'number' && Number.isFinite(progress.segmentsDone)
          ? progress.segmentsDone
          : 0,
      segmentsTotal:
        typeof progress?.segmentsTotal === 'number' && Number.isFinite(progress.segmentsTotal)
          ? progress.segmentsTotal
          : 0,
      ...(progress?.stage ? { stage: sanitizeDiagnosticText(progress.stage, textOpts) } : {}),
    },
    createdAt: toIsoTimestamp(task.createdAt),
    updatedAt: toIsoTimestamp(task.updatedAt),
  };

  if (task.interrupted) summary.interrupted = true;
  if (task.isLive) summary.isLive = true;
  if (task.liveMode) summary.liveMode = task.liveMode;
  if (task.errorCode) summary.errorCode = task.errorCode;
  if (sanitizedError) summary.error = sanitizedError;
  if (sanitizedWarnings && sanitizedWarnings.length > 0) summary.warnings = sanitizedWarnings;
  if (task.request) {
    summary.container = task.request.container;
    if (task.request.layout) summary.layout = task.request.layout;
    summary.trackCount = task.request.tracks.length;
    summary.subtitleCount = task.request.subtitles.length;
  }

  return summary;
}

/** Sanitize a host diagnostics payload (redacts home directory paths and log messages). */
export function sanitizeHostDiagnostics(
  raw: Partial<HostDiagnosticsData>,
  opts: { homeDir?: string } = {},
): CompanionDiagnosticSnapshot {
  const logs: HostDiagnosticLogEntry[] = Array.isArray(raw.logs)
    ? raw.logs.map((entry) => ({
        timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : new Date(0).toISOString(),
        level: entry.level === 'warn' || entry.level === 'error' ? entry.level : 'info',
        message: sanitizeDiagnosticText(entry.message, { homeDir: opts.homeDir }) ?? '',
        ...(entry.code ? { code: entry.code } : {}),
      }))
    : [];

  return {
    connected: true,
    ...(typeof raw.protocol === 'number' ? { protocol: raw.protocol } : {}),
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    ...(typeof raw.platform === 'string' ? { platform: raw.platform } : {}),
    ...(typeof raw.node === 'string' ? { node: raw.node } : {}),
    ...(typeof raw.ffmpeg === 'string' ? { ffmpeg: redactHomePaths(raw.ffmpeg, opts.homeDir) } : {}),
    ...(typeof raw.ffprobe === 'string' ? { ffprobe: redactHomePaths(raw.ffprobe, opts.homeDir) } : {}),
    ...(typeof raw.defaultOutputDir === 'string'
      ? { defaultOutputDir: redactHomePaths(raw.defaultOutputDir, opts.homeDir) }
      : {}),
    ...(typeof raw.tasks === 'number' ? { tasks: raw.tasks } : {}),
    ...(raw.taskCounts ? { taskCounts: { ...raw.taskCounts } } : {}),
    ...(raw.cache ? { cache: { bytes: raw.cache.bytes, dirCount: raw.cache.dirCount } } : {}),
    logs,
    ...(raw.logBuffer ? { logBuffer: { ...raw.logBuffer } } : {}),
  };
}

/** Serialize a diagnostic report into readable indented JSON. */
export function formatDiagnosticReportJson(report: DiagnosticReport): string {
  return JSON.stringify(report, null, 2);
}
