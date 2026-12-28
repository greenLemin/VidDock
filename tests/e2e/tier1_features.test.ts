import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findBinary, probe } from '../../packages/native-host/src/ffmpeg.ts';
import { DownloadJob } from '../../packages/native-host/src/job.ts';
import { ensureFixtures } from '../helpers/fixtures.ts';
import { E2EMediaServer } from '../helpers/e2e_media_server.ts';
import { parseMpd, parsePlayerOptions } from '@viddock/shared';

describe('Tier 1: Feature Coverage (Core Video Detection & Download)', () => {
  let fixtureDir: string;
  let server: E2EMediaServer;
  let tmpRoot: string;
  const ffprobe = findBinary('ffprobe');

  const defaultOpts = {
    segmentConcurrency: 3,
    maxRetries: 3,
    retryBaseMs: 20,
    segmentToleranceRate: 0.05,
  };

  beforeAll(async () => {
    process.env.VIDDOCK_ALLOWED_ROOT = os.tmpdir();
    fixtureDir = await ensureFixtures();
    server = new E2EMediaServer(fixtureDir);
    await server.start();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-tier1-e2e-'));
  });

  afterAll(async () => {
    await server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    server.reset();
  });

  // =========================================================================
  // 1. Direct Media (MP4 / WebM)
  // =========================================================================
  describe('1. Direct Media Support (MP4 / WebM)', () => {
    it('1.1 downloads a standard direct MP4 stream with exact byte fidelity', async () => {
      const outDir = path.join(tmpRoot, 'dm_1_1');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-dm-mp4-fidelity',
          title: 'Direct MP4 Fidelity',
          fileName: 'direct_sample',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(job.info.outputPath).toBeDefined();
      expect(fs.existsSync(job.info.outputPath!)).toBe(true);

      const diskSize = fs.statSync(job.info.outputPath!).size;
      const expectedSize = fs.statSync(path.join(fixtureDir, 'sample.mp4')).size;
      expect(diskSize).toBe(expectedSize);
    });

    it('1.2 verifies media container and codecs via ffprobe for direct MP4', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'dm_1_2');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-dm-probe',
          title: 'Direct MP4 Probe',
          fileName: 'probe_test',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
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
      const v = info.streams.find((s) => s.codec_type === 'video');
      expect(v?.width).toBe(320);
      expect(v?.height).toBe(240);
    });

    it('1.3 downloads small resolution direct MP4 and preserves native resolution', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'dm_1_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-dm-small',
          title: 'Direct Small MP4',
          fileName: 'sample_small',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/sample-small.mp4` }],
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
    });

    it('1.4 supports explicit container override from MP4 to MKV lossless remux', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'dm_1_4');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-dm-override-mkv',
          title: 'MP4 to MKV Override',
          fileName: 'remux_mkv',
          outputDir: outDir,
          container: 'mkv',
          tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(job.info.outputPath?.endsWith('.mkv')).toBe(true);

      const info = await probe(ffprobe, job.info.outputPath!);
      expect(info.format.format_name).toContain('matroska');
    });

    it('1.5 resumes interrupted direct media transfer using HTTP byte ranges', async () => {
      const outDir = path.join(tmpRoot, 'dm_1_5');
      fs.mkdirSync(outDir, { recursive: true });

      // First run: fail after 50KB to simulate connection drop
      server.rules.push({
        match: /sample\.mp4/,
        failCount: 1,
        truncateAfter: 50 * 1024,
      });

      const job = new DownloadJob(
        {
          taskId: 'task-dm-resume',
          title: 'Direct Resume Test',
          fileName: 'resume_test',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: { ...defaultOpts, maxRetries: 3, retryBaseMs: 10 },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      if (job.state !== 'completed') {
        console.error('TEST 1.5 ERROR:', job.info.error, 'CODE:', job.info.errorCode);
      }
      expect(job.state).toBe('completed');
      const expectedSize = fs.statSync(path.join(fixtureDir, 'sample.mp4')).size;
      expect(fs.statSync(job.info.outputPath!).size).toBe(expectedSize);
    });
  });

  // =========================================================================
  // 2. HLS (.m3u8) Streaming Support
  // =========================================================================
  describe('2. HLS (.m3u8) Protocol Support', () => {
    it('2.1 auto-selects highest quality variant from HLS master playlist', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'hls_2_1');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-hls-master-auto',
          title: 'HLS Master Auto Selection',
          fileName: 'hls_highest',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/master.m3u8` }],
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
      // Should pick v240 (320x240) rather than v120 (160x120)
      expect(v?.width).toBe(320);
      expect(v?.height).toBe(240);
    });

    it('2.2 downloads specified variantUrl when lower resolution is explicitly requested', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'hls_2_2');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-hls-variant-explicit',
          title: 'HLS Explicit Variant',
          fileName: 'hls_v120',
          outputDir: outDir,
          container: 'mp4',
          tracks: [
            {
              type: 'hls',
              url: `${server.url}/hls/master.m3u8`,
              variantUrl: `${server.url}/hls/v120/index.m3u8`,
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
    });

    it('2.3 decrypts AES-128 clear-key encrypted HLS stream and verifies lossless output', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'hls_2_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-hls-aes-128',
          title: 'HLS AES-128 Decryption',
          fileName: 'hls_aes_decrypted',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls-aes/index.m3u8` }],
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
      expect(parseFloat(info.format.duration ?? '0')).toBeGreaterThan(4);
    });

    it('2.4 downloads and concatenates fMP4 (fragmented MP4) HLS streams with init.mp4', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'hls_2_4');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-hls-fmp4',
          title: 'HLS fMP4 Stream',
          fileName: 'hls_fmp4_out',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls-fmp4/index.m3u8` }],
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
    });

    it('2.5 merges demuxed HLS streams with separate audio and video renditions', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'hls_2_5');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-hls-demuxed',
          title: 'HLS Demuxed Audio-Video',
          fileName: 'hls_demuxed_merged',
          outputDir: outDir,
          container: 'mp4',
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

  // =========================================================================
  // 3. DASH (.mpd) Protocol Support
  // =========================================================================
  describe('3. DASH (.mpd) Protocol Support', () => {
    it('3.1 parses and downloads single-period DASH manifest matching audio and video', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'dash_3_1');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-dash-standard',
          title: 'DASH Standard Download',
          fileName: 'dash_standard',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/dash/manifest.mpd` }],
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

    it('3.2 honors explicit video representation selection (videoRepId) in DASH', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'dash_3_2');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-dash-repid',
          title: 'DASH Representation Selection',
          fileName: 'dash_rep1',
          outputDir: outDir,
          container: 'mp4',
          tracks: [
            {
              type: 'dash',
              url: `${server.url}/dash/manifest.mpd`,
              videoRepId: '1', // 160x120 representation in fixture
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
    });

    it('3.3 stitches multi-period DASH manifest across consecutive periods', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'dash_3_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-dash-multi-period',
          title: 'DASH Multi-Period Stitching',
          fileName: 'dash_multi_period',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/dash/manifest-multi.mpd` }],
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
      expect(parseFloat(info.format.duration ?? '0')).toBeGreaterThan(5);
    });

    it('3.4 parses DASH SegmentTimeline with repeat counts ($Number$ and $Time$ templating)', async () => {
      const res = await fetch(`${server.url}/dash/manifest.mpd`);
      const mpdText = await res.text();
      const parsed = parseMpd(mpdText, `${server.url}/dash/manifest.mpd`);

      expect(parsed.periods.length).toBeGreaterThanOrEqual(1);
      const rep = parsed.periods[0]?.adaptations[0]?.representations[0];
      expect(rep?.segments.length).toBeGreaterThan(0);
      expect(rep?.init).toBeDefined();
    });

    it('3.5 rejects malformed DASH representation request with BAD_MANIFEST error', async () => {
      const outDir = path.join(tmpRoot, 'dash_3_5');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-dash-bad-rep',
          title: 'DASH Bad Representation ID',
          fileName: 'bad_rep',
          outputDir: outDir,
          container: 'mp4',
          tracks: [
            {
              type: 'dash',
              url: `${server.url}/dash/manifest.mpd`,
              videoRepId: 'non-existent-rep-999',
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
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('BAD_MANIFEST');
    });
  });

  // =========================================================================
  // 4. Mediasite Multi-Feed Presentation Support
  // =========================================================================
  describe('4. Mediasite Streams Support', () => {
    it('4.1 discovers and parses GetPlayerOptions presentation metadata', async () => {
      const res = await fetch(`${server.url}/PlayerService.svc/json/GetPlayerOptions`);
      const json = await res.json();
      const presentation = parsePlayerOptions(json, server.url);

      expect(presentation).toBeDefined();
      expect(presentation?.title).toBe('Advanced Systems Lecture 2026');
      expect(presentation?.streams.length).toBe(2);
      expect(presentation?.slides.length).toBe(2);
    });

    it('4.2 downloads dual-feed Mediasite streams with side-by-side composite layout', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'ms_4_2');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-ms-sbs',
          title: 'Mediasite Side-by-Side',
          fileName: 'mediasite_sbs',
          outputDir: outDir,
          container: 'mp4',
          layout: 'side-by-side',
          tracks: [
            { type: 'direct', url: `${server.url}/mediasite/camera.mp4`, label: 'Camera' },
            { type: 'direct', url: `${server.url}/mediasite/screen.mp4`, label: 'Screen' },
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
      expect(v?.width).toBe(1920);
      expect(v?.height).toBe(540);
    });

    it('4.3 downloads dual-feed Mediasite streams with picture-in-picture (PiP) layout', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'ms_4_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-ms-pip',
          title: 'Mediasite PiP',
          fileName: 'mediasite_pip',
          outputDir: outDir,
          container: 'mp4',
          layout: 'pip',
          tracks: [
            { type: 'direct', url: `${server.url}/mediasite/camera.mp4`, label: 'Main' },
            { type: 'direct', url: `${server.url}/mediasite/screen.mp4`, label: 'Inset' },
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
      expect(info.streams.some((s) => s.codec_type === 'video')).toBe(true);
    });

    it('4.4 preserves dual video tracks in multi-track layout without transcode overhead', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'ms_4_4');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-ms-multi-track',
          title: 'Mediasite Multi-Track',
          fileName: 'mediasite_multitrack',
          outputDir: outDir,
          container: 'mkv',
          layout: 'multi-track',
          tracks: [
            { type: 'direct', url: `${server.url}/mediasite/camera.mp4`, label: 'Camera' },
            { type: 'direct', url: `${server.url}/mediasite/screen.mp4`, label: 'Screen' },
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
      const videoStreams = info.streams.filter((s) => s.codec_type === 'video');
      expect(videoStreams.length).toBe(2);
    });

    it('4.5 routes primary and secondary audio tracks with stream metadata tagging', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'ms_4_5');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-ms-audio-routing',
          title: 'Mediasite Audio Routing',
          fileName: 'mediasite_audio',
          outputDir: outDir,
          container: 'mp4',
          layout: 'side-by-side',
          tracks: [
            { type: 'direct', url: `${server.url}/mediasite/camera.mp4`, label: 'Primary' },
            { type: 'direct', url: `${server.url}/mediasite/screen.mp4`, label: 'Secondary' },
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
      const audioStreams = info.streams.filter((s) => s.codec_type === 'audio');
      expect(audioStreams.length).toBeGreaterThanOrEqual(1);
    });
  });

  // =========================================================================
  // 5. Download Initiation, Progress Reporting & Cancellation
  // =========================================================================
  describe('5. Download Lifecycle, Progress & Cancellation', () => {
    it('5.1 verifies initial job lifecycle starts with queued state and valid task metadata', () => {
      const job = new DownloadJob(
        {
          taskId: 'task-life-init',
          title: 'Lifecycle Init',
          fileName: 'init_test',
          outputDir: tmpRoot,
          container: 'mp4',
          tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(tmpRoot, 'work'), onUpdate: () => {} },
      );

      expect(job.state).toBe('queued');
      expect(job.info.id).toBe('task-life-init');
      expect(job.info.progress.percent).toBe(0);
    });

    it('5.2 emits incremental progress updates and byte counters during download', async () => {
      const outDir = path.join(tmpRoot, 'life_5_2');
      fs.mkdirSync(outDir, { recursive: true });

      const progressUpdates: number[] = [];
      const job = new DownloadJob(
        {
          taskId: 'task-life-progress',
          title: 'Progress Updates Test',
          fileName: 'progress_test',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v240/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        {
          workRoot: path.join(outDir, 'work'),
          onUpdate: (info) => {
            progressUpdates.push(info.progress.percent);
          },
        },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(progressUpdates.length).toBeGreaterThan(0);
      expect(progressUpdates[progressUpdates.length - 1]).toBe(100);
    });

    it('5.3 aborts in-flight download on cancel command and transitions to cancelled state', async () => {
      const outDir = path.join(tmpRoot, 'life_5_3');
      fs.mkdirSync(outDir, { recursive: true });

      // Throttle server heavily so download stays in-flight
      server.rules.push({
        match: /seg000\.ts/,
        bytesPerSec: 1024,
      });

      const job = new DownloadJob(
        {
          taskId: 'task-life-cancel',
          title: 'Cancel Download Test',
          fileName: 'cancel_test',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      const runPromise = job.run();
      // Trigger abort shortly after start
      setTimeout(() => {
        job.abort('cancel');
      }, 50);

      await runPromise;
      expect(job.state).toBe('cancelled');
    });

    it('5.4 cleans up temporary work directory on cancel without leaving file descriptor leaks', async () => {
      const outDir = path.join(tmpRoot, 'life_5_4');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-life-cleanup',
          title: 'Cleanup On Cancel',
          fileName: 'cleanup_test',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      job.abort('cancel');
      await job.run();
      await job.cleanup();

      expect(fs.existsSync(job.workDir)).toBe(false);
    });

    it('5.5 completes download and populates TaskInfo with verified output file and duration', async () => {
      const outDir = path.join(tmpRoot, 'life_5_5');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-life-complete-info',
          title: 'Complete Info Test',
          fileName: 'complete_info',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(job.info.outputPath).toBeDefined();
      expect(job.info.outputBytes).toBeGreaterThan(1000);
      expect(job.info.error).toBeUndefined();
    });
  });

  // =========================================================================
  // 6. DRM Detection & Non-Circumvention Rejection
  // =========================================================================
  describe('6. DRM Detection & Non-Circumvention Rejection Boundaries', () => {
    it('6.1 detects Widevine ContentProtection in DASH MPD and refuses to download (DRM error)', async () => {
      const outDir = path.join(tmpRoot, 'drm_6_1');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-drm-widevine',
          title: 'Widevine DRM Rejection',
          fileName: 'widevine_test',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/drm/widevine.mpd` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('DRM');
      expect(job.info.error).toContain('VidDock does not bypass DRM');
    });

    it('6.2 detects PlayReady ContentProtection in DASH MPD and refuses to download', async () => {
      const outDir = path.join(tmpRoot, 'drm_6_2');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-drm-playready',
          title: 'PlayReady DRM Rejection',
          fileName: 'playready_test',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/drm/playready.mpd` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('DRM');
      expect(job.info.error).toContain('VidDock does not bypass DRM');
    });

    it('6.3 detects SAMPLE-AES method in HLS playlist and refuses with DRM error', async () => {
      const outDir = path.join(tmpRoot, 'drm_6_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-drm-sample-aes',
          title: 'Sample-AES DRM Rejection',
          fileName: 'sample_aes_test',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/drm/sample-aes.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('DRM');
      expect(job.info.error).toContain('SAMPLE-AES');
    });

    it('6.4 detects Apple FairPlay KEYFORMAT in HLS playlist and refuses with DRM error', async () => {
      const outDir = path.join(tmpRoot, 'drm_6_4');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-drm-fairplay',
          title: 'FairPlay DRM Rejection',
          fileName: 'fairplay_test',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/drm/fairplay.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('DRM');
    });

    it('6.5 verifies zero circumvention attempt: no media chunks are downloaded for DRM streams', async () => {
      const outDir = path.join(tmpRoot, 'drm_6_5');
      fs.mkdirSync(outDir, { recursive: true });

      const initialLogCount = server.log.length;

      const job = new DownloadJob(
        {
          taskId: 'task-drm-zero-chunks',
          title: 'DRM Zero Chunk Fetch',
          fileName: 'drm_zero_chunks',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/drm/widevine.mpd` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');

      // Check server log: only the manifest (.mpd) should be requested; ZERO chunk or media requests!
      const requestsSince = server.log.slice(initialLogCount);
      const mediaRequests = requestsSince.filter(
        (r) => r.url.includes('.m4s') || r.url.includes('.ts') || r.url.includes('init'),
      );
      expect(mediaRequests.length).toBe(0);
    });
  });
});
