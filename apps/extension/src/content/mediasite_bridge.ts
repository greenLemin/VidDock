/**
 * Shared message protocol and validation helpers for bridging Mediasite
 * `GetPlayerOptions` payloads from the MAIN-world network hook to the
 * isolated-world `MediasiteDetector` content script.
 */

export const MEDIASITE_OPTIONS_BRIDGE_TYPE = 'viddock:mediasite:player-options' as const;
export const MEDIASITE_OPTIONS_REPLAY_TYPE = 'viddock:mediasite:replay-options' as const;
export const MEDIASITE_OPTIONS_CLEAR_TYPE = 'viddock:mediasite:clear-options' as const;

/** Hard upper bound (5 MiB) matching `MAX_MANIFEST_BYTES` in the background sniffer. */
export const MAX_MEDIASITE_OPTIONS_BYTES = 5 * 1024 * 1024;

export interface MediasiteOptionsBridgeMessage {
  type: typeof MEDIASITE_OPTIONS_BRIDGE_TYPE;
  pageUrl: string;
  payload: unknown;
}

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function utf8ByteLength(text: string): number {
  if (textEncoder) {
    return textEncoder.encode(text).byteLength;
  }
  // Fallback if TextEncoder is unavailable in a minimal test environment.
  return unescape(encodeURIComponent(text)).length;
}

export function isWithinTextByteLimit(text: string, limit = MAX_MEDIASITE_OPTIONS_BYTES): boolean {
  if (text.length > limit) return false;
  return utf8ByteLength(text) <= limit;
}

export function isWithinPayloadByteLimit(payload: unknown, limit = MAX_MEDIASITE_OPTIONS_BYTES): boolean {
  try {
    const serialized = JSON.stringify(payload);
    if (typeof serialized !== 'string') return false;
    return isWithinTextByteLimit(serialized, limit);
  } catch {
    return false;
  }
}

export function hasPresentationObject(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  const root =
    record.d && typeof record.d === 'object' && !Array.isArray(record.d)
      ? (record.d as Record<string, unknown>)
      : record;
  return Boolean(root.Presentation && typeof root.Presentation === 'object' && !Array.isArray(root.Presentation));
}

export function getSafeOrigin(win: Window | undefined): string | null {
  try {
    const origin = win?.location?.origin;
    if (typeof origin !== 'string' || !origin || origin === 'null') {
      return null;
    }
    return origin;
  } catch {
    return null;
  }
}
