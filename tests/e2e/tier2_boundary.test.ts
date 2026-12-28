import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DownloadJob } from '../../packages/native-host/src/job.ts';
import { ensureFixtures } from '../helpers/fixtures.ts';
import { E2EMediaServer } from '../helpers/e2e_media_server.ts';
import { sanitizeFilename } from '@viddock/shared';

describe('Tier 2: Boundary & Corner Cases (Adversarial Network & Media Handling)', () => {
  let fixtureDir: string;
  let server: E2EMediaServer;
  let tmpRoot: string;

  const defaultOpts = {
    segmentConcurrency: 2,
    maxRetries: 2,
    retryBaseMs: 15,
    segmentToleranceRate: 0.05,
  };

  beforeAll(async () => {
    process.env.VIDDOCK_ALLOWED_ROOT = os.tmpdir();
    fixtureDir = await ensureFixtures();
    server = new E2EMediaServer(fixtureDir);
    await server.start();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-tier2-e2e-'));
  });

  afterAll(async () => {
    await server.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    server.reset();
  });

  // =========================================================================
  // 1. Network Disconnections & Socket Drops
  // =========================================================================
  describe('1. Network Disconnections & Socket Drops', () => {
    it('1.1 fails gracefully with NETWORK error when persistent connection reset occurs', async () => {
      const outDir = path.join(tmpRoot, 'net_1_1');
      fs.mkdirSync(outDir, { recursive: true });

      // Persistent socket reset on sample.mp4
      server.rules.push({
        match: /sample\.mp4/,
        truncateAfter: 1024,
      });

      const job = new DownloadJob(
        {
          taskId: 'task-net-reset',
          title: 'Persistent Socket Reset',
          fileName: 'net_reset',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/sample.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: { ...defaultOpts, maxRetries: 1, retryBaseMs: 10 },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('NETWORK');
    });

    it('1.2 recovers from transient socket drops when maxRetries permits recovery', async () => {
      const outDir = path.join(tmpRoot, 'net_1_2');
      fs.mkdirSync(outDir, { recursive: true });

      // Fail first attempt only, then recover
      server.rules.push({
        match: /seg001\.ts/,
        failCount: 1,
        truncateAfter: 512,
      });

      const job = new DownloadJob(
        {
          taskId: 'task-net-recover',
          title: 'Transient Socket Recovery',
          fileName: 'net_recover',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: { ...defaultOpts, maxRetries: 3, retryBaseMs: 10 },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(fs.existsSync(job.info.outputPath!)).toBe(true);
    });
  });

  // =========================================================================
  // 2. 401 / 403 Authentication & Authorization Barriers
  // =========================================================================
  describe('2. 401 / 403 Authentication & Authorization Errors', () => {
    it('2.1 immediately aborts with HTTP_401 when required cookie is missing', async () => {
      const outDir = path.join(tmpRoot, 'auth_2_1');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-auth-401',
          title: 'Missing Cookie 401',
          fileName: 'auth_401',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/errors/401-cookie.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('HTTP_401');
      expect(job.info.error).toContain('401');
    });

    it('2.2 succeeds when correct authorization cookie is supplied in request headers', async () => {
      const outDir = path.join(tmpRoot, 'auth_2_2');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /errors\/401-cookie\.mp4/,
        requireCookie: 'auth_session=allowed_user_123',
      });

      const job = new DownloadJob(
        {
          taskId: 'task-auth-cookie-pass',
          title: 'Valid Cookie Auth',
          fileName: 'auth_cookie_pass',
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

      await job.run();
      expect(job.state).toBe('completed');
      expect(fs.existsSync(job.info.outputPath!)).toBe(true);
    });

    it('2.3 immediately aborts with HTTP_403 when resource is forbidden', async () => {
      const outDir = path.join(tmpRoot, 'auth_2_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-auth-403',
          title: 'Forbidden 403',
          fileName: 'auth_403',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'direct', url: `${server.url}/errors/403-forbidden.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('HTTP_403');
    });
  });

  // =========================================================================
  // 3. Missing Segments & Fault Tolerance Thresholds
  // =========================================================================
  describe('3. Missing Segment Tolerance & Rejection Limits', () => {
    it('3.1 succeeds with warning when missing segments are within segmentToleranceRate (1/50 = 2% <= 5%)', async () => {
      const outDir = path.join(tmpRoot, 'seg_3_1');
      fs.mkdirSync(outDir, { recursive: true });

      // Build 50-segment synthetic playlist where seg010 is missing (404)
      const streamDir = path.join(fixtureDir, 'stream50-tier2');
      fs.mkdirSync(streamDir, { recursive: true });
      const segSource = path.join(fixtureDir, 'hls/v120/seg000.ts');
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0'];
      for (let i = 0; i < 50; i++) {
        const segName = `seg${String(i).padStart(3, '0')}.ts`;
        lines.push('#EXTINF:2.0,', segName);
        if (i !== 10) {
          fs.copyFileSync(segSource, path.join(streamDir, segName));
        }
      }
      lines.push('#EXT-X-ENDLIST', '');
      fs.writeFileSync(path.join(streamDir, 'index.m3u8'), lines.join('\n'));

      const job = new DownloadJob(
        {
          taskId: 'task-tol-within',
          title: 'Tolerance Within Limit',
          fileName: 'tol_within',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/stream50-tier2/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            ...defaultOpts,
            segmentToleranceRate: 0.05,
            maxRetries: 1,
            retryBaseMs: 5,
          },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(fs.existsSync(job.info.outputPath!)).toBe(true);
      expect(job.info.warnings).toBeDefined();
      expect(job.info.warnings?.some((w) => w.includes('Missing'))).toBe(true);
    });

    it('3.2 fails with SEGMENT_MISSING when missing segments exceed tolerance rate (5/50 = 10% > 5%)', async () => {
      const outDir = path.join(tmpRoot, 'seg_3_2');
      fs.mkdirSync(outDir, { recursive: true });

      // Build 50-segment playlist where 5 segments are missing (10% missing)
      const streamDir = path.join(fixtureDir, 'stream50-fail-tier2');
      fs.mkdirSync(streamDir, { recursive: true });
      const segSource = path.join(fixtureDir, 'hls/v120/seg000.ts');
      const missingIndices = new Set([5, 10, 15, 20, 25]);
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0'];
      for (let i = 0; i < 50; i++) {
        const segName = `seg${String(i).padStart(3, '0')}.ts`;
        lines.push('#EXTINF:2.0,', segName);
        if (!missingIndices.has(i)) {
          fs.copyFileSync(segSource, path.join(streamDir, segName));
        }
      }
      lines.push('#EXT-X-ENDLIST', '');
      fs.writeFileSync(path.join(streamDir, 'index.m3u8'), lines.join('\n'));

      const job = new DownloadJob(
        {
          taskId: 'task-tol-exceed',
          title: 'Tolerance Exceeded Limit',
          fileName: 'tol_exceeded',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/stream50-fail-tier2/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            ...defaultOpts,
            segmentToleranceRate: 0.05,
            maxRetries: 1,
            retryBaseMs: 5,
          },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('SEGMENT_MISSING');
      expect(job.info.error).toContain('tolerance');
    });

    it('3.3 fails immediately with SEGMENT_MISSING when initialization segment (init.mp4) is 404', async () => {
      const outDir = path.join(tmpRoot, 'seg_3_3');
      fs.mkdirSync(outDir, { recursive: true });

      // Invalidate init.mp4 by making it 404
      server.rules.push({
        match: /init\.mp4/,
        status: 404,
      });

      const job = new DownloadJob(
        {
          taskId: 'task-missing-init',
          title: 'Missing Init Segment',
          fileName: 'missing_init',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls-fmp4/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: { ...defaultOpts, maxRetries: 1, retryBaseMs: 5 },
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('SEGMENT_MISSING');
      expect(job.info.error).toContain('Initialization segment is missing');
    });
  });

  // =========================================================================
  // 4. Malformed Manifests & Syntactic Corruption
  // =========================================================================
  describe('4. Malformed Manifests & Syntactic Corruption', () => {
    it('4.1 rejects HLS manifest missing #EXTM3U header with BAD_PLAYLIST error', async () => {
      const outDir = path.join(tmpRoot, 'man_4_1');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-malformed-hls',
          title: 'Malformed HLS',
          fileName: 'malformed_hls',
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

    it('4.2 rejects DASH manifest with corrupted non-XML syntax with BAD_MANIFEST error', async () => {
      const outDir = path.join(tmpRoot, 'man_4_2');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-malformed-dash',
          title: 'Malformed DASH',
          fileName: 'malformed_dash',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/errors/malformed.mpd` }],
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

    it('4.3 rejects empty HLS master playlist with no variants with BAD_PLAYLIST error', async () => {
      const outDir = path.join(tmpRoot, 'man_4_3');
      fs.mkdirSync(outDir, { recursive: true });

      server.rules.push({
        match: /empty-master\.m3u8/,
        customBody: '#EXTM3U\n#EXT-X-VERSION:3\n',
      });

      const job = new DownloadJob(
        {
          taskId: 'task-empty-variants',
          title: 'Empty Variants HLS',
          fileName: 'empty_variants',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/empty-master.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('BAD_PLAYLIST');
    });
  });

  // =========================================================================
  // 5. Zero-Byte Files & Empty Stream Handling
  // =========================================================================
  describe('5. Zero-Byte Files & Empty Stream Handling', () => {
    it('5.1 rejects zero-byte direct media file with BAD_MEDIA error', async () => {
      const outDir = path.join(tmpRoot, 'zero_5_1');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-zero-mp4',
          title: 'Zero Byte MP4',
          fileName: 'zero_mp4',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'direct', url: `${server.url}/errors/zero-byte.mp4` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: defaultOpts,
        },
        { workRoot: path.join(outDir, 'work'), onUpdate: () => {} },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('BAD_MEDIA');
    });

    it('5.2 rejects zero-byte M3U8 manifest with BAD_PLAYLIST error', async () => {
      const outDir = path.join(tmpRoot, 'zero_5_2');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-zero-m3u8',
          title: 'Zero Byte M3U8',
          fileName: 'zero_m3u8',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/errors/zero-byte.m3u8` }],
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

    it('5.3 rejects zero-byte DASH manifest with BAD_MANIFEST error', async () => {
      const outDir = path.join(tmpRoot, 'zero_5_3');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-zero-mpd',
          title: 'Zero Byte MPD',
          fileName: 'zero_mpd',
          outputDir: outDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/errors/zero-byte.mpd` }],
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
  // 6. Unicode, Bidi & Path Traversal Sanitization
  // =========================================================================
  describe('6. Unicode, Bidirectional & Path Traversal Filenames', () => {
    it('6.1 preserves Arabic RTL unicode characters in sanitized filename', () => {
      const raw = 'فيديو_عالي_الجودة_2026';
      const clean = sanitizeFilename(raw);
      expect(clean).toContain('فيديو');
      expect(clean).not.toContain('/');
      expect(clean).not.toContain('\\');
    });

    it('6.2 preserves Japanese CJK characters in sanitized filename', () => {
      const raw = '日本語ビデオ_高画質テスト_1080p';
      const clean = sanitizeFilename(raw);
      expect(clean).toContain('日本語ビデオ');
    });

    it('6.3 preserves Hebrew RTL characters in sanitized filename', () => {
      const raw = 'וידאו_בדיקה_איכות_מירבית';
      const clean = sanitizeFilename(raw);
      expect(clean).toContain('וידאו');
    });

    it('6.4 preserves Emoji symbols without 4-byte surrogate pair truncation', () => {
      const raw = 'VidDock_Movie_🎬🍿_HDR';
      const clean = sanitizeFilename(raw);
      expect(clean).toContain('🎬');
      expect(clean).toContain('🍿');
    });

    it('6.5 strips directory traversal sequences (../../ and ..\\..\\)', () => {
      const posixTraversal = '../../../../etc/passwd';
      const cleanPosix = sanitizeFilename(posixTraversal);
      expect(cleanPosix).not.toContain('..');
      expect(cleanPosix).not.toContain('/');

      const winTraversal = '..\\..\\..\\Windows\\system32';
      const cleanWin = sanitizeFilename(winTraversal);
      expect(cleanWin).not.toContain('..');
      expect(cleanWin).not.toContain('\\');
    });

    it('6.6 completes direct media download with Arabic unicode filename on filesystem', async () => {
      const outDir = path.join(tmpRoot, 'uni_6_6');
      fs.mkdirSync(outDir, { recursive: true });

      const job = new DownloadJob(
        {
          taskId: 'task-uni-arabic',
          title: 'Arabic Video Title',
          fileName: 'فيديو_اختبار_عربي',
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
      expect(path.basename(job.info.outputPath!)).toContain('فيديو');
    });
  });
});
