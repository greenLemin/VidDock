import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NativeDownloadRequest, TaskInfo } from '@viddock/shared';
import { findBinary, probe } from '../src/ffmpeg.ts';
import { DownloadJob } from '../src/job.ts';
import { computeSlideDurations, generateConcatManifest } from '../src/slides.ts';

const ffmpegBin = findBinary('ffmpeg');
const ffprobeBin = findBinary('ffprobe');

function generateColorImage(ffmpeg: string, outFile: string, color: string, size: string): void {
  execFileSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=${size}:d=0.1`,
    '-frames:v',
    '1',
    outFile,
  ]);
}

function generateCameraVideo(ffmpeg: string, outFile: string, durationSec: number): void {
  execFileSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=0x202020:s=320x240:r=15:d=${durationSec}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=44100:duration=${durationSec}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-shortest',
    outFile,
  ]);
}

function generateAudioOnly(ffmpeg: string, outFile: string, durationSec: number): void {
  execFileSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=523:sample_rate=44100:duration=${durationSec}`,
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    outFile,
  ]);
}

/** Sample the RGB color at a given (x, y) pixel and timestamp from a video file. */
function samplePixelRgb(
  ffmpeg: string,
  videoFile: string,
  timestampSec: number,
  x: number,
  y: number,
): [number, number, number] {
  const buf = execFileSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-ss',
    timestampSec.toFixed(2),
    '-i',
    videoFile,
    '-frames:v',
    '1',
    '-vf',
    `format=rgb24,crop=1:1:${x}:${y}`,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1',
  ]);
  expect(buf.length).toBeGreaterThanOrEqual(3);
  return [buf[0]!, buf[1]!, buf[2]!];
}

describe('packages/native-host: slides.ts unit tests', () => {
  it('aligns start timestamp to zero, computes consecutive deltas, and clamps final slide to companion duration', () => {
    const entries = computeSlideDurations(
      [
        { file: '/tmp/s1.jpg', timeSec: 2 },
        { file: '/tmp/s2.jpg', timeSec: 10 },
        { file: '/tmp/s3.jpg', timeSec: 25 },
      ],
      40,
    );

    expect(entries).toEqual([
      { file: '/tmp/s1.jpg', timeSec: 0, durationSec: 10 },
      { file: '/tmp/s2.jpg', timeSec: 10, durationSec: 15 },
      { file: '/tmp/s3.jpg', timeSec: 25, durationSec: 15 },
    ]);
    const total = entries.reduce((sum, e) => sum + e.durationSec, 0);
    expect(total).toBe(40);
  });

  it('sorts unsorted slides, deduplicates identical timestamps, and drops slides beyond companion duration', () => {
    const entries = computeSlideDurations(
      [
        { file: '/tmp/s3.jpg', timeSec: 12 },
        { file: '/tmp/s1_old.jpg', timeSec: 0 },
        { file: '/tmp/s1_new.jpg', timeSec: 0 },
        { file: '/tmp/s2.jpg', timeSec: 4 },
      ],
      10,
    );

    expect(entries).toEqual([
      { file: '/tmp/s1_new.jpg', timeSec: 0, durationSec: 4 },
      { file: '/tmp/s2.jpg', timeSec: 4, durationSec: 6 },
    ]);
  });

  it('generates FFmpeg concat demuxer manifest with escaped paths and repeated final entry', () => {
    const manifest = generateConcatManifest([
      { file: "/tmp/it's/slide_0.jpg", timeSec: 0, durationSec: 2.5 },
      { file: '/tmp/slides/slide_1.jpg', timeSec: 2.5, durationSec: 3.5 },
    ]);

    expect(manifest).toBe(
      [
        'ffconcat version 1.0',
        "file '/tmp/it'\\''s/slide_0.jpg'",
        'duration 2.500',
        "file '/tmp/slides/slide_1.jpg'",
        'duration 3.500',
        "file '/tmp/slides/slide_1.jpg'",
        '',
      ].join('\n'),
    );
  });
});

