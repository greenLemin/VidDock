/**
 * Centralized structured error catalog and recovery mapping shared across the
 * popup, dashboard, and settings surfaces.
 *
 * Raw backend text (FFmpeg stderr tails, ffprobe messages, exit codes, Node
 * stack strings) must stay separated from the primary user-facing copy and be
 * surfaced only inside on-demand technical diagnostics.
 */

export type StructuredErrorCode =
  | 'NO_FFMPEG'
  | 'FFMPEG_FAILED'
  | 'BAD_MEDIA'
  | 'HTTP_401'
  | 'HTTP_403'
  | 'SEGMENT_MISSING'
  | 'DISK_FULL'
  | 'PATH_ERROR'
  | 'ERROR';

export type SettingsAnchor = '#companion' | '#companion-ffmpeg-setup' | '#companion-cache' | '#pref-output-dir';

export type ErrorRecoveryActionKind = 'open-settings' | 'reopen-page' | 'retry' | 'clean-cache';

export interface ErrorCatalogEntry {
  readonly code: StructuredErrorCode;
  readonly message: string;
  readonly actionLabel: string;
  readonly actionKind: ErrorRecoveryActionKind;
  readonly settingsAnchor: SettingsAnchor;
}

export interface ResolvedErrorPresentation {
  readonly code: StructuredErrorCode | string;
  readonly message: string;
  readonly actionLabel: string;
  readonly actionKind: ErrorRecoveryActionKind;
  readonly settingsAnchor: SettingsAnchor;
  /** Raw backend/runtime diagnostic string, kept out of the primary error line. */
  readonly technicalDetails?: string;
}

export const SETTINGS_RECOVERY_ANCHORS = {
  companion: '#companion',
  ffmpegSetup: '#companion-ffmpeg-setup',
  cache: '#companion-cache',
  outputDir: '#pref-output-dir',
} as const satisfies Record<string, SettingsAnchor>;

export const ERROR_CATALOG: Readonly<Record<StructuredErrorCode, ErrorCatalogEntry>> = {
  NO_FFMPEG: {
    code: 'NO_FFMPEG',
    message: 'FFmpeg is required to process this stream, but it was not found on your computer.',
    actionLabel: 'Install FFmpeg',
    actionKind: 'open-settings',
    settingsAnchor: '#companion-ffmpeg-setup',
  },
  FFMPEG_FAILED: {
    code: 'FFMPEG_FAILED',
    message: 'Video processing failed while combining the downloaded stream. Check companion diagnostics or retry.',
    actionLabel: 'Open Companion Diagnostics',
    actionKind: 'open-settings',
    settingsAnchor: '#companion',
  },
  BAD_MEDIA: {
    code: 'BAD_MEDIA',
    message: 'The downloaded stream could not be verified as valid media. Refresh the page and try again.',
    actionLabel: 'Retry Download',
    actionKind: 'retry',
    settingsAnchor: '#companion',
  },
  HTTP_401: {
    code: 'HTTP_401',
    message: 'Authentication required to access this stream. Reopen the video page to refresh your session.',
    actionLabel: 'Reopen Page to Refresh Session',
    actionKind: 'reopen-page',
    settingsAnchor: '#companion',
  },
  HTTP_403: {
    code: 'HTTP_403',
    message: 'Access forbidden for this stream. Reopen the video page to refresh your session.',
    actionLabel: 'Reopen Page to Refresh Session',
    actionKind: 'reopen-page',
    settingsAnchor: '#companion',
  },
  SEGMENT_MISSING: {
    code: 'SEGMENT_MISSING',
    message: 'Stream segments could not be retrieved from the server. Retry the download or refresh the page.',
    actionLabel: 'Retry Download',
    actionKind: 'retry',
    settingsAnchor: '#companion',
  },
  DISK_FULL: {
    code: 'DISK_FULL',
    message: 'Disk space is full. Free up storage or clear temporary download cache in Settings.',
    actionLabel: 'Clean Work Cache',
    actionKind: 'clean-cache',
    settingsAnchor: '#companion-cache',
  },
  PATH_ERROR: {
    code: 'PATH_ERROR',
    message: 'Could not write to the output folder. Check permissions or choose another folder in Settings.',
    actionLabel: 'Check Output Folder',
    actionKind: 'open-settings',
    settingsAnchor: '#pref-output-dir',
  },
  ERROR: {
    code: 'ERROR',
    message: 'The download failed unexpectedly. Retry the download or check companion diagnostics in Settings.',
    actionLabel: 'Open Companion Diagnostics',
    actionKind: 'open-settings',
    settingsAnchor: '#companion',
  },
};

