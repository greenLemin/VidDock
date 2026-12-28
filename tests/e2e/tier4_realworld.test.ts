import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findBinary, probe } from '../../packages/native-host/src/ffmpeg.ts';
import { DownloadJob } from '../../packages/native-host/src/job.ts';
import { ensureFixtures } from '../helpers/fixtures.ts';
import { E2EMediaServer } from '../helpers/e2e_media_server.ts';
import { mediaStore } from '../../apps/extension/src/background/media_store.ts';
import { setupChromeMock } from '../../apps/extension/tests/mocks/chrome.ts';
import { parseHls, parsePlayerOptions, type MediaItem } from '@viddock/shared';

describe('Tier 4: Real-World Application Scenarios (Full End-to-End Workflows)', () => {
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
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-tier4-e2e-'));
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
  // Scenario 1: Complete HTML Video Webpage Capture Workflow
  // =========================================================================
  it('4.1 full web video capture workflow: detection -> store -> download -> lossless assembly -> probe', async () => {
    if (!ffprobe) return;
    const outDir = path.join(tmpRoot, 'rw_4_1');
    fs.mkdirSync(outDir, { recursive: true });

    // Step 1: Simulate user browsing to a video web page
    const pageUrl = `${server.url}/pages/direct_video.html`;
    const res = await fetch(pageUrl);
    expect(res.ok).toBe(true);
    const html = await res.text();
    expect(html).toContain('<video id="player"');

    // Step 2: Content script / Sniffer detects media and registers in MediaStore
    const mediaItem: MediaItem = {
      id: 'detected-video-1',
      tabId: 101,
      kind: 'direct',
      url: `${server.url}/sample.mp4`,
      title: 'Sample Web Video',
      pageUrl,
      qualities: [],
      audioTracks: [],
      subtitles: [],
      hasVideo: true,
      hasAudio: true,
      source: 'dom',
      detectedAt: Date.now(),
    };
    await mediaStore.addMediaItem(mediaItem);

    // Step 3: Verify MediaStore registration and popup listing
    const tabMedia = await mediaStore.getTabMedia(101);
    expect(tabMedia.length).toBe(1);
    expect(tabMedia[0]?.title).toBe('Sample Web Video');

    // Step 4: User clicks Download in popup, triggering native host DownloadJob
    const progressList: number[] = [];
    const job = new DownloadJob(
      {
        taskId: 'task-user-download-101',
        title: tabMedia[0]!.title,
        fileName: 'user_captured_video',
        outputDir: outDir,
        container: 'auto',
        tracks: [{ type: 'direct', url: tabMedia[0]!.url }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: defaultOpts,
      },
      {
        workRoot: path.join(outDir, 'work'),
        onUpdate: (info) => {
          progressList.push(info.progress.percent);
        },
      },
    );

    await job.run();
    expect(job.state).toBe('completed');
    expect(progressList.length).toBeGreaterThan(0);
    expect(progressList[progressList.length - 1]).toBe(100);

    // Step 5: Verify final assembled media file
    const outputPath = job.info.outputPath!;
    expect(fs.existsSync(outputPath)).toBe(true);
    const info = await probe(ffprobe, outputPath);
    expect(info.streams.some((s) => s.codec_type === 'video')).toBe(true);
    expect(info.streams.some((s) => s.codec_type === 'audio')).toBe(true);
  });

  // =========================================================================
  // Scenario 2: Complete Mediasite Lecture Workflow
  // =========================================================================
  it('4.2 complete Mediasite presentation workflow: metadata -> streams -> side-by-side assembly', async () => {
    if (!ffprobe) return;
    const outDir = path.join(tmpRoot, 'rw_4_2');
    fs.mkdirSync(outDir, { recursive: true });

    // Step 1: User visits Mediasite presentation page
    const pageUrl = `${server.url}/pages/mediasite_page.html`;
    const pageRes = await fetch(pageUrl);
    expect(pageRes.ok).toBe(true);

    // Step 2: Injected detector intercepts GetPlayerOptions
    const optRes = await fetch(`${server.url}/PlayerService.svc/json/GetPlayerOptions`);
    const optJson = await optRes.json();
    const presentation = parsePlayerOptions(optJson, server.url);
    expect(presentation).toBeDefined();
    expect(presentation?.streams.length).toBe(2);

    // Step 3: Register presentation media items in MediaStore
    await mediaStore.addMediaItem({
      id: 'mediasite-pres-1',
      tabId: 202,
      kind: 'direct',
      url: `${server.url}/PlayerService.svc/json/GetPlayerOptions`,
      title: presentation!.title,
      pageUrl,
      qualities: [],
      audioTracks: [],
      subtitles: [],
      hasVideo: true,
      hasAudio: true,
      source: 'mediasite',
      detectedAt: Date.now(),
    });

    // Step 4: Dispatch dual-stream download job with Side-by-Side layout
    const toLocalMediaUrl = (publicUrl: string): string => {
      const parsed = new URL(publicUrl);
      return `${server.url}${parsed.pathname}${parsed.search}`;
    };
    const job = new DownloadJob(
      {
        taskId: 'task-mediasite-lecture-202',
        title: presentation!.title,
        fileName: 'lecture_sbs_assembled',
        outputDir: outDir,
        container: 'mp4',
        layout: 'side-by-side',
        tracks: [
          { type: 'direct', url: toLocalMediaUrl(presentation!.streams[0]!.urls[0]!.url), label: 'Camera' },
          { type: 'direct', url: toLocalMediaUrl(presentation!.streams[1]!.urls[0]!.url), label: 'Screen' },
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

    // Step 5: Verify composite layout (1920x540 canvas)
    const info = await probe(ffprobe, job.info.outputPath!);
    const v = info.streams.find((s) => s.codec_type === 'video');
    expect(v?.width).toBe(1920);
    expect(v?.height).toBe(540);
  });

  // =========================================================================
  // Scenario 3: Multi-Quality Adaptive Streaming Capture
  // =========================================================================
  it('4.3 multi-quality adaptive streaming workflow: variant inspection -> high quality download -> lossless remux', async () => {
    if (!ffprobe) return;
    const outDir = path.join(tmpRoot, 'rw_4_3');
    fs.mkdirSync(outDir, { recursive: true });

    // Step 1: Fetch master playlist
    const masterRes = await fetch(`${server.url}/hls/master.m3u8`);
    const masterText = await masterRes.text();
    const parsed = parseHls(masterText, `${server.url}/hls/master.m3u8`);
    expect(parsed.type).toBe('master');

    if (parsed.type === 'master') {
      expect(parsed.variants.length).toBe(2);
      // Sort variants by bandwidth descending
      const sorted = [...parsed.variants].sort((a, b) => b.bandwidth - a.bandwidth);
      const highestVariant = sorted[0]!;

      // Step 2: Download highest quality variant
      const job = new DownloadJob(
        {
          taskId: 'task-adaptive-hls-303',
          title: 'Adaptive Stream Capture',
          fileName: 'adaptive_high_q',
          outputDir: outDir,
          container: 'mp4',
          tracks: [
            {
              type: 'hls',
              url: `${server.url}/hls/master.m3u8`,
              variantUrl: highestVariant.url,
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
      expect(v?.width).toBe(320);
      expect(v?.height).toBe(240);
    }
  });

  // =========================================================================
  // Scenario 4: Recovery from Simulated Extension Service Worker Restart
  // =========================================================================
  it('4.4 simulates background service worker suspension & rehydration without task state loss', async () => {
    const outDir = path.join(tmpRoot, 'rw_4_4');
    fs.mkdirSync(outDir, { recursive: true });

    // Step 1: Active download task is created and serialized to storage
    const taskRecord = {
      taskId: 'task-sw-restart-404',
      title: 'Persistent Task State',
      status: 'downloading',
      progress: 45,
      bytesDownloaded: 80000,
      timestamp: Date.now(),
    };
    await chrome.storage.local.set({ [`task:${taskRecord.taskId}`]: taskRecord });

    // Step 2: Simulate Service Worker termination (in-memory state wiped)
    await mediaStore.clearTabMedia(999);
    const mediaItems = await mediaStore.getTabMedia(999);
    expect(mediaItems.length).toBe(0);

    // Step 3: Service Worker restarts on browser event, rehydrates state from storage
    const stored = await chrome.storage.local.get(`task:${taskRecord.taskId}`);
    const restored = stored[`task:${taskRecord.taskId}`];
    expect(restored).toBeDefined();
    expect(restored.taskId).toBe('task-sw-restart-404');
    expect(restored.progress).toBe(45);

    // Step 4: Resume download to completion
    const job = new DownloadJob(
      {
        taskId: restored.taskId,
        title: restored.title,
        fileName: 'resumed_after_sw_restart',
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
    expect(fs.existsSync(job.info.outputPath!)).toBe(true);
  });

  // =========================================================================
  // Scenario 5: End-to-End DRM Protection & Non-Circumvention Workflow
  // =========================================================================
  it('4.5 end-to-end DRM protection flow: manifest sniffing -> non-circumvention detection -> graceful error notification', async () => {
    const outDir = path.join(tmpRoot, 'rw_4_5');
    fs.mkdirSync(outDir, { recursive: true });

    // Step 1: Network sniffer intercepts DRM stream manifest
    const drmManifestUrl = `${server.url}/drm/widevine.mpd`;
    const res = await fetch(drmManifestUrl);
    const xml = await res.text();
    expect(xml).toContain('ContentProtection');

    // Step 2: Media item registered with unsupportedReason
    await mediaStore.addMediaItem({
      id: 'drm-stream-505',
      tabId: 505,
      kind: 'dash',
      url: drmManifestUrl,
      title: 'Encrypted Commercial Video',
      pageUrl: `${server.url}/pages/direct_video.html`,
      qualities: [],
      audioTracks: [],
      subtitles: [],
      hasVideo: true,
      hasAudio: true,
      unsupportedReason: 'DRM Protected',
      source: 'network',
      detectedAt: Date.now(),
    });

    // Step 3: Native host receives job request and politely aborts with non-circumvention explanation
    const job = new DownloadJob(
      {
        taskId: 'task-drm-flow-505',
        title: 'Encrypted Commercial Video',
        fileName: 'drm_refused',
        outputDir: outDir,
        container: 'mp4',
        tracks: [{ type: 'dash', url: drmManifestUrl }],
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

  // =========================================================================
  // Scenario 6: Batch Multi-Select Download Workflow
  // =========================================================================
  it('4.6 batch multi-select workflow: multiple in-page videos -> batch queueing -> complete assembly', async () => {
    const outDir = path.join(tmpRoot, 'rw_4_6');
    fs.mkdirSync(outDir, { recursive: true });

    // Step 1: Page contains multiple video elements (lecture + 2 short clips)
    const items = [
      { id: 'batch-1', url: `${server.url}/sample.mp4`, title: 'Lecture Part 1' },
      { id: 'batch-2', url: `${server.url}/sample-small.mp4`, title: 'Supplement Clip A' },
      { id: 'batch-3', url: `${server.url}/mediasite/camera.mp4`, title: 'Lecture Part 2' },
    ];

    for (const item of items) {
      await mediaStore.addMediaItem({
        id: item.id,
        tabId: 606,
        kind: 'direct',
        url: item.url,
        title: item.title,
        pageUrl: `${server.url}/pages/direct_video.html`,
        qualities: [],
        audioTracks: [],
        subtitles: [],
        hasVideo: true,
        hasAudio: true,
        source: 'dom',
        detectedAt: Date.now(),
      });
    }

    const detected = await mediaStore.getTabMedia(606);
    expect(detected.length).toBe(3);

    // Step 2: User multi-selects all items and starts batch download
    const jobs = detected.map(
      (m, idx) =>
        new DownloadJob(
          {
            taskId: `task-batch-${idx}`,
            title: m.title,
            fileName: `batch_out_${idx}`,
            outputDir: outDir,
            container: 'auto',
            tracks: [{ type: 'direct', url: m.url }],
            subtitles: [],
            subtitleMode: 'none',
            headers: {},
            options: defaultOpts,
          },
          { workRoot: path.join(outDir, `work_${idx}`), onUpdate: () => {} },
        ),
    );

    await Promise.all(jobs.map((j) => j.run()));

    for (const j of jobs) {
      expect(j.state).toBe('completed');
      expect(fs.existsSync(j.info.outputPath!)).toBe(true);
    }
  });
});
