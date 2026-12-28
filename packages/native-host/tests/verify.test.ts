import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProbeResult } from '../src/ffmpeg.ts';
import { analyzeProbe, computeVerifySeeks, durationTolerance, mediaDuration, verifyOutput } from '../src/verify.ts';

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

  it('analyzeProbe flags start-time and duration desync across secondary video and audio tracks', () => {
    // Primary video and primary audio are synced, but secondary video track is delayed & truncated
    const secondaryVideoDesync: ProbeResult = {
      format: { duration: '120.0' },
      streams: [
        { index: 0, codec_type: 'video', start_time: '0.000', duration: '120.0' },
        { index: 1, codec_type: 'video', start_time: '30.000', duration: '90.0' },
        { index: 2, codec_type: 'audio', start_time: '0.000', duration: '120.0' },
      ],
    };
    const resVideo = analyzeProbe(secondaryVideoDesync, { video: true, audio: true, durationSec: 120 });
    expect(resVideo.errors).toEqual([]);
    expect(resVideo.warnings.some((w) => w.includes('Stream start times differ by 30.00s'))).toBe(true);
    expect(resVideo.warnings.some((w) => w.includes('Stream durations differ by 30.0s'))).toBe(true);

    // Primary video and primary audio are synced, but secondary audio track drifts
    const secondaryAudioDesync: ProbeResult = {
      format: { duration: '60.0' },
      streams: [
        { index: 0, codec_type: 'video', start_time: '0.000', duration: '60.0' },
        { index: 1, codec_type: 'audio', start_time: '0.000', duration: '60.0' },
        { index: 2, codec_type: 'audio', start_time: '1.250', duration: '55.0' },
      ],
    };
    const resAudio = analyzeProbe(secondaryAudioDesync, { video: true, audio: true, durationSec: 60 });
    expect(resAudio.errors).toEqual([]);
    expect(resAudio.warnings.some((w) => w.includes('Stream start times differ by 1.25s'))).toBe(true);
    expect(resAudio.warnings.some((w) => w.includes('Stream durations differ by 5.0s'))).toBe(true);
  });

  it('computeVerifySeeks covers start, midpoint, and near-end 3-second windows', () => {
    expect(computeVerifySeeks(2)).toEqual([0]);
    expect(computeVerifySeeks(6)).toEqual([0, 3]);
    expect(computeVerifySeeks(20)).toEqual([0, 9, 17]);
  });

  it('verifyOutput runs a near-end decode check and surfaces near-end decode errors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-verify-end-'));
    const fakeFile = path.join(tmpDir, 'lecture.mp4');
    fs.writeFileSync(fakeFile, Buffer.from('fake-media-bytes'));
    const signal = new AbortController().signal;

    const fakeProbe = async (): Promise<ProbeResult> => ({
      format: { duration: '30.0' },
      streams: [
        { index: 0, codec_type: 'video', start_time: '0.0', duration: '30.0' },
        { index: 1, codec_type: 'audio', start_time: '0.0', duration: '30.0' },
      ],
    });

    try {
      const seenSeeks: string[] = [];
      await verifyOutput(
        { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        fakeFile,
        { video: true, audio: true, durationSec: 30 },
        signal,
        {
          probe: fakeProbe,
          runFfmpeg: async (_bin, args) => {
            const ssIdx = args.indexOf('-ss');
            seenSeeks.push(args[ssIdx + 1] ?? '');
            expect(args[args.indexOf('-t') + 1]).toBe('3');
            return { code: 0, stderr: '' };
          },
        },
      );
      expect(seenSeeks).toEqual(['0', '14', '27']);

      // Simulate a decode failure occurring only in the near-end window (27s)
      await expect(
        verifyOutput(
          { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
          fakeFile,
          { video: true, audio: true, durationSec: 30 },
          signal,
          {
            probe: fakeProbe,
            runFfmpeg: async (_bin, args) => {
              const ss = Number(args[args.indexOf('-ss') + 1]);
              if (ss >= 25) return { code: 1, stderr: 'Invalid NAL unit near EOF' };
              return { code: 0, stderr: '' };
            },
          },
        ),
      ).rejects.toThrow('Decode test failed at 27s');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
