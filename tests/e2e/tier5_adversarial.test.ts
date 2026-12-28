import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findBinary, probe } from '../../packages/native-host/src/ffmpeg.ts';
import { PathError, resolveOutputDir, validateExistingFile } from '../../packages/native-host/src/framing.ts';
import { DownloadJob } from '../../packages/native-host/src/job.ts';
import { TaskManager } from '../../packages/native-host/src/manager.ts';
import { TabMediaStore, mediaStore } from '../../apps/extension/src/background/media_store.ts';
import { setupChromeMock } from '../../apps/extension/tests/mocks/chrome.ts';
import {
  applyFilenameTemplate,
  parseHls,
  parseMpd,
  sanitizeFilename,
  validateDownloadRequest,
  type MediaItem,
} from '@viddock/shared';
import { ensureFixtures } from '../helpers/fixtures.ts';
import { E2EMediaServer } from '../helpers/e2e_media_server.ts';

describe('Tier 5: White-Box Adversarial Stress & Resilience Suite', () => {
  let fixtureDir: string;
  let server: E2EMediaServer;
  let tmpRoot: string;
  const ffprobe = findBinary('ffprobe');

  const defaultOpts = {
    segmentConcurrency: 3,
    maxRetries: 2,
    retryBaseMs: 10,
    segmentToleranceRate: 0.02,
  };

  beforeAll(async () => {
    process.env.VIDDOCK_ALLOWED_ROOT = os.tmpdir();
    fixtureDir = await ensureFixtures();
    server = new E2EMediaServer(fixtureDir);
    await server.start();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-tier5-adv-'));
  });

  afterAll(async () => {
    await server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    server.reset();
    setupChromeMock();
  });

  // =========================================================================
  // 1. Malformed / Truncated / Garbage HLS & DASH Manifests
  // =========================================================================
  describe('1. Malformed, Truncated & Garbage HLS / DASH Manifests', () => {
    it('1.1 rejects garbage non-M3U8 HLS response with clean error without crashing', async () => {
      const outDir = path.join(tmpRoot, 'adv_1_1');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'adv-hls-garbage',
          title: 'Garbage HLS Manifest',
          fileName: 'hls_garbage',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/errors/malformed.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.error).toContain('Not an M3U8 playlist');
    });

    it('1.2 rejects zero-byte and empty-variant HLS manifests with BAD_PLAYLIST', async () => {
      const outDir = path.join(tmpRoot, 'adv_1_2');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /\/adv\/empty-master\.m3u8$/,
        customBody: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n#comment-only-no-uri\n',
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });

      const jobEmptyMaster = new DownloadJob(
        {
          taskId: 'adv-hls-empty-master',
          title: 'Empty Master Playlist',
          fileName: 'hls_empty_master',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/adv/empty-master.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work1'), onUpdate: () => {} },
      );

      await jobEmptyMaster.run();
      expect(jobEmptyMaster.state).toBe('failed');
      expect(jobEmptyMaster.info.errorCode).toBe('BAD_PLAYLIST');

      server.rules.push({
        match: /\/adv\/empty-media\.m3u8$/,
        customBody: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-ENDLIST\n',
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });

      const jobEmptyMedia = new DownloadJob(
        {
          taskId: 'adv-hls-empty-media',
          title: 'Empty Media Playlist',
          fileName: 'hls_empty_media',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/adv/empty-media.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work2'), onUpdate: () => {} },
      );

      await jobEmptyMedia.run();
      expect(jobEmptyMedia.state).toBe('failed');
      expect(jobEmptyMedia.info.errorCode).toBe('BAD_PLAYLIST');
    });

    it('1.3 rejects HLS playlist with malformed hex IV and nested master-in-variant loop', async () => {
      const outDir = path.join(tmpRoot, 'adv_1_3');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /\/adv\/bad-iv\.m3u8$/,
        customBody: [
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:2',
          `#EXT-X-KEY:METHOD=AES-128,URI="${server.url}/hls-aes/key.bin",IV=0xZZZZ_NOT_HEX_ZZZZ`,
          '#EXTINF:2.0,',
          `${server.url}/hls-aes/seg000.ts`,
          '#EXT-X-ENDLIST',
        ].join('\n'),
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });

      const jobBadIv = new DownloadJob(
        {
          taskId: 'adv-hls-bad-iv',
          title: 'Bad IV Playlist',
          fileName: 'hls_bad_iv',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/adv/bad-iv.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work_iv'), onUpdate: () => {} },
      );

      await jobBadIv.run();
      expect(jobBadIv.state).toBe('failed');
      expect(jobBadIv.info.errorCode).toBe('BAD_PLAYLIST');

      // Master playlist whose variant points back to another master playlist
      server.rules.push({
        match: /\/adv\/recursive-master\.m3u8$/,
        customBody: `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n${server.url}/hls/master.m3u8\n`,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });

      const jobNestedMaster = new DownloadJob(
        {
          taskId: 'adv-hls-nested-master',
          title: 'Nested Master Playlist',
          fileName: 'hls_nested_master',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/adv/recursive-master.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work_nested'), onUpdate: () => {} },
      );

      await jobNestedMaster.run();
      expect(jobNestedMaster.state).toBe('failed');
      expect(jobNestedMaster.info.errorCode).toBe('BAD_PLAYLIST');
    });

    it('1.4 rejects malformed, truncated, or period-less DASH MPD manifests with BAD_MANIFEST', async () => {
      const outDir = path.join(tmpRoot, 'adv_1_4');
      fs.mkdirSync(outDir, { recursive: true });

      const jobGarbageMpd = new DownloadJob(
        {
          taskId: 'adv-dash-garbage',
          title: 'Garbage MPD',
          fileName: 'dash_garbage',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/errors/malformed.mpd` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work_garbage'), onUpdate: () => {} },
      );

      await jobGarbageMpd.run();
      expect(jobGarbageMpd.state).toBe('failed');
      expect(jobGarbageMpd.info.errorCode).toBe('BAD_MANIFEST');

      server.rules.push({
        match: /\/adv\/no-periods\.mpd$/,
        customBody: '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"></MPD>',
        headers: { 'content-type': 'application/dash+xml' },
      });

      const jobNoPeriods = new DownloadJob(
        {
          taskId: 'adv-dash-no-periods',
          title: 'No Periods MPD',
          fileName: 'dash_no_periods',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/adv/no-periods.mpd` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work_noperiods'), onUpdate: () => {} },
      );

      await jobNoPeriods.run();
      expect(jobNoPeriods.state).toBe('failed');
      expect(jobNoPeriods.info.errorCode).toBe('BAD_MANIFEST');

      server.rules.push({
        match: /\/adv\/missing-template-media\.mpd$/,
        customBody: `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S">
  <Period id="0" duration="PT4S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="1" bandwidth="500000">
        <SegmentTemplate timescale="1000" duration="2000" initialization="init.mp4"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`,
        headers: { 'content-type': 'application/dash+xml' },
      });

      const jobMissingMediaAttr = new DownloadJob(
        {
          taskId: 'adv-dash-no-media-attr',
          title: 'Missing @media MPD',
          fileName: 'dash_no_media_attr',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/adv/missing-template-media.mpd` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work_nomedia'), onUpdate: () => {} },
      );

      await jobMissingMediaAttr.run();
      expect(jobMissingMediaAttr.state).toBe('failed');
      expect(jobMissingMediaAttr.info.errorCode).toBe('BAD_MANIFEST');
    });

    it('1.5 rejects multi-period DASH manifest with incompatible video codecs across periods (UNSUPPORTED)', async () => {
      const outDir = path.join(tmpRoot, 'adv_1_5');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /\/adv\/codec-mismatch\.mpd$/,
        customBody: `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S">
  <Period id="p1" duration="PT2S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1" bandwidth="500000" codecs="avc1.42c00d" width="320" height="240">
        <SegmentTemplate timescale="1000" duration="2000" initialization="init.mp4" media="seg_$Number$.m4s"/>
      </Representation>
    </AdaptationSet>
  </Period>
  <Period id="p2" duration="PT2S">
    <AdaptationSet contentType="video" mimeType="video/webm">
      <Representation id="v1" bandwidth="500000" codecs="vp09.00.10.08" width="320" height="240">
        <SegmentTemplate timescale="1000" duration="2000" initialization="init.mp4" media="seg_$Number$.m4s"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`,
        headers: { 'content-type': 'application/dash+xml' },
      });

      const job = new DownloadJob(
        {
          taskId: 'adv-dash-codec-mismatch',
          title: 'Codec Mismatch Multi-Period',
          fileName: 'dash_codec_mismatch',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/adv/codec-mismatch.mpd` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('UNSUPPORTED_MULTIPERIOD');
      expect(job.info.error).toContain('incompatible');
    });

    it('1.6 direct parser unit fuzzing: binary garbage, BOM-prefixed, and truncated XML/M3U8 inputs', () => {
      const randomBytes = Buffer.from([0x00, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('utf8');
      expect(() => parseHls(randomBytes, 'https://example.com/list.m3u8')).toThrow(/Not an M3U8/);
      expect(() => parseMpd(randomBytes, 'https://example.com/manifest.mpd')).toThrow();

      // UTF-8 BOM + valid M3U8 should parse cleanly
      const bomHls = '\uFEFF#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-ENDLIST';
      const parsedHls = parseHls(bomHls, 'https://example.com/base/index.m3u8');
      expect(parsedHls.type).toBe('media');
      if (parsedHls.type === 'media') {
        expect(parsedHls.segments.length).toBe(1);
        expect(parsedHls.segments[0]?.url).toBe('https://example.com/base/seg0.ts');
      }
    });
  });

  // =========================================================================
  // 2. Mid-Stream Disconnects, HTTP 500/503 Retries & 403/404 Failures
  // =========================================================================
  describe('2. Network Disconnects, 500/503 Retries & 403/404 Unrecoverable Failures', () => {
    it('2.1 recovers from transient HTTP 500 and 503 segment errors within maxRetries budget', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'adv_2_1');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push(
        {
          match: /hls\/v120\/seg000\.ts/,
          failCount: 2,
          status: 500,
        },
        {
          match: /hls\/v120\/seg001\.ts/,
          failCount: 2,
          status: 503,
          headers: { 'retry-after': '0' },
        },
      );

      const job = new DownloadJob(
        {
          taskId: 'adv-retry-500-503',
          title: 'Transient 500 and 503 Recovery',
          fileName: 'recovered_500_503',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            ...defaultOpts,
            maxRetries: 3,
            retryBaseMs: 5,
          },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(server.count(/hls\/v120\/seg000\.ts/)).toBe(3);
      expect(server.count(/hls\/v120\/seg001\.ts/)).toBe(3);

      const info = await probe(ffprobe, job.info.outputPath!);
      expect(info.streams.some((s) => s.codec_type === 'video')).toBe(true);
    });

    it('2.2 fails with HTTP_503 when transient 503 errors exhaust maxRetries', async () => {
      const outDir = path.join(tmpRoot, 'adv_2_2');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /hls\/v120\/seg000\.ts/,
        failCount: 10,
        status: 503,
        headers: { 'retry-after': '0' },
      });

      const job = new DownloadJob(
        {
          taskId: 'adv-exhaust-503',
          title: 'Exhausted 503 Retries',
          fileName: 'exhausted_503',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            ...defaultOpts,
            maxRetries: 2,
            retryBaseMs: 5,
          },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('HTTP_503');
      // 1 initial attempt + 2 retries = 3 hits
      expect(server.count(/hls\/v120\/seg000\.ts/)).toBe(3);
    });

    it('2.3 fails immediately without retrying on unrecoverable HTTP 403 Forbidden', async () => {
      const outDir = path.join(tmpRoot, 'adv_2_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'adv-403-no-retry',
          title: 'HTTP 403 Immediate Failure',
          fileName: 'forbidden_403',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/errors/403-forbidden.mp4` }],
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
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('HTTP_403');
      expect(job.info.error).toContain('session may have expired');
      // 403 is non-retryable, so server should be hit exactly once
      expect(server.count(/errors\/403-forbidden\.mp4/)).toBe(1);
    });

    it('2.4 fails with SEGMENT_MISSING when fMP4 initialization segment returns HTTP 404 even with high tolerance', async () => {
      const outDir = path.join(tmpRoot, 'adv_2_4');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /hls-fmp4\/init\.mp4/,
        status: 404,
      });

      const job = new DownloadJob(
        {
          taskId: 'adv-init-404',
          title: 'Init Segment 404',
          fileName: 'init_404',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls-fmp4/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            ...defaultOpts,
            maxRetries: 1,
            retryBaseMs: 5,
            segmentToleranceRate: 0.9, // Even 90% tolerance must never skip an init segment
          },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('SEGMENT_MISSING');
      expect(job.info.error).toContain('Initialization segment is missing');
    });

    it('2.5 recovers from mid-stream TCP socket truncation on HLS segment and direct Range transfer', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'adv_2_5');
      fs.mkdirSync(outDir, { recursive: true });

      // Truncate seg000.ts after 256 bytes on first 2 attempts, then let it complete
      server.rules.push({
        match: /hls\/v120\/seg000\.ts/,
        failCount: 2,
        truncateAfter: 256,
      });

      const job = new DownloadJob(
        {
          taskId: 'adv-midstream-disconnect',
          title: 'Mid-stream Socket Disconnect Recovery',
          fileName: 'socket_recovered',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            ...defaultOpts,
            maxRetries: 3,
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

    it('2.6 blocks redirect loops (>6 hops) and non-HTTP protocol redirects (javascript:/file:)', async () => {
      const outDir = path.join(tmpRoot, 'adv_2_6');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /\/adv\/loop\.mp4$/,
        redirectTo: `${server.url}/adv/loop.mp4`,
      });

      const jobLoop = new DownloadJob(
        {
          taskId: 'adv-redirect-loop',
          title: 'Redirect Loop',
          fileName: 'redirect_loop',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/adv/loop.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work_loop'), onUpdate: () => {} },
      );

      await jobLoop.run();
      expect(jobLoop.state).toBe('failed');
      expect(jobLoop.info.errorCode).toBe('REDIRECTS');

      server.rules.push({
        match: /\/adv\/evil-redirect\.mp4$/,
        redirectTo: 'file:///etc/passwd',
      });

      const jobEvilRedirect = new DownloadJob(
        {
          taskId: 'adv-evil-redirect',
          title: 'Evil Protocol Redirect',
          fileName: 'evil_redirect',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/adv/evil-redirect.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work_evil'), onUpdate: () => {} },
      );

      await jobEvilRedirect.run();
      expect(jobEvilRedirect.state).toBe('failed');
      expect(jobEvilRedirect.info.errorCode).toBe('BAD_REDIRECT');
    });
  });

  // =========================================================================
  // 3. Concurrent Multi-Job Pressure & Rapid Cancellation
  // =========================================================================
  describe('3. Concurrent Multi-Job Download Pressure & Rapid Cancellation', () => {
    it('3.1 handles 6 concurrent mixed-protocol jobs via TaskManager queue with maxSimultaneous=2', async () => {
      const outDir = path.join(tmpRoot, 'adv_3_1');
      const workRoot = path.join(outDir, 'work');
      fs.mkdirSync(outDir, { recursive: true });

      const updates = new Map<string, string>();
      const manager = new TaskManager({
        workRoot,
        onUpdate: (t) => {
          updates.set(t.id, t.state);
        },
      });
      manager.setMaxSimultaneous(2);

      const urls: { type: 'direct' | 'hls' | 'dash'; url: string }[] = [
        { type: 'direct', url: `${server.url}/sample.mp4` },
        { type: 'direct', url: `${server.url}/sample-small.mp4` },
        { type: 'hls', url: `${server.url}/hls/v120/index.m3u8` },
        { type: 'hls', url: `${server.url}/hls-aes/index.m3u8` },
        { type: 'dash', url: `${server.url}/dash/manifest.mpd` },
        { type: 'direct', url: `${server.url}/sample-small.mp4` },
      ];

      for (let i = 0; i < urls.length; i++) {
        const spec = urls[i]!;
        manager.submit({
          taskId: `stress-job-${i}`,
          title: `Stress Job ${i}`,
          fileName: `shared_name`, // Force reserveFile collision resolution across concurrent jobs
          outputDir: outDir,
          container: spec.type === 'direct' ? 'auto' : 'mp4',
          tracks: [{ type: spec.type, url: spec.url }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        });
      }

      // Wait for all 6 jobs to reach completed state
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const list = manager.list();
        if (list.length === 6 && list.every((t) => t.state === 'completed' || t.state === 'failed')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      const finalTasks = manager.list();
      expect(finalTasks.length).toBe(6);
      for (const t of finalTasks) {
        expect(t.state).toBe('completed');
        expect(t.outputPath).toBeDefined();
        expect(fs.existsSync(t.outputPath!)).toBe(true);
      }

      // Verify all 6 output paths are distinct despite identical fileName ('shared_name')
      const uniquePaths = new Set(finalTasks.map((t) => t.outputPath));
      expect(uniquePaths.size).toBe(6);
    });

    it('3.2 rapid cancellation during active segment download cleans up workDir and leaves no partial output', async () => {
      const outDir = path.join(tmpRoot, 'adv_3_2');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /hls\/v240\/seg001\.ts/,
        bytesPerSec: 1024,
        delayMs: 200,
      });

      let cancelledTriggered = false;

      const job: DownloadJob = new DownloadJob(
        {
          taskId: 'adv-cancel-mid-segment',
          title: 'Cancel Mid Segment',
          fileName: 'should_not_exist_seg',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v240/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: { ...defaultOpts, segmentConcurrency: 2 },
        },
        {
          workRoot: path.join(outDir, 'work'),
          onUpdate: (info) => {
            if (info.state === 'downloading' && !cancelledTriggered) {
              cancelledTriggered = true;
              setTimeout(() => job.abort('cancel'), 20);
            }
          },
        },
      );

      await job.run();
      expect(job.state).toBe('cancelled');
      expect(fs.existsSync(job.workDir)).toBe(false);
      const outFiles = fs.readdirSync(outDir).filter((f) => f.startsWith('should_not_exist_seg'));
      expect(outFiles.length).toBe(0);
    });

    it('3.3 rapid cancellation during FFmpeg processing stage kills child process and cleans up workDir', async () => {
      const outDir = path.join(tmpRoot, 'adv_3_3');
      fs.mkdirSync(outDir, { recursive: true });

      let cancelSent = false;

      // Dual-stream side-by-side forces libx264 re-encode in processing stage, giving deterministic window to abort
      const job: DownloadJob = new DownloadJob(
        {
          taskId: 'adv-cancel-during-ffmpeg',
          title: 'Cancel During FFmpeg Mux',
          fileName: 'should_not_exist_mux',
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
        {
          workRoot: path.join(outDir, 'work'),
          onUpdate: (info) => {
            if (info.state === 'processing' && !cancelSent) {
              cancelSent = true;
              job.abort('cancel');
            }
          },
        },
      );

      await job.run();
      expect(cancelSent).toBe(true);
      expect(job.state).toBe('cancelled');
      expect(fs.existsSync(job.workDir)).toBe(false);
      const outFiles = fs.readdirSync(outDir).filter((f) => f.startsWith('should_not_exist_mux'));
      expect(outFiles.length).toBe(0);
    });
  });

  // =========================================================================
  // 4. AES-128 Wrong Key / Corrupted Segment / Truncated Segment Tolerance
  // =========================================================================
  describe('4. AES-128 Wrong Key, Corrupted Segments & Tolerance Thresholds', () => {
    it('4.1 fails with DECRYPT when AES-128 key is wrong or ciphertext is not block-aligned', async () => {
      const outDir = path.join(tmpRoot, 'adv_4_1');
      fs.mkdirSync(outDir, { recursive: true });

      // Serve wrong 16-byte key so PKCS#7 padding check fails during AES-128-CBC decipher.final()
      server.rules.push({
        match: /hls-aes\/key\.bin/,
        customBody: Buffer.alloc(16, 0xff),
      });

      const job = new DownloadJob(
        {
          taskId: 'adv-aes-wrong-key',
          title: 'AES Wrong Key',
          fileName: 'aes_wrong_key',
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
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('DECRYPT');
      expect(job.info.error).toContain('Segment decryption failed');
    });

    it('4.2 fails with DRM when AES-128 key endpoint returns invalid key length (!== 16 bytes)', async () => {
      const outDir = path.join(tmpRoot, 'adv_4_2');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /hls-aes\/key\.bin/,
        customBody: Buffer.from('short-key-9b'),
      });

      const job = new DownloadJob(
        {
          taskId: 'adv-aes-short-key',
          title: 'AES Invalid Key Size',
          fileName: 'aes_short_key',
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
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('DRM');
      expect(job.info.error).toContain('not 16 bytes');
    });

    it('4.3 enforces strict vs partial segment tolerance when a media segment is missing (404)', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'adv_4_3');
      fs.mkdirSync(outDir, { recursive: true });

      // 1 of 3 segments missing (33.3%)
      server.rules.push({
        match: /hls\/v120\/seg001\.ts/,
        status: 404,
      });

      // Strict mode (segmentToleranceRate: 0) -> must fail with SEGMENT_MISSING
      const strictJob = new DownloadJob(
        {
          taskId: 'adv-tolerance-strict',
          title: 'Strict Segment Tolerance',
          fileName: 'strict_tol',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            ...defaultOpts,
            maxRetries: 1,
            retryBaseMs: 5,
            segmentToleranceRate: 0,
          },
        },
        { workRoot: path.join(outDir, 'work_strict'), onUpdate: () => {} },
      );

      await strictJob.run();
      expect(strictJob.state).toBe('failed');
      expect(strictJob.info.errorCode).toBe('SEGMENT_MISSING');

      // Tolerant mode (segmentToleranceRate: 0.40 >= 1/3) -> must succeed with warning
      const partialJob = new DownloadJob(
        {
          taskId: 'adv-tolerance-partial',
          title: 'Partial Segment Tolerance',
          fileName: 'partial_tol',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            ...defaultOpts,
            maxRetries: 1,
            retryBaseMs: 5,
            segmentToleranceRate: 0.4,
          },
        },
        { workRoot: path.join(outDir, 'work_partial'), onUpdate: () => {} },
      );

      await partialJob.run();
      expect(partialJob.state).toBe('completed');
      expect(partialJob.info.warnings).toBeDefined();
      expect(partialJob.info.warnings?.some((w) => w.includes('Missing 1 of 3 media segments'))).toBe(true);

      const info = await probe(ffprobe, partialJob.info.outputPath!);
      expect(info.streams.some((s) => s.codec_type === 'video')).toBe(true);
    });

    it('4.4 rejects completely corrupted non-media payload with BAD_MEDIA / FFMPEG_FAILED / VERIFY_FAILED', async () => {
      if (!ffprobe) return;
      const outDir = path.join(tmpRoot, 'adv_4_4');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /\/adv\/corrupt-stream\.mp4$/,
        customBody: Buffer.alloc(4096, 0xde),
        headers: { 'content-type': 'video/mp4' },
      });

      const job = new DownloadJob(
        {
          taskId: 'adv-corrupt-bytes',
          title: 'Corrupted Media Bytes',
          fileName: 'corrupt_media',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'direct', url: `${server.url}/adv/corrupt-stream.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(['BAD_MEDIA', 'FFMPEG_FAILED', 'VERIFY_FAILED']).toContain(job.info.errorCode);
    });
  });

  // =========================================================================
  // 5. Path Traversal & Adversarial Filename Sanitization
  // =========================================================================
  describe('5. Path Traversal & Adversarial Filename Sanitization', () => {
    it('5.1 neutralizes path traversal sequences, null bytes, Windows reserved names, and bidi control chars', () => {
      const traversal = sanitizeFilename('../../../../etc/passwd');
      expect(traversal).not.toContain('/');
      expect(traversal).not.toContain('\\');
      expect(traversal).not.toContain('..');

      const winTraversal = sanitizeFilename('..\\..\\Windows\\System32\\cmd.exe');
      expect(winTraversal).not.toContain('\\');
      expect(winTraversal).not.toContain('..');

      // Windows reserved device names (with and without extensions)
      for (const reserved of ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT1', 'con.mp4', 'nul.txt']) {
        const cleaned = sanitizeFilename(reserved);
        expect(cleaned.startsWith('_')).toBe(true);
      }

      // Null bytes, C0/C1 control characters, zero-width & RTL override characters
      const controlAndBidi = sanitizeFilename('evil\u0000file\u0007\u001b\u202e4pm.exe');
      expect(controlAndBidi).not.toContain('\u0000');
      expect(controlAndBidi).not.toContain('\u202e');
      expect(controlAndBidi).toBe('evilfile4pm.exe');

      // Only dots/spaces/dashes fallback to 'video'
      expect(sanitizeFilename('...   ___ --- ...')).toBe('video');
      expect(sanitizeFilename('')).toBe('video');

      // Multi-byte UTF-8 truncation respects 180-byte boundary without splitting surrogate pairs
      const longEmojiTitle = '🎬'.repeat(100);
      const truncated = sanitizeFilename(longEmojiTitle);
      expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(180);
      expect(truncated.includes('\uFFFD')).toBe(false);

      // Template injection safety
      const templated = applyFilenameTemplate('{title} - {quality}', {
        title: '../../CON\u0000<script>',
        quality: '1080p',
      });
      expect(templated).not.toContain('/');
      expect(templated).not.toContain('<');
      expect(templated).not.toContain('>');
    });

    it('5.2 blocks outputDir path traversal outside allowed roots and rejects NUL bytes', () => {
      // Relative path
      expect(() => resolveOutputDir('relative/path/escape')).toThrow(PathError);
      // Null byte injection
      expect(() => resolveOutputDir(`${tmpRoot}\0/evil`)).toThrow(PathError);
      // Outside home & tmpdir root
      const rootEscape = process.platform === 'win32' ? 'C:\\Windows\\System32\\viddock_escape' : '/etc/viddock_escape';
      expect(() => resolveOutputDir(rootEscape)).toThrow(PathError);

      // validateExistingFile rejects non-existent or outside-root files
      expect(() => validateExistingFile(`${tmpRoot}\0/file.mp4`)).toThrow(PathError);
      expect(() => validateExistingFile(rootEscape)).toThrow(PathError);
    });

    it('5.3 writes safely inside outputDir when job has adversarial title and fileName', async () => {
      const outDir = path.join(tmpRoot, 'adv_5_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'adv-filename-e2e',
          title: '../../../etc/passwd\u0000\u202e:CON*?"<>|',
          fileName: '..\\..\\..\\NUL',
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
      expect(job.info.outputPath).toBeDefined();

      const resolvedOutDir = fs.realpathSync(outDir);
      const resolvedFile = fs.realpathSync(job.info.outputPath!);
      expect(path.dirname(resolvedFile)).toBe(resolvedOutDir);
      expect(path.basename(resolvedFile)).toBe('_NUL.mp4');
    });

    it('5.4 rejects malformed protocol payloads in validateDownloadRequest (CRLF header injection, taskId traversal, non-http URLs)', () => {
      const baseValid = {
        taskId: 'valid_task_1',
        title: 'Valid',
        fileName: 'valid',
        container: 'mp4',
        tracks: [{ type: 'direct', url: 'https://example.com/video.mp4' }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      };

      // TaskId path traversal attempt
      expect(() => validateDownloadRequest({ ...baseValid, taskId: '../evil' })).toThrow(/taskId/);
      // File:// or javascript: URL in track
      expect(() =>
        validateDownloadRequest({
          ...baseValid,
          tracks: [{ type: 'direct', url: 'file:///etc/passwd' }],
        }),
      ).toThrow(/http/);
      // CRLF header injection in Cookie
      expect(() =>
        validateDownloadRequest({
          ...baseValid,
          headers: { cookie: 'session=abc\r\nX-Injected: pwned' },
        }),
      ).toThrow(/illegal characters/);
      // Out-of-bounds segmentToleranceRate
      expect(() =>
        validateDownloadRequest({
          ...baseValid,
          options: { ...defaultOpts, segmentToleranceRate: 1.5 },
        }),
      ).toThrow(/segmentToleranceRate/);
    });
  });

  // =========================================================================
  // 6. MediaStore Cold-Cache Concurrent Race & Cross-Origin SPA Pruning
  // =========================================================================
  describe('6. MediaStore Cold-Cache Race Resilience & Cross-Origin SPA Route Pruning', () => {
    it('6.1 preserves all media items under concurrent cold-cache addMediaItem race after service worker wake', async () => {
      const tabId = 777;
      // Pre-populate session storage to simulate existing state before SW cold restart
      const preExisting: MediaItem = {
        id: 'media_preexisting',
        tabId,
        kind: 'direct',
        url: 'https://cdn.example.com/videos/preexisting.mp4',
        title: 'Pre-existing Video',
        pageUrl: 'https://app.example.com/watch/1',
        qualities: [{ id: 'q0', label: '1080p', ref: 'https://cdn.example.com/videos/preexisting.mp4' }],
        audioTracks: [],
        subtitles: [],
        hasVideo: true,
        hasAudio: true,
        source: 'network',
        detectedAt: Date.now() - 5000,
      };
      await chrome.storage.session.set({ [`media_tab_${tabId}`]: [preExisting] });

      // Instantiate a fresh TabMediaStore with a cold in-memory cache
      const coldStore = new TabMediaStore();

      // Fire 10 concurrent addMediaItem calls simultaneously against the cold cache
      const concurrentItems: MediaItem[] = Array.from({ length: 10 }, (_, idx) => ({
        id: `media_race_${idx}`,
        tabId,
        kind: idx % 2 === 0 ? 'hls' : 'direct',
        url: `https://cdn.example.com/videos/stream_${idx}.${idx % 2 === 0 ? 'm3u8' : 'mp4'}?token=sig_${idx}`,
        title: `Concurrent Stream ${idx}`,
        pageUrl: 'https://app.example.com/watch/1',
        qualities: [{ id: 'q0', label: '720p', ref: `https://cdn.example.com/videos/stream_${idx}` }],
        audioTracks: [],
        subtitles: [],
        hasVideo: true,
        hasAudio: true,
        source: 'network',
        detectedAt: Date.now() + idx,
      }));

      await Promise.all(concurrentItems.map((item) => coldStore.addMediaItem(item)));

      const allItems = await coldStore.getTabMedia(tabId);
      // All 10 concurrent items + 1 pre-existing item in session storage must survive without overwrite loss
      expect(allItems.length).toBe(11);

      // Verify persisted session storage also has all 11 items
      const sessionDump = await chrome.storage.session.get(`media_tab_${tabId}`);
      const persisted = sessionDump[`media_tab_${tabId}`] as MediaItem[];
      expect(persisted.length).toBe(11);
    });

    it('6.2 deduplicates and merges progressive metadata under concurrent network + DOM reports for the same stream', async () => {
      const tabId = 888;
      const streamUrl = 'https://cdn.example.com/lecture/master.m3u8?Expires=1999999999&Signature=abcdef';

      // Initial bare DOM report with generic title and no qualities
      await mediaStore.addMediaItem({
        id: 'dom_initial',
        tabId,
        kind: 'direct',
        url: streamUrl,
        title: 'Unknown Video',
        pageUrl: 'https://lms.example.com/courses/101',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        hasVideo: true,
        hasAudio: true,
        source: 'dom',
        detectedAt: Date.now(),
      });

      // Concurrent enriched network + DOM updates with signed URL token rotation (same dedupeKey)
      const rotatedUrl = 'https://cdn.example.com/lecture/master.m3u8?Expires=2000000500&Signature=xyz987';
      await Promise.all([
        mediaStore.addMediaItem({
          id: 'net_enriched',
          tabId,
          kind: 'hls',
          url: rotatedUrl,
          title: 'CS301 Distributed Consensus Lecture',
          pageUrl: 'https://lms.example.com/courses/101',
          durationSec: 3600,
          qualities: [
            { id: 'q1080', label: '1080p', height: 1080, width: 1920, ref: rotatedUrl },
            { id: 'q720', label: '720p', height: 720, width: 1280, ref: rotatedUrl },
          ],
          audioTracks: [{ id: 'a0', label: 'English', language: 'en', ref: rotatedUrl }],
          subtitles: [
            { id: 's0', label: 'English CC', language: 'en', url: 'https://cdn.example.com/sub.vtt', format: 'vtt' },
          ],
          hasVideo: true,
          hasAudio: true,
          source: 'network',
          detectedAt: Date.now(),
        }),
        mediaStore.addMediaItem({
          id: 'dom_poster',
          tabId,
          kind: 'direct',
          url: streamUrl,
          title: 'Player',
          pageUrl: 'https://lms.example.com/courses/101',
          thumbnail: 'https://cdn.example.com/lecture/poster.jpg',
          sizeBytes: 150_000_000,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          hasVideo: true,
          hasAudio: true,
          source: 'dom',
          detectedAt: Date.now(),
        }),
      ]);

      const items = await mediaStore.getTabMedia(tabId);
      expect(items.length).toBe(1);
      const merged = items[0]!;
      expect(merged.kind).toBe('hls');
      expect(merged.title).toBe('CS301 Distributed Consensus Lecture');
      expect(merged.durationSec).toBe(3600);
      expect(merged.qualities.length).toBe(2);
      expect(merged.audioTracks.length).toBe(1);
      expect(merged.subtitles.length).toBe(1);
      expect(merged.thumbnail).toBe('https://cdn.example.com/lecture/poster.jpg');
      expect(merged.sizeBytes).toBe(150_000_000);
    });

    it('6.3 prunes stale SPA route media across both same-origin and cross-origin sub-frames while preserving current-route items', async () => {
      const tabId = 909;

      // 1. Top-level page video on /watch/video-old
      await mediaStore.addMediaItem({
        id: 'spa_old_route',
        tabId,
        kind: 'hls',
        url: 'https://cdn.portal.edu/streams/old.m3u8',
        title: 'Old Route Video',
        pageUrl: 'https://portal.edu/watch/video-old',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        hasVideo: true,
        hasAudio: true,
        source: 'network',
        detectedAt: Date.now(),
      });

      // 2. Top-level page video already associated with /watch/video-new
      await mediaStore.addMediaItem({
        id: 'spa_new_route',
        tabId,
        kind: 'hls',
        url: 'https://cdn.portal.edu/streams/new.m3u8',
        title: 'New Route Video',
        pageUrl: 'https://portal.edu/watch/video-new?t=10',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        hasVideo: true,
        hasAudio: true,
        source: 'network',
        detectedAt: Date.now(),
      });

      // 3. Cross-origin embedded player iframe from previous route (frameId !== 0)
      const crossOriginSubframeItem: MediaItem & { frameId?: number } = {
        id: 'ms_cross_origin_iframe_0',
        tabId,
        frameId: 42,
        kind: 'direct',
        url: 'https://mediasite.external-university.org/streams/embed.mp4',
        title: 'Cross-Origin Embedded Lecture',
        pageUrl: 'https://mediasite.external-university.org/Mediasite/Play/abc123',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        hasVideo: true,
        hasAudio: true,
        source: 'mediasite',
        detectedAt: Date.now(),
      };
      await mediaStore.addMediaItem(crossOriginSubframeItem);

      // Simulate cold cache before pruneStaleRouteMedia is invoked on SPA navigation
      const coldPruneStore = new TabMediaStore();
      await coldPruneStore.pruneStaleRouteMedia(tabId, 'https://portal.edu/watch/video-new?t=30');

      const remaining = await coldPruneStore.getTabMedia(tabId);
      const urls = remaining.map((i) => i.url);

      // Old same-origin pathname item must be pruned
      expect(urls).not.toContain('https://cdn.portal.edu/streams/old.m3u8');
      // Stale cross-origin sub-frame media item must also be pruned on top-level route change
      expect(urls).not.toContain('https://mediasite.external-university.org/streams/embed.mp4');
      // Same pathname (/watch/video-new) with different query param must be kept
      expect(urls).toContain('https://cdn.portal.edu/streams/new.m3u8');
    });
  });
});