export function getSettingsRecoveryPath(anchor: SettingsAnchor = '#companion'): string {
  return `settings/index.html${anchor}`;
}

export function isStructuredErrorCode(code?: string): code is StructuredErrorCode {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_CATALOG, code);
}

export function getErrorCatalogEntry(errorCode?: string): ErrorCatalogEntry | undefined {
  return isStructuredErrorCode(errorCode) ? ERROR_CATALOG[errorCode] : undefined;
}

const TECHNICAL_ERROR_PATTERN =
  /\b(ffmpeg\s+failed|ffprobe\s+failed|exit\s+(code\s+)?\d+|enospc|eacces|eperm|enoent|econnrefused|econnreset|etimedout|epipe|typeerror|referenceerror|syntaxerror|rangeerror)\b|\n\s*at\s+/i;

/** Returns true when a raw error string looks like stderr output, exit codes, or a Node stack/errno. */
export function isTechnicalErrorText(rawText?: string): boolean {
  if (!rawText) return false;
  return TECHNICAL_ERROR_PATTERN.test(rawText);
}

/** Best-effort mapping from unstructured error strings to a catalog code. */
export function inferErrorCodeFromText(rawText?: string): StructuredErrorCode | undefined {
  if (!rawText) return undefined;
  const text = rawText.trim();
  if (!text) return undefined;

  if (/\bno[_\s-]?ffmpeg\b|ffmpeg.*not found|requires?\s+ffmpeg/i.test(text)) return 'NO_FFMPEG';
  if (/\bffmpeg\s+failed\b|\bexit\s+(code\s+)?\d+\b/i.test(text)) return 'FFMPEG_FAILED';
  if (/\bffprobe\s+failed\b|not\s+valid\s+media|no\s+stream\s+segments\s+could\s+be\s+assembled/i.test(text)) {
    return 'BAD_MEDIA';
  }
  if (/\b401\b|\bunauthorized\b|authentication\s+required/i.test(text)) return 'HTTP_401';
  if (/\b403\b|\bforbidden\b/i.test(text)) return 'HTTP_403';
  if (/\bsegment\b.*\bmissing\b|\bmissing\s+segments\b/i.test(text)) return 'SEGMENT_MISSING';
  if (/\benospc\b|disk\s+(space\s+)?is\s+full|no\s+space\s+left/i.test(text)) return 'DISK_FULL';
  if (/\beacces\b|\beperm\b|permission\s+denied|output\s+folder|invalid\s+path/i.test(text)) return 'PATH_ERROR';

  return undefined;
}

/**
 * Resolve a structured error code and optional raw backend error text into
 * plain-language user copy, a recovery action, and optional technical details.
 */
export function resolveErrorPresentation(errorCode?: string, rawError?: string): ResolvedErrorPresentation {
  const trimmedRaw = typeof rawError === 'string' ? rawError.trim() : '';

  const entry = getErrorCatalogEntry(errorCode);
  if (entry) {
    return {
      ...entry,
      ...(trimmedRaw && trimmedRaw !== entry.message ? { technicalDetails: trimmedRaw } : {}),
    };
  }

  if (
    errorCode === 'HOST_NOT_INSTALLED' ||
    /native\s+companion|companion\s+to\s+download|native\s+host|specified\s+native\s+messaging\s+host\s+not\s+found/i.test(
      trimmedRaw,
    )
  ) {
    const message = 'Install or reconnect the VidDock native companion in Settings to download this stream.';
    return {
      code: errorCode || 'HOST_NOT_INSTALLED',
      message,
      actionLabel: 'Open Companion Setup',
      actionKind: 'open-settings',
      settingsAnchor: '#companion',
      ...(trimmedRaw && trimmedRaw !== message ? { technicalDetails: trimmedRaw } : {}),
    };
  }

  const inferred = inferErrorCodeFromText(trimmedRaw);
  if (inferred) {
    const inferredEntry = ERROR_CATALOG[inferred];
    return {
      ...inferredEntry,
      ...(trimmedRaw && trimmedRaw !== inferredEntry.message ? { technicalDetails: trimmedRaw } : {}),
    };
  }

  if (trimmedRaw && isTechnicalErrorText(trimmedRaw)) {
    return {
      ...ERROR_CATALOG.ERROR,
      technicalDetails: trimmedRaw,
    };
  }

  if (trimmedRaw) {
    return {
      code: errorCode || 'ERROR',
      message: trimmedRaw,
      actionLabel: 'Retry Download',
      actionKind: 'retry',
      settingsAnchor: '#companion',
    };
  }

  return { ...ERROR_CATALOG.ERROR };
}
