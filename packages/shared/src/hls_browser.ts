/** Pure eligibility checks for browser-only (offscreen document) VOD HLS downloads. */
import type { MediaItem, Quality } from './types.ts';

export type BrowserHlsIneligibleReason = 'not-hls' | 'unsupported' | 'live' | 'mediasite-group' | 'split-audio';

export interface BrowserHlsEligibility {
  eligible: boolean;
  reason?: BrowserHlsIneligibleReason;
}

export interface BrowserHlsCheckOptions {
  /** Selected quality id (e.g. 'q0' or 'audio-only'). */
  qualityId?: string;
  /** Selected audio track id, if any. */
  audioId?: string;
  /** Explicit audio-only flag (overrides qualityId === 'audio-only' when true). */
  audioOnly?: boolean;
  /** True when downloading an individual feed of a Mediasite group in 'separate' mode. */
  allowSeparateFeed?: boolean;
}

function selectedQualityFor(item: MediaItem, qualityId: string | undefined): Quality | undefined {
  if (!item.qualities || item.qualities.length === 0) return undefined;
  return item.qualities.find((q) => q.id === qualityId) ?? item.qualities[0];
}

/**
 * Determine whether a detected MediaItem can be downloaded directly in the browser via the MV3
 * offscreen HLS fetcher when the native companion is unavailable.
 */
export function assessBrowserHlsEligibility(
  item: Pick<MediaItem, 'kind' | 'isLive' | 'unsupportedReason' | 'groupId' | 'hasVideo' | 'qualities' | 'audioTracks'>,
  options: BrowserHlsCheckOptions = {},
): BrowserHlsEligibility {
  if (item.kind !== 'hls') {
    return { eligible: false, reason: 'not-hls' };
  }
  if (item.unsupportedReason) {
    return { eligible: false, reason: 'unsupported' };
  }
  if (item.isLive) {
    return { eligible: false, reason: 'live' };
  }
  if (item.groupId && !options.allowSeparateFeed) {
    return { eligible: false, reason: 'mediasite-group' };
  }

  const audioOnly = options.audioOnly === true || options.qualityId === 'audio-only';
  const externalAudioTracks = (item.audioTracks ?? []).filter((track) => Boolean(track.ref));

  if (audioOnly) {
    if (externalAudioTracks.length > 0 || !item.hasVideo) {
      return { eligible: true };
    }
    return { eligible: false, reason: 'split-audio' };
  }

  // Video+audio download: any separate audio rendition requires muxing (companion-only).
  if (item.hasVideo) {
    const selectedQuality = selectedQualityFor(item as MediaItem, options.qualityId);
    if (selectedQuality?.audioGroup) {
      const hasExternalGroupAudio = externalAudioTracks.some((track) => track.groupId === selectedQuality.audioGroup);
      if (hasExternalGroupAudio) {
        return { eligible: false, reason: 'split-audio' };
      }
    }
    if (options.audioId) {
      const explicitAudio = externalAudioTracks.find((track) => track.id === options.audioId);
      if (explicitAudio) {
        return { eligible: false, reason: 'split-audio' };
      }
    }
    if (externalAudioTracks.length > 0) {
      return { eligible: false, reason: 'split-audio' };
    }
  }

  return { eligible: true };
}

/**
 * User-facing companion guidance when a media item cannot be downloaded in browser-only mode.
 */
export function companionRequirementLabel(
  item: Pick<MediaItem, 'kind' | 'isLive' | 'unsupportedReason' | 'groupId' | 'hasVideo' | 'qualities' | 'audioTracks'>,
  options: BrowserHlsCheckOptions = {},
): string {
  if (item.isLive) {
    return 'Install companion for live recording';
  }
  if (item.kind === 'hls') {
    const check = assessBrowserHlsEligibility(item, options);
    if (check.reason === 'split-audio') {
      return 'Install companion for audio-video muxing';
    }
  }
  return 'Install companion to download';
}