describe.skipIf(!ffmpegBin || !ffprobeBin)('packages/native-host: timed slide synthesis & muxing E2E', () => {
  let tmpRoot: string;
  let server: http.Server;
  let serverUrl: string;
  const receivedCookies = new Map<string, string | undefined>();

  let redSlide: Buffer;
  let greenSlide: Buffer;
  let blueSlide: Buffer;
  let cameraMp4: Buffer;
  let audioM4a: Buffer;

  beforeAll(async () => {
    tmpRoot = await fs.promises.mkdtemp(path.join(os.homedir(), '.viddock-slides-test-'));
    const assetsDir = path.join(tmpRoot, 'assets');
    await fs.promises.mkdir(assetsDir, { recursive: true });

    // Use odd dimensions (321x241) on red slide to prove even-dimension normalization for yuv420p.
    const redPath = path.join(assetsDir, 'red.jpg');
    const greenPath = path.join(assetsDir, 'green.png');
    const bluePath = path.join(assetsDir, 'blue.jpg');
    const camPath = path.join(assetsDir, 'camera.mp4');
    const audPath = path.join(assetsDir, 'narration.m4a');

    generateColorImage(ffmpegBin!, redPath, '0xff0000', '321x241');
    generateColorImage(ffmpegBin!, greenPath, '0x00ff00', '320x240');
    generateColorImage(ffmpegBin!, bluePath, '0x0000ff', '320x240');
    generateCameraVideo(ffmpegBin!, camPath, 6);
    generateAudioOnly(ffmpegBin!, audPath, 6);

    redSlide = await fs.promises.readFile(redPath);
    greenSlide = await fs.promises.readFile(greenPath);
    blueSlide = await fs.promises.readFile(bluePath);
    cameraMp4 = await fs.promises.readFile(camPath);
    audioM4a = await fs.promises.readFile(audPath);

    server = http.createServer((req, res) => {
      const p = new URL(req.url || '/', `http://${req.headers.host}`).pathname;
      receivedCookies.set(p, req.headers.cookie);

      if (p === '/slides/red.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(redSlide.length) });
        res.end(redSlide);
      } else if (p === '/slides/green.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(greenSlide.length) });
        res.end(greenSlide);
      } else if (p === '/slides/blue.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(blueSlide.length) });
        res.end(blueSlide);
      } else if (p === '/slides/missing.jpg') {
        res.writeHead(404).end('Not found');
      } else if (p === '/camera.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(cameraMp4.length) });
        res.end(cameraMp4);
      } else if (p === '/narration.m4a') {
        res.writeHead(200, { 'content-type': 'audio/mp4', 'content-length': String(audioM4a.length) });
        res.end(audioM4a);
      } else {
        res.writeHead(404).end('Not found');
      }
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    serverUrl = `http://127.0.0.1:${port}`;
  }, 30_000);

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  });

  async function runJob(req: NativeDownloadRequest): Promise<TaskInfo> {
    const workRoot = path.join(tmpRoot, 'work');
    const outDir = path.join(tmpRoot, 'out');
    await fs.promises.mkdir(outDir, { recursive: true });
    let lastInfo: TaskInfo | undefined;
    const job = new DownloadJob(
      { ...req, outputDir: outDir },
      {
        workRoot,
        ffmpeg: ffmpegBin,
        ffprobe: ffprobeBin,
        onUpdate: (info) => {
          lastInfo = info;
        },
      },
    );
    await job.run();
    if (lastInfo?.error) {
      throw new Error(`Job failed (${lastInfo.errorCode ?? 'UNKNOWN'}): ${lastInfo.error}`);
    }
    return lastInfo!;
  }

  it('muxes camera video + timed image slides (including odd dimensions) in side-by-side layout with accurate transitions', async () => {
    const info = await runJob({
      taskId: 'slides_cam_sbs',
      title: 'Camera Plus Slides SbS',
      fileName: 'cam_sbs',
      container: 'mp4',
      layout: 'side-by-side',
      tracks: [
        { type: 'direct', url: `${serverUrl}/camera.mp4`, label: 'Primary video' },
        {
          type: 'slides',
          label: 'Slides',
          slides: [
            { url: `${serverUrl}/slides/red.jpg`, timeSec: 0, title: 'Slide 1' },
            { url: `${serverUrl}/slides/green.png`, timeSec: 2, title: 'Slide 2' },
            { url: `${serverUrl}/slides/blue.jpg`, timeSec: 4, title: 'Slide 3' },
          ],
        },
      ],
      subtitles: [],
      subtitleMode: 'none',
      headers: {
        cookies: { [serverUrl]: 'mediasite_session=ok123' },
      },
      options: { segmentConcurrency: 3, maxRetries: 1, retryBaseMs: 50 },
    });

    expect(info.state).toBe('completed');
    expect(info.outputPath).toBeDefined();
    expect(receivedCookies.get('/slides/red.jpg')).toBe('mediasite_session=ok123');

    const pr = await probe(ffprobeBin!, info.outputPath!, new AbortController().signal);
    const videos = pr.streams.filter((s) => s.codec_type === 'video');
    const audios = pr.streams.filter((s) => s.codec_type === 'audio');
    expect(videos).toHaveLength(1);
    expect(audios).toHaveLength(1);
    expect(videos[0]?.width).toBe(1920);
    expect(videos[0]?.height).toBe(540);
    expect(Number(pr.format.duration)).toBeCloseTo(6, 0);

    // Side-by-side places slides on the right half (x = 1440, y = 270).
    const [r0, g0, b0] = samplePixelRgb(ffmpegBin!, info.outputPath!, 0.5, 1440, 270);
    expect(r0).toBeGreaterThan(200);
    expect(g0).toBeLessThan(60);
    expect(b0).toBeLessThan(60);

    const [r1, g1, b1] = samplePixelRgb(ffmpegBin!, info.outputPath!, 2.8, 1440, 270);
    expect(g1).toBeGreaterThan(200);
    expect(r1).toBeLessThan(60);
    expect(b1).toBeLessThan(60);

    const [r2, g2, b2] = samplePixelRgb(ffmpegBin!, info.outputPath!, 5.0, 1440, 270);
    expect(b2).toBeGreaterThan(200);
    expect(r2).toBeLessThan(60);
    expect(g2).toBeLessThan(60);
  }, 30_000);

  it('muxes audio-only narration + timed image slides into a single playable MP4 with accurate transitions', async () => {
    const info = await runJob({
      taskId: 'slides_audio_mp4',
      title: 'Audio Plus Slides',
      fileName: 'audio_slides',
      container: 'mp4',
      layout: 'side-by-side',
      tracks: [
        { type: 'direct', url: `${serverUrl}/narration.m4a`, label: 'Audio', audioOnly: true },
        {
          type: 'slides',
          label: 'Slides',
          slides: [
            { url: `${serverUrl}/slides/red.jpg`, timeSec: 0 },
            { url: `${serverUrl}/slides/green.png`, timeSec: 2 },
            { url: `${serverUrl}/slides/blue.jpg`, timeSec: 4 },
          ],
        },
      ],
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      options: { segmentConcurrency: 3, maxRetries: 1, retryBaseMs: 50 },
    });

    expect(info.state).toBe('completed');
    expect(info.outputPath?.endsWith('.mp4')).toBe(true);

    const pr = await probe(ffprobeBin!, info.outputPath!, new AbortController().signal);
    const videos = pr.streams.filter((s) => s.codec_type === 'video');
    const audios = pr.streams.filter((s) => s.codec_type === 'audio');
    expect(videos).toHaveLength(1);
    expect(audios).toHaveLength(1);
    expect(videos[0]?.codec_name).toBe('h264');
    // Odd 321x241 normalized to even 320x240
    expect((videos[0]?.width ?? 1) % 2).toBe(0);
    expect((videos[0]?.height ?? 1) % 2).toBe(0);
    expect(Number(pr.format.duration)).toBeCloseTo(6, 0);

    // Center of frame (160, 120) should transition Red -> Green -> Blue
    const [r0, g0, b0] = samplePixelRgb(ffmpegBin!, info.outputPath!, 0.5, 160, 120);
    expect(r0).toBeGreaterThan(200);
    expect(g0).toBeLessThan(60);
    expect(b0).toBeLessThan(60);

    const [r1, g1, b1] = samplePixelRgb(ffmpegBin!, info.outputPath!, 2.8, 160, 120);
    expect(g1).toBeGreaterThan(200);
    expect(r1).toBeLessThan(60);
    expect(b1).toBeLessThan(60);

    const [r2, g2, b2] = samplePixelRgb(ffmpegBin!, info.outputPath!, 5.0, 160, 120);
    expect(b2).toBeGreaterThan(200);
    expect(r2).toBeLessThan(60);
    expect(g2).toBeLessThan(60);
  }, 30_000);

  it('gracefully falls back when an individual slide image fails with 404', async () => {
    const info = await runJob({
      taskId: 'slides_partial_404',
      title: 'Audio Plus Partial Slides',
      fileName: 'audio_slides_partial',
      container: 'mkv',
      tracks: [{ type: 'direct', url: `${serverUrl}/narration.m4a`, label: 'Audio', audioOnly: true }],
      slides: [
        { url: `${serverUrl}/slides/red.jpg`, timeSec: 0 },
        { url: `${serverUrl}/slides/missing.jpg`, timeSec: 2 },
        { url: `${serverUrl}/slides/blue.jpg`, timeSec: 4 },
      ],
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      options: { segmentConcurrency: 2, maxRetries: 0, retryBaseMs: 10 },
    });

    expect(info.state).toBe('completed');
    expect(info.outputPath?.endsWith('.mkv')).toBe(true);
    expect(info.warnings?.some((w) => /Skipped 1 of 3 slide image/i.test(w))).toBe(true);

    const pr = await probe(ffprobeBin!, info.outputPath!, new AbortController().signal);
    expect(pr.streams.filter((s) => s.codec_type === 'video')).toHaveLength(1);
    expect(pr.streams.filter((s) => s.codec_type === 'audio')).toHaveLength(1);
    expect(Number(pr.format.duration)).toBeCloseTo(6, 0);
  }, 30_000);

  it('muxes camera video + timed slides in pip and multi-track layouts', async () => {
    const pipInfo = await runJob({
      taskId: 'slides_cam_pip',
      title: 'Camera Plus Slides PiP',
      fileName: 'cam_pip',
      container: 'mp4',
      layout: 'pip',
      tracks: [
        { type: 'direct', url: `${serverUrl}/camera.mp4`, label: 'Primary video' },
        {
          type: 'slides',
          label: 'Slides',
          slides: [
            { url: `${serverUrl}/slides/red.jpg`, timeSec: 0 },
            { url: `${serverUrl}/slides/green.png`, timeSec: 3 },
          ],
        },
      ],
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      options: { segmentConcurrency: 2, maxRetries: 1, retryBaseMs: 50 },
    });

    expect(pipInfo.state).toBe('completed');
    const pipProbe = await probe(ffprobeBin!, pipInfo.outputPath!, new AbortController().signal);
    expect(pipProbe.streams.filter((s) => s.codec_type === 'video')).toHaveLength(1);
    expect(pipProbe.streams.filter((s) => s.codec_type === 'audio')).toHaveLength(1);
    expect(Number(pipProbe.format.duration)).toBeCloseTo(6, 0);
    // In PiP, slides are the full background; top-left pixel (10, 10) transitions Red -> Green.
    const [pr0, pg0] = samplePixelRgb(ffmpegBin!, pipInfo.outputPath!, 0.5, 10, 10);
    expect(pr0).toBeGreaterThan(200);
    expect(pg0).toBeLessThan(60);
    const [pr1, pg1] = samplePixelRgb(ffmpegBin!, pipInfo.outputPath!, 4.0, 10, 10);
    expect(pg1).toBeGreaterThan(200);
    expect(pr1).toBeLessThan(60);

    const mtInfo = await runJob({
      taskId: 'slides_cam_multitrack',
      title: 'Camera Plus Slides MultiTrack',
      fileName: 'cam_mt',
      container: 'auto',
      layout: 'multi-track',
      tracks: [
        { type: 'direct', url: `${serverUrl}/camera.mp4`, label: 'Primary video' },
        {
          type: 'slides',
          label: 'Slides',
          slides: [
            { url: `${serverUrl}/slides/red.jpg`, timeSec: 0 },
            { url: `${serverUrl}/slides/blue.jpg`, timeSec: 3 },
          ],
        },
      ],
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      options: { segmentConcurrency: 2, maxRetries: 1, retryBaseMs: 50 },
    });

    expect(mtInfo.state).toBe('completed');
    expect(mtInfo.outputPath?.endsWith('.mkv')).toBe(true);
    const mtProbe = await probe(ffprobeBin!, mtInfo.outputPath!, new AbortController().signal);
    expect(mtProbe.streams.filter((s) => s.codec_type === 'video')).toHaveLength(2);
    expect(mtProbe.streams.filter((s) => s.codec_type === 'audio')).toHaveLength(1);
    expect(Number(mtProbe.format.duration)).toBeCloseTo(6, 0);
  }, 30_000);
});
