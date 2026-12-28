import { describe, expect, it } from 'vitest';
import {
  ERROR_CATALOG,
  SETTINGS_RECOVERY_ANCHORS,
  getErrorCatalogEntry,
  getSettingsRecoveryPath,
  inferErrorCodeFromText,
  isStructuredErrorCode,
  isTechnicalErrorText,
  resolveErrorPresentation,
  type StructuredErrorCode,
} from '../src/errors.ts';

describe('packages/shared: centralized error catalog', () => {
  const requiredCodes: StructuredErrorCode[] = [
    'NO_FFMPEG',
    'FFMPEG_FAILED',
    'BAD_MEDIA',
    'HTTP_401',
    'HTTP_403',
    'SEGMENT_MISSING',
    'DISK_FULL',
    'PATH_ERROR',
    'ERROR',
  ];

  it('defines plain-language copy, action label, and valid settings anchor for every structured error code', () => {
    for (const code of requiredCodes) {
      expect(isStructuredErrorCode(code)).toBe(true);
      const entry = getErrorCatalogEntry(code);
      expect(entry).toBeDefined();
      expect(entry?.code).toBe(code);
      expect(entry?.message.length).toBeGreaterThan(10);
      expect(entry?.actionLabel.length).toBeGreaterThan(3);
      expect(Object.values(SETTINGS_RECOVERY_ANCHORS)).toContain(entry?.settingsAnchor);
      expect(isTechnicalErrorText(entry?.message)).toBe(false);
    }
  });

  it('keeps raw FFmpeg, ffprobe, and Node text out of primary messages and inside technicalDetails', () => {
    const ffmpeg = resolveErrorPresentation(
      'FFMPEG_FAILED',
      'FFmpeg failed (exit 1): Invalid data found when processing input',
    );
    expect(ffmpeg.message).toBe(ERROR_CATALOG.FFMPEG_FAILED.message);
    expect(ffmpeg.message).not.toContain('exit 1');
    expect(ffmpeg.technicalDetails).toBe('FFmpeg failed (exit 1): Invalid data found when processing input');

    const ffprobe = resolveErrorPresentation(
      'BAD_MEDIA',
      'Downloaded video stream is not valid media (ffprobe failed)',
    );
    expect(ffprobe.message).toBe(ERROR_CATALOG.BAD_MEDIA.message);
    expect(ffprobe.message).not.toContain('ffprobe failed');
    expect(ffprobe.technicalDetails).toBe('Downloaded video stream is not valid media (ffprobe failed)');

    const generic = resolveErrorPresentation(
      'ERROR',
      'Error: ECONNRESET\n    at TCP.onStreamRead (node:internal:12:3)',
    );
    expect(generic.message).toBe(ERROR_CATALOG.ERROR.message);
    expect(generic.message).not.toContain('ECONNRESET');
    expect(generic.technicalDetails).toContain('ECONNRESET');
  });

  it('maps unstructured technical strings to plain-language catalog copy', () => {
    expect(inferErrorCodeFromText('FFmpeg failed (exit 137): Killed')).toBe('FFMPEG_FAILED');
    expect(inferErrorCodeFromText('ffprobe failed on input')).toBe('BAD_MEDIA');
    expect(inferErrorCodeFromText('ENOSPC: no space left on device')).toBe('DISK_FULL');
    expect(inferErrorCodeFromText('EACCES: permission denied')).toBe('PATH_ERROR');

    const resolved = resolveErrorPresentation(undefined, 'FFmpeg failed (exit 1): broken pipe');
    expect(resolved.code).toBe('FFMPEG_FAILED');
    expect(resolved.message).toBe(ERROR_CATALOG.FFMPEG_FAILED.message);
    expect(resolved.technicalDetails).toBe('FFmpeg failed (exit 1): broken pipe');
  });

  it('builds valid settings recovery URLs with anchors', () => {
    expect(getSettingsRecoveryPath(SETTINGS_RECOVERY_ANCHORS.companion)).toBe('settings/index.html#companion');
    expect(getSettingsRecoveryPath(SETTINGS_RECOVERY_ANCHORS.ffmpegSetup)).toBe(
      'settings/index.html#companion-ffmpeg-setup',
    );
    expect(getSettingsRecoveryPath(SETTINGS_RECOVERY_ANCHORS.cache)).toBe('settings/index.html#companion-cache');
    expect(getSettingsRecoveryPath(SETTINGS_RECOVERY_ANCHORS.outputDir)).toBe('settings/index.html#pref-output-dir');
  });
});
