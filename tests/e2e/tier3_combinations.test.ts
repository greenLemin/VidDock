import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findBinary, probe } from '../../packages/native-host/src/ffmpeg.ts';
import { DownloadJob } from '../../packages/native-host/src/job.ts';
import { ensureFixtures } from '../helpers/fixtures.ts';
import { E2EMediaServer } from '../helpers/e2e_media_server.ts';

describe('Tier 3: Cross-Feature Combinations', () => {
  let fixtureDir: string;
  let server: E2EMediaServer;
  let tmpRoot: string;
  const ffprobe = findBinary('ffprobe');

  const defaultOpts = {
    segmentConcurrency: 3,
    maxRetries: 3,
    retryBaseMs: 15,
    segmentToleranceRate: 0.05,
  };

  beforeAll(async () => {
    process.env.VIDDOCK_ALLOWED_ROOT = os.tmpdir();
    fixtureDir = await ensureFixtures();
    server = new E2EMediaServer(fixtureDir);
    await server.start();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-tier3-e2e-'));
  });

  afterAll(async () => {
    await server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    server.reset();
  });

  it('3.1 authenticated stream + download pause and resume recovery', async () => {
    const outDir = path.join(tmpRoot, 'comb_3_1');
    fs.mkdirSync(outDir, { recursive: true });

    // Step 1: Start authenticated direct media job, throttle heavily so we can pause mid-stream
    server.rules.push({
      match: /errors\/401-cookie\.mp4/,
      requireCookie: 'auth_session=allowed_user_123',
      bytesPerSec: 20 * 1024, // 20KB/s
    });

    const job1 = new DownloadJob(
      {
        taskId: 'task-auth-pause',
        title: 'Auth Pause Resume Part 1',
        fileName: 'auth_resumed_media',
        outputDir: outDir,
        container: 'auto',
        tracks: [{ type: 'direct', url: `${server.url}/errors/401-cookie.mp4` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {
          cookie: 'auth_session=allowed_user_123',
        },
        options: defaultOpts,
      },
      { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
    );

    const run1 = job1.run();
    // Pause after 100ms
    await new Promise((r) => setTimeout(r, 100));
    job1.abort('pause');
    await run1;
    expect(job1.state).toBe('paused');

    // Step 2: Remove throttle, resume job with another DownloadJob instance targeting same workRoot
    server.reset();
    const job2 = new DownloadJob(
      {
        taskId: 'task-auth-pause', // Same taskId to use existing partial download file
        title: 'Auth Pause Resume Part 2',
        fileName: 'auth_resumed_media',
        outputDir: outDir,
        container: 'auto',
        tracks: [{ type: 'direct', url: `${server.url}/errors/401-cookie.mp4` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {
          cookie: 'auth_session=allowed_user_123',
        },
        options: defaultOpts,
      },
      { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
    );

    await job2.run();
    expect(job2.state).toBe('completed');
    expect(fs.existsSync(job2.info.outputPath!)).toBe(true);

    const expectedSize = fs.statSync(path.join(fixtureDir, 'sample.mp4')).size;
    expect(fs.statSync(job2.info.outputPath!).size).toBe(expectedSize);
  });

  it('3.2 multi-period DASH + explicit quality representation selection', async () => {
    if (!ffprobe) return;
    const outDir = path.join(tmpRoot, 'comb_3_2');
    fs.mkdirSync(outDir, { recursive: true });

    const job = new DownloadJob(
      {
        taskId: 'task-dash-multi-quality',
        title: 'Multi-Period DASH Quality',
        fileName: 'dash_multi_q1',
        outputDir: outDir,
        container: 'mp4',
        tracks: [
          {
            type: 'dash',
            url: `${server.url}/dash/manifest-multi.mpd`,
            videoRepId: '1', // Select 160x120 across all periods
          },
        ],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      },
      { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
    );

    await job.run();
    expect(job.state).toBe('completed');

    const info = await probe(ffprobe, job.info.outputPath!);
    const v = info.streams.find((s) => s.codec_type === 'video');
    expect(v?.width).toBe(160);
    expect(v?.height).toBe(120);
    expect(parseFloat(info.format.duration ?? '0')).toBeGreaterThan(5);
  });

  it('3.3 simultaneous concurrent downloads without socket or file collisions', async () => {
    const outDirA = path.join(tmpRoot, 'comb_3_3_A');
    const outDirB = path.join(tmpRoot, 'comb_3_3_B');
    const outDirC = path.join(tmpRoot, 'comb_3_3_C');
    fs.mkdirSync(outDirA, { recursive: true });
    fs.mkdirSync(outDirB, { recursive: true });
    fs.mkdirSync(outDirC, { recursive: true });

    const jobA = new DownloadJob(
      {
        taskId: 'task-concurrent-direct',
        title: 'Concurrent Direct',
        fileName: 'concurrent_a',
        outputDir: outDirA,
        container: 'auto',
        tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      },
      { workRoot: path.join(outDirA, 'work'), onUpdate: () => {} },
    );

    const jobB = new DownloadJob(
      {
        taskId: 'task-concurrent-hls',
        title: 'Concurrent HLS',
        fileName: 'concurrent_b',
        outputDir: outDirB,
        container: 'mp4',
        tracks: [{ type: 'hls', url: `${server.url}/hls-aes/index.m3u8` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      },
      { workRoot: path.join(outDirB, 'work'), onUpdate: () => {} },
    );

    const jobC = new DownloadJob(
      {
        taskId: 'task-concurrent-dash',
        title: 'Concurrent DASH',
        fileName: 'concurrent_c',
        outputDir: outDirC,
        container: 'mp4',
        tracks: [{ type: 'dash', url: `${server.url}/dash/manifest.mpd` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      },
      { workRoot: path.join(outDirC, 'work'), onUpdate: () => {} },
    );

    // Run all 3 concurrently
    await Promise.all([jobA.run(), jobB.run(), jobC.run()]);
    expect(jobA.state).toBe('completed');
    expect(jobB.state).toBe('completed');
    expect(jobC.state).toBe('completed');

    expect(fs.existsSync(jobA.info.outputPath!)).toBe(true);
    expect(fs.existsSync(jobB.info.outputPath!)).toBe(true);
    expect(fs.existsSync(jobC.info.outputPath!)).toBe(true);
  });

  it('3.4 concurrent downloads with selective cancellation isolation', async () => {
    const outDir1 = path.join(tmpRoot, 'comb_3_4_1');
    const outDir2 = path.join(tmpRoot, 'comb_3_4_2');
    fs.mkdirSync(outDir1, { recursive: true });
    fs.mkdirSync(outDir2, { recursive: true });

    // Throttle seg000 so job 1 is in-flight when cancelled
    server.rules.push({
      match: /hls\/v120\/seg000\.ts/,
      bytesPerSec: 512,
    });

    const job1 = new DownloadJob(
      {
        taskId: 'task-cancel-target',
        title: 'Target for Cancel',
        fileName: 'to_be_cancelled',
        outputDir: outDir1,
        container: 'mp4',
        tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      },
      { workRoot: path.join(outDir1, 'work'), onUpdate: () => {} },
    );

    const job2 = new DownloadJob(
      {
        taskId: 'task-keep-running',
        title: 'Keeps Running',
        fileName: 'keep_running',
        outputDir: outDir2,
        container: 'auto',
        tracks: [{ type: 'direct', url: `${server.url}/sample-small.mp4` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      },
      { workRoot: path.join(outDir2, 'work'), onUpdate: () => {} },
    );

    const run1 = job1.run();
    const run2 = job2.run();

    // Cancel job 1 after 30ms
    setTimeout(() => {
      job1.abort('cancel');
    }, 30);

    await Promise.all([run1, run2]);

    expect(job1.state).toBe('cancelled');
    expect(job2.state).toBe('completed');
    expect(fs.existsSync(job2.info.outputPath!)).toBe(true);
  });

  it('3.5 Mediasite dual-stream + external subtitles + MKV container', async () => {
    if (!ffprobe) return;
    const outDir = path.join(tmpRoot, 'comb_3_5');
    fs.mkdirSync(outDir, { recursive: true });

    const job = new DownloadJob(
      {
        taskId: 'task-ms-subs-mkv',
        title: 'Mediasite Subs MKV',
        fileName: 'mediasite_subtitled',
        outputDir: outDir,
        container: 'mkv',
        layout: 'side-by-side',
        tracks: [
          { type: 'direct', url: `${server.url}/mediasite/camera.mp4`, label: 'Camera' },
          { type: 'direct', url: `${server.url}/mediasite/screen.mp4`, label: 'Screen' },
        ],
        subtitles: [
          {
            url: `${server.url}/subtitles.srt`,
            language: 'eng',
            label: 'English',
          },
        ],
        subtitleMode: 'embed',
        headers: {},
        options: defaultOpts,
      },
      { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
    );

    await job.run();
    expect(job.state).toBe('completed');

    const info = await probe(ffprobe, job.info.outputPath!);
    const subStream = info.streams.find((s) => s.codec_type === 'subtitle');
    expect(subStream).toBeDefined();
    expect(info.format.format_name).toContain('matroska');
  });

  it('3.6 HLS AES-128 stream + transient 503 key fetch retries and recovery', async () => {
    if (!ffprobe) return;
    const outDir = path.join(tmpRoot, 'comb_3_6');
    fs.mkdirSync(outDir, { recursive: true });

    // Fail first 2 attempts to fetch key.bin with HTTP 503, then succeed
    server.rules.push({
      match: /key\.bin/,
      failCount: 2,
      status: 503,
      headers: { 'retry-after': '0' },
    });

    const job = new DownloadJob(
      {
        taskId: 'task-aes-key-retry',
        title: 'AES-128 Key Retry Recovery',
        fileName: 'aes_key_recovered',
        outputDir: outDir,
        container: 'mp4',
        tracks: [{ type: 'hls', url: `${server.url}/hls-aes/index.m3u8` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: {
          ...defaultOpts,
          maxRetries: 4,
          retryBaseMs: 5,
        },
      },
      { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
    );

    await job.run();
    expect(job.state).toBe('completed');

    const info = await probe(ffprobe, job.info.outputPath!);
    expect(info.streams.some((s) => s.codec_type === 'video')).toBe(true);
  });

  it('3.7 high-concurrency segment fetching with dynamic throughput tracking', async () => {
    const outDir = path.join(tmpRoot, 'comb_3_7');
    fs.mkdirSync(outDir, { recursive: true });

    const rates: number[] = [];
    const job = new DownloadJob(
      {
        taskId: 'task-high-concurrency',
        title: 'High Concurrency Segments',
        fileName: 'high_conc_out',
        outputDir: outDir,
        container: 'mp4',
        tracks: [{ type: 'hls', url: `${server.url}/hls/v240/index.m3u8` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: {
          ...defaultOpts,
          segmentConcurrency: 6,
        },
      },
      {
        workRoot: path.join(outDir, 'work'),
        onUpdate: (info) => {
          rates.push(info.progress.bytesDownloaded);
        },
      },
    );

    await job.run();
    expect(job.state).toBe('completed');
    expect(rates.length).toBeGreaterThan(0);
    expect(rates[rates.length - 1]).toBeGreaterThan(10_000);
  });

  it('3.8 demuxed HLS stream with separate audio fallback to auto container', async () => {
    if (!ffprobe) return;
    const outDir = path.join(tmpRoot, 'comb_3_8');
    fs.mkdirSync(outDir, { recursive: true });

    const job = new DownloadJob(
      {
        taskId: 'task-demux-auto',
        title: 'Demuxed HLS Auto Container',
        fileName: 'demux_auto',
        outputDir: outDir,
        container: 'auto',
        tracks: [{ type: 'hls', url: `${server.url}/hls-sep/master.m3u8` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      },
      { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
    );

    await job.run();
    expect(job.state).toBe('completed');

    const info = await probe(ffprobe, job.info.outputPath!);
    expect(info.streams.some((s) => s.codec_type === 'video')).toBe(true);
    expect(info.streams.some((s) => s.codec_type === 'audio')).toBe(true);
  });
});
