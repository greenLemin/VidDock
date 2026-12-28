import { describe, expect, it } from 'vitest';
import type { MediaItem } from '../src/types.ts';
import { assessBrowserHlsEligibility, companionRequirementLabel } from '../src/hls_browser.ts';

function makeItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'hls-1',
    tabId: 1,
    kind: 'hls',
    url: 'https://cdn.example.com/vod/master.m3u8',
    title: 'Sample VOD',
    pageUrl: 'https://example.com/watch',
    qualities: [
      { id: 'q0', label: '1080p', height: 1080, ref: 'https://cdn.example.com/vod/1080.m3u8' },
      { id: 'q1', label: '720p', height: 720, ref: 'https://cdn.example.com/vod/720.m3u8' },
    ],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now(),
    ...overrides,
  };
}

describe('packages/shared: hls_browser.ts', () => {
  it('allows standard single-track VOD HLS streams', () => {
    const item = makeItem();
    expect(assessBrowserHlsEligibility(item)).toEqual({ eligible: true });
    expect(assessBrowserHlsEligibility(item, { qualityId: 'q1' })).toEqual({ eligible: true });
  });

  it('allows audio-only HLS streams', () => {
    const item = makeItem({
      hasVideo: false,
      qualities: [{ id: 'q0', label: 'Original', ref: 'https://cdn.example.com/audio.m3u8' }],
    });
    expect(assessBrowserHlsEligibility(item)).toEqual({ eligible: true });
    expect(assessBrowserHlsEligibility(item, { qualityId: 'audio-only' })).toEqual({ eligible: true });
  });

  it('rejects split-audio HLS streams for video download, but allows audio-only selection', () => {
    const item = makeItem({
      qualities: [
        { id: 'q0', label: '1080p', height: 1080, ref: 'https://cdn.example.com/v1080.m3u8', audioGroup: 'aud' },
      ],
      audioTracks: [
        { id: 'a0', label: 'English', language: 'en', ref: 'https://cdn.example.com/a-en.m3u8', groupId: 'aud' },
      ],
    });

    expect(assessBrowserHlsEligibility(item, { qualityId: 'q0' })).toEqual({
      eligible: false,
      reason: 'split-audio',
    });
    expect(companionRequirementLabel(item, { qualityId: 'q0' })).toBe('Install companion for audio-video muxing');

    // Selecting audio-only needs no muxing -> eligible!
    expect(assessBrowserHlsEligibility(item, { qualityId: 'audio-only' })).toEqual({ eligible: true });
  });

  it('rejects split-audio HLS even when variant omits audioGroup or explicit audioId is passed', () => {
    const item = makeItem({
      audioTracks: [{ id: 'a0', label: 'English', ref: 'https://cdn.example.com/audio.m3u8' }],
    });
    expect(assessBrowserHlsEligibility(item, { qualityId: 'q0' })).toEqual({
      eligible: false,
      reason: 'split-audio',
    });
    expect(assessBrowserHlsEligibility(item, { qualityId: 'q0', audioId: 'a0' })).toEqual({
      eligible: false,
      reason: 'split-audio',
    });
  });

  it('rejects audio-only request when muxed video has no separate audio track', () => {
    const item = makeItem();
    expect(assessBrowserHlsEligibility(item, { qualityId: 'audio-only' })).toEqual({
      eligible: false,
      reason: 'split-audio',
    });
  });

  it('rejects live HLS streams with live companion guidance', () => {
    const item = makeItem({ isLive: true });
    expect(assessBrowserHlsEligibility(item)).toEqual({ eligible: false, reason: 'live' });
    expect(companionRequirementLabel(item)).toBe('Install companion for live recording');
  });

  it('rejects DRM / unsupported HLS streams', () => {
    const item = makeItem({ unsupportedReason: 'Encrypted with SAMPLE-AES (DRM-style protection)' });
    expect(assessBrowserHlsEligibility(item)).toEqual({ eligible: false, reason: 'unsupported' });
  });

  it('rejects Mediasite multi-feed groups unless separate feed mode is enabled', () => {
    const item = makeItem({ groupId: 'mediasite-pres-1', source: 'mediasite' });
    expect(assessBrowserHlsEligibility(item)).toEqual({ eligible: false, reason: 'mediasite-group' });
    expect(assessBrowserHlsEligibility(item, { allowSeparateFeed: true })).toEqual({ eligible: true });
  });

  it('rejects non-HLS kinds with default companion guidance', () => {
    const dash = makeItem({ kind: 'dash', url: 'https://cdn.example.com/manifest.mpd' });
    expect(assessBrowserHlsEligibility(dash)).toEqual({ eligible: false, reason: 'not-hls' });
    expect(companionRequirementLabel(dash)).toBe('Install companion to download');
  });
});
