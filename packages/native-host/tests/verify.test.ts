import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isRealVideoStream, type ProbeResult } from '../src/ffmpeg.ts';
import { analyzeProbe, durationTolerance, mediaDuration, verifyOutput } from '../src/verify.ts';

describe('packages/native-host: verify.ts', () => {
  const sampleProbe: ProbeResult = {
    format: { duration: '120.5', size: '10485760' },
    streams: [
      {
        index: 0,
        codec_name: 'h264',
        codec_type: 'video',
        width: 1920,
        height: 1080,
        duration: '120.4',
        start_time: '0.000',
      },
      {
        index: 1,
        codec_name: 'aac',
        codec_type: 'audio',
        duration: '120.5',
        start_time: '0.050',
      },
    ],
  };

  it('mediaDuration extracts duration from format or max stream duration', () => {
    expect(mediaDuration(sampleProbe)).toBe(120.5);

    const probeNoFormatDuration: ProbeResult = {
      format: {},
      streams: [
        { index: 0, codec_type: 'video', duration: '45.2' },
        { index: 1, codec_type: 'audio', duration: '46.0' },
      ],
    };
    expect(mediaDuration(probeNoFormatDuration)).toBe(46.0);

    const probeEmpty: ProbeResult = { format: {}, streams: [] };
    expect(mediaDuration(probeEmpty)).toBeUndefined();
  });

  it('durationTolerance calculates dynamic tolerance margin', () => {
    // Math.max(2, expected * 0.03)
    expect(durationTolerance(10)).toBe(2);
    expect(durationTolerance(100)).toBe(3);
    expect(durationTolerance(200)).toBe(6);
  });

  it('analyzeProbe detects missing video or audio streams', () => {
    const audioOnlyProbe: ProbeResult = {
      format: { duration: '10' },
      streams: [{ index: 0, codec_type: 'audio', duration: '10' }],
    };

    const resVideoExpected = analyzeProbe(audioOnlyProbe, { video: true, audio: true });
    expect(resVideoExpected.errors).toContain('Output has no video stream');

    const videoOnlyProbe: ProbeResult = {
      format: { duration: '10' },
      streams: [{ index: 0, codec_type: 'video', duration: '10' }],
    };

    const resAudioExpected = analyzeProbe(videoOnlyProbe, { video: true, audio: true });
    expect(resAudioExpected.errors).toContain('Output has no audio stream');
  });

  it('isRealVideoStream excludes attached_pic cover art streams', () => {
    expect(isRealVideoStream({ index: 0, codec_type: 'video', codec_name: 'h264' })).toBe(true);
    expect(
      isRealVideoStream({ index: 0, codec_type: 'video', codec_name: 'h264', disposition: { attached_pic: 0 } }),
    ).toBe(true);
    expect(
      isRealVideoStream({ index: 1, codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } }),
    ).toBe(false);
    expect(isRealVideoStream({ index: 0, codec_type: 'audio', codec_name: 'opus' })).toBe(false);
  });

  it('analyzeProbe ignores attached_pic streams for audio-only outputs and missing-video checks', () => {
    const audioWithCoverProbe: ProbeResult = {
      format: { duration: '180.0' },
      streams: [
        { index: 0, codec_type: 'audio', codec_name: 'aac', duration: '180.0', start_time: '0.000' },
        {
          index: 1,
          codec_type: 'video',
          codec_name: 'mjpeg',
          duration: '0.04',
          start_time: '0.000',
          disposition: { attached_pic: 1 },
        },
      ],
    };

    const audioOnlyResult = analyzeProbe(audioWithCoverProbe, { video: false, audio: true, durationSec: 180 });
    expect(audioOnlyResult.errors).toEqual([]);
    expect(audioOnlyResult.warnings).toEqual([]);

    const videoExpectedResult = analyzeProbe(audioWithCoverProbe, { video: true, audio: true, durationSec: 180 });
    expect(videoExpectedResult.errors).toContain('Output has no video stream');
  });

  it('analyzeProbe distinguishes duration mismatch errors from skipped segment warnings', () => {
    const shortProbe: ProbeResult = {
      format: { duration: '80.0' },
      streams: [
        { index: 0, codec_type: 'video', duration: '80.0' },
        { index: 1, codec_type: 'audio', duration: '80.0' },
      ],
    };

    // Expected 100s, output 80s, tolerance 3s -> error if 0 skipped segments
    const resNoSkip = analyzeProbe(shortProbe, { video: true, audio: true, durationSec: 100, skippedSegments: 0 });
    expect(resNoSkip.errors.some((e) => e.includes('Duration mismatch'))).toBe(true);
    expect(resNoSkip.warnings.length).toBe(0);

    // Expected 100s, output 80s -> warning if skippedSegments > 0
    const resWithSkip = analyzeProbe(shortProbe, { video: true, audio: true, durationSec: 100, skippedSegments: 2 });
    expect(resWithSkip.errors.length).toBe(0);
    expect(resWithSkip.warnings.some((w) => w.includes('skipped segment(s)'))).toBe(true);
  });

  it('analyzeProbe flags AV start time and length desync warnings', () => {
    const desyncProbe: ProbeResult = {
      format: { duration: '100.0' },
      streams: [
        { index: 0, codec_type: 'video', start_time: '0.000', duration: '100.0' },
        { index: 1, codec_type: 'audio', start_time: '0.800', duration: '96.0' },
      ],
    };

    const res = analyzeProbe(desyncProbe, { video: true, audio: true, durationSec: 100 });
    expect(res.warnings.some((w) => w.includes('Audio/video start offset'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('lengths differ by'))).toBe(true);
  });

  it('verifyOutput rejects missing or 0-byte output files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-verify-'));
    const dummyBins = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
    const signal = new AbortController().signal;

    try {
      // 1. Missing file
      await expect(
        verifyOutput(dummyBins, path.join(tmpDir, 'nonexistent.mp4'), { video: true, audio: true }, signal),
      ).rejects.toThrow('Output file is missing');

      // 2. Empty file
      const emptyFile = path.join(tmpDir, 'empty.mp4');
      fs.writeFileSync(emptyFile, Buffer.alloc(0));
      await expect(verifyOutput(dummyBins, emptyFile, { video: true, audio: true }, signal)).rejects.toThrow(
        'Output file is empty',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifyOutput verifies a valid media file with probe and decode tests', async () => {
    const { findBinary, runFfmpeg } = await import('../src/ffmpeg.ts');
    const ffmpeg = findBinary('ffmpeg');
    const ffprobe = findBinary('ffprobe');
    if (!ffmpeg || !ffprobe) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-verify-real-'));
    const testFile = path.join(tmpDir, 'sample.mp4');
    const signal = new AbortController().signal;

    try {
      const gen = await runFfmpeg(
        ffmpeg,
        [
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=2:size=320x240:rate=10',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=1000:duration=2',
          '-c:v',
          'libx264',
          '-c:a',
          'aac',
          '-y',
          testFile,
        ],
        signal,
      );
      if (gen.code !== 0) return;

      const res = await verifyOutput(
        { ffmpeg, ffprobe },
        testFile,
        { video: true, audio: true, durationSec: 2 },
        signal,
      );
      expect(res.probe).toBeDefined();
      expect(Array.isArray(res.warnings)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
