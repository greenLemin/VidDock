import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DomMediaReport,
  DownloadTask,
  MediaDetectedReport,
  MediaItem,
  NativeDownloadRequest,
} from '@viddock/shared';
import { DEFAULT_SETTINGS } from '@viddock/shared';
import { lifecycle, WATCHDOG_ALARM } from '../src/background/lifecycle.ts';
import { mediaStore } from '../src/background/media_store.ts';
import { NativeClient, nativeClient } from '../src/background/native_client.ts';
import { MediaSniffer } from '../src/background/sniffer.ts';
import { TaskCoordinator, taskCoordinator } from '../src/background/task_coordinator.ts';
import { createMockPort, setupChromeMock } from './mocks/chrome.ts';

describe('Lifecycle, Sniffer & TaskCoordinator Deep Unit Tests', () => {
  let mockEnv: ReturnType<typeof setupChromeMock>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockEnv = setupChromeMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('lifecycle.ts - Alarm Setup, Keepalive Heartbeat & SW Wake/Recovery', () => {
    it('initializes default settings, onboarding flag, and keeps the watchdog disarmed while idle', async () => {
      const alarmSpy = vi.spyOn(chrome.alarms, 'create');

      await lifecycle.onInstalled({ reason: 'install' as chrome.runtime.OnInstalledReason });

      const stored = await chrome.storage.local.get(['settings', 'hasSeenOnboarding']);
      expect(stored.settings).toEqual(DEFAULT_SETTINGS);
      expect(stored.hasSeenOnboarding).toBe(false);
      // Gated watchdog (task-7): an idle install must not schedule a perpetual 60 s wakeup.
      expect(alarmSpy).not.toHaveBeenCalled();
    });

    it('preserves existing settings and onboarding state on extension update', async () => {
      const customSettings = { ...DEFAULT_SETTINGS, maxSimultaneous: 6 };
      await chrome.storage.local.set({ settings: customSettings, hasSeenOnboarding: true });

      await lifecycle.onInstalled({ reason: 'update' as chrome.runtime.OnInstalledReason });

      const stored = await chrome.storage.local.get(['settings', 'hasSeenOnboarding']);
      expect(stored.settings).toEqual(customSettings);
      expect(stored.hasSeenOnboarding).toBe(true);
    });

    it('connects nativeClient and initializes taskCoordinator on SW startup', async () => {
      const connectSpy = vi.spyOn(nativeClient, 'connect').mockImplementation(() => {});
      const initSpy = vi.spyOn(taskCoordinator, 'init').mockResolvedValue();

      await lifecycle.onStartup();

      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(initSpy).toHaveBeenCalledTimes(1);
    });

    it('ignores unrelated alarms, resumes queued tasks when connected, and keeps pruning explicit', async () => {
      const initSpy = vi.spyOn(taskCoordinator, 'init').mockResolvedValue();
      const resumeSpy = vi.spyOn(taskCoordinator, 'resumeQueuedTasks').mockResolvedValue();

      // Unrelated alarm is ignored
      await lifecycle.onAlarm({ name: 'other-alarm', scheduledTime: Date.now() });
      expect(initSpy).not.toHaveBeenCalled();

      // Setup active & orphaned session tab media keys
      await chrome.storage.session.set({
        media_tab_1: [{ id: 'keep_1' }],
        media_tab_999: [{ id: 'orphan_999' }],
        other_session_key: 'keep_me',
      });

      vi.spyOn(taskCoordinator, 'getTasks').mockReturnValue([
        {
          id: 'task_interrupted',
          engine: 'native',
          kind: 'hls',
          title: 'Lecture',
          sourceUrl: 'https://example.com/master.m3u8',
          pageUrl: 'https://example.com',
          state: 'queued',
          interrupted: true,
          progress: {
            bytesDownloaded: 0,
            bytesPerSec: 0,
            segmentsDone: 0,
            segmentsTotal: 0,
            percent: 0,
            elapsedMs: 0,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ]);
      vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: true, version: '1.0.0' });

      await lifecycle.onAlarm({ name: 'viddock-watchdog', scheduledTime: Date.now() });

      expect(initSpy).toHaveBeenCalled();
      expect(resumeSpy).toHaveBeenCalled();

      const sessionAfter = await chrome.storage.session.get(null);
      // Round-2: orphan pruning is an install/startup repair, not a download-alarm side effect.
      expect(sessionAfter.media_tab_999).toBeDefined();

      await lifecycle.pruneOrphanedSessionMedia();
      const pruned = await chrome.storage.session.get(null);
      expect(pruned.media_tab_1).toBeDefined();
      expect(pruned.media_tab_999).toBeUndefined();
      expect(pruned.other_session_key).toBe('keep_me');
    });
  });

  describe('sniffer.ts - Content Reports, PageUrl Fallbacks, Manifest Fetching, Headers & DRM', () => {
    it('handles tab lifecycle events (loading clear, URL route prune, tab removal, tab activation)', async () => {
      const localSniffer = new MediaSniffer();
      const clearSpy = vi.spyOn(mediaStore, 'clearTabMedia').mockResolvedValue();
      const pruneSpy = vi.spyOn(mediaStore, 'pruneStaleRouteMedia').mockResolvedValue();
      const badgeSpy = vi.spyOn(mediaStore, 'updateTabBadge').mockResolvedValue();

      await localSniffer.onTabUpdated(0, { status: 'loading' }, {} as chrome.tabs.Tab);
      expect(clearSpy).not.toHaveBeenCalled();

      await localSniffer.onTabUpdated(1, { status: 'loading' }, {} as chrome.tabs.Tab);
      expect(clearSpy).toHaveBeenCalledWith(1);

      await localSniffer.onTabUpdated(1, { url: 'https://university.edu/new-route' }, {} as chrome.tabs.Tab);
      expect(pruneSpy).toHaveBeenCalledWith(1, 'https://university.edu/new-route');

      await localSniffer.onTabRemoved(1);
      expect(clearSpy).toHaveBeenCalledTimes(2);

      await localSniffer.onTabActivated({ tabId: 1, windowId: 1 });
      expect(badgeSpy).toHaveBeenCalledWith(1);
    });

    it('falls back to sender.tab.url when pageUrl is omitted in MEDIA_DETECTED and propagates DRM flags', async () => {
      const localSniffer = new MediaSniffer();
      await mediaStore.clearTabMedia(1);

      const report: MediaDetectedReport = {
        type: 'MEDIA_DETECTED',
        media: {
          url: 'https://cdn.example.com/protected/manifest.mpd',
          title: 'DRM Protected Stream',
          source: 'network_sniff',
          protocol: 'dash',
          drmDetected: true,
          width: 1920,
          height: 1080,
        },
      };

      const sender: chrome.runtime.MessageSender = {
        tab: {
          id: 1,
          index: 0,
          windowId: 1,
          highlighted: true,
          active: true,
          pinned: false,
          incognito: false,
          selected: true,
          discarded: false,
          autoDiscardable: true,
          groupId: -1,
          url: 'https://portal.university.edu/course/101',
          title: 'University Portal',
        },
      };

      await localSniffer.handleContentReport(1, report, sender);

      const items = await mediaStore.getTabMedia(1);
      expect(items.length).toBe(1);
      expect(items[0]?.pageUrl).toBe('https://portal.university.edu/course/101');
      expect(items[0]?.kind).toBe('dash');
      expect(items[0]?.source).toBe('network');
      expect(items[0]?.unsupportedReason).toBe('DRM-protected stream (EME / Widevine / PlayReady)');
    });

    it('propagates DRM and blob unsupportedReasons and resolves tab title in handleDomReport', async () => {
      const localSniffer = new MediaSniffer();
      await mediaStore.clearTabMedia(1);

      const domReport: DomMediaReport = {
        type: 'domMedia',
        pageTitle: 'Web Video',
        pageUrl: 'https://university.edu/watch/lecture-5',
        media: [
          {
            url: 'https://cdn.university.edu/drm_video.mp4',
            kind: 'video',
            width: 1280,
            height: 720,
            drmDetected: true,
          },
          {
            url: 'blob:https://university.edu/9999-8888',
            kind: 'video',
            blob: true,
          },
        ],
      };

      // Omit sender.tab.title so handleDomReport falls back to chrome.tabs.get(1) -> 'CS101 Lecture 03'
      await localSniffer.handleContentReport(1, domReport, { frameId: 0 });

      const items = await mediaStore.getTabMedia(1);
      expect(items.length).toBe(2);

      const drmItem = items.find((i) => i.url.includes('drm_video.mp4'));
      expect(drmItem?.title).toBe('CS101 Lecture 03');
      expect(drmItem?.qualities[0]?.label).toBe('720p');
      expect(drmItem?.unsupportedReason).toBe('DRM-protected stream (EME / Widevine / PlayReady)');

      const blobItem = items.find((i) => i.url.startsWith('blob:'));
      expect(blobItem?.unsupportedReason).toBe('In-memory blob stream (intercepted manifests preferred)');
    });

    it('fetches and parses HLS, DASH, Smooth Streaming, and Mediasite manifests and captures MIME headers', async () => {
      const localSniffer = new MediaSniffer();
      await mediaStore.clearTabMedia(1);

      const hlsMaster = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p.m3u8`;

      const dashMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1M30S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v1080" bandwidth="4500000" width="1920" height="1080">
        <BaseURL>video_1080.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

      const mediasitePayload = {
        d: {
          Presentation: {
            Id: 'pres_99',
            Title: 'Algorithms Lecture',
            Duration: 1800000,
            Streams: [
              {
                StreamType: 0,
                VideoUrls: [
                  {
                    MediaType: 'SS',
                    Location: 'https://ms.edu/smooth/video.ism/manifest',
                  },
                ],
              },
            ],
            TranscriptUrl: 'https://ms.edu/captions/en.vtt',
          },
        },
      };

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('.m3u8') || url.includes('format=m3u8-aapl')) {
          return new Response(hlsMaster, { status: 200 });
        }
        if (url.includes('.mpd') || url.includes('dash-stream')) {
          return new Response(dashMpd, { status: 200 });
        }
        if (url.includes('GetPlayerOptions')) {
          return new Response(JSON.stringify(mediasitePayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('Not found', { status: 404 });
      });
      vi.stubGlobal('fetch', fetchMock);

      // 1. Smooth streaming via onBeforeRequest -> derives HLS and parses qualities
      localSniffer.onBeforeRequest({
        tabId: 1,
        url: 'https://cdn.example.com/lecture.ism/manifest',
      } as chrome.webRequest.WebRequestBodyDetails);

      // 2. Extensionless DASH stream detected via Content-Type header in onHeadersReceived
      localSniffer.onHeadersReceived({
        tabId: 1,
        url: 'https://cdn.example.com/live/dash-stream',
        responseHeaders: [
          { name: 'Content-Type', value: 'application/dash+xml; charset=utf-8' },
          { name: 'Content-Length', value: '2048' },
        ],
      } as chrome.webRequest.WebResponseHeadersDetails);

      // 3. Mediasite GetPlayerOptions endpoint via onBeforeRequest
      localSniffer.onBeforeRequest({
        tabId: 1,
        url: 'https://ms.edu/Mediasite/PlayerService.svc/json/GetPlayerOptions',
      } as chrome.webRequest.WebRequestBodyDetails);

      await new Promise((r) => setTimeout(r, 80));

      const items = await mediaStore.getTabMedia(1);
      const smoothDerived = items.find((i) => i.url.includes('lecture.ism/manifest(format=m3u8-aapl)'));
      expect(smoothDerived).toBeDefined();
      expect(smoothDerived?.kind).toBe('hls');
      expect(smoothDerived?.qualities.length).toBe(2);

      const dashItem = items.find((i) => i.url === 'https://cdn.example.com/live/dash-stream');
      expect(dashItem).toBeDefined();
      expect(dashItem?.kind).toBe('dash');
      expect(dashItem?.mimeType).toBe('application/dash+xml');
      expect(dashItem?.sizeBytes).toBe(2048);
      expect(dashItem?.qualities[0]?.height).toBe(1080);

      const msItem = items.find((i) => i.source === 'mediasite');
      expect(msItem).toBeDefined();
      expect(msItem?.groupId).toBe('pres_99');
    });
  });

  describe('task_coordinator.ts - Progress NaN/Negative Guards, Broadcasts, Routing, Cancel & Retry', () => {
    it('applies Chrome DownloadDeltas without fabricating byte counts and completes cleanly', async () => {
      const client = new NativeClient();
      const coordinator = new TaskCoordinator(client);
      await coordinator.init();

      await mediaStore.clearTabMedia(1);
      await mediaStore.addMediaItem({
        id: 'direct_item_1',
        tabId: 1,
        kind: 'direct',
        url: 'https://cdn.example.com/lecture.webm',
        title: 'WebM Lecture',
        pageUrl: 'https://university.edu/watch',
        mimeType: 'video/webm',
        qualities: [{ id: 'orig', label: '1080p', ref: 'https://cdn.example.com/lecture.webm' }],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: Date.now(),
      });

      const { taskId } = await coordinator.startDownload({ itemId: 'direct_item_1' });
      const task = coordinator.getTask(taskId)!;
      expect(task.engine).toBe('chrome');
      expect(task.chromeDownloadId).toBe(101);

      // Deltas carry state/totalBytes, never bytesReceived. Bytes must come from downloads.search.
      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'in_progress', previous: 'in_progress' },
        totalBytes: { current: 10000, previous: 0 },
      });

      const active = coordinator.getTask(taskId)!;
      expect(active.state).toBe('downloading');
      expect(active.progress.totalBytes).toBe(10000);
      expect(active.progress.bytesDownloaded).toBe(0);
      expect(active.progress.percent).toBe(0);

      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'in_progress' },
        filename: { current: '/downloads/WebM Lecture.webm', previous: '' },
      });

      const completed = coordinator.getTask(taskId)!;
      expect(completed.state).toBe('completed');
      expect(completed.progress.percent).toBe(100);
      expect(completed.progress.bytesDownloaded).toBe(10000);
      expect(completed.progress.bytesPerSec).toBe(0);
      expect(completed.progress.etaMs).toBeUndefined();
      expect(completed.outputPath).toBe('/downloads/WebM Lecture.webm');

      client.disconnect();
    });

    it('broadcasts media.detected and media.cleared to UI ports and removes broken ports', async () => {
      const client = new NativeClient();
      const coordinator = new TaskCoordinator(client);

      const healthyPort = createMockPort('viddock-ui');
      const brokenPort = createMockPort('viddock-ui');

      coordinator.registerUiPort(healthyPort as unknown as chrome.runtime.Port);
      coordinator.registerUiPort(brokenPort as unknown as chrome.runtime.Port);

      brokenPort.postMessage = () => {
        throw new Error('Port closed');
      };

      const sampleItem: MediaItem = {
        id: 'bcast_item_1',
        tabId: 7,
        kind: 'hls',
        url: 'https://cdn.example.com/master.m3u8',
        title: 'Broadcast Test',
        pageUrl: 'https://example.com',
        qualities: [],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: Date.now(),
      };

      coordinator.broadcastMediaUpdate(7, sampleItem);
      coordinator.broadcastMediaClear(7);

      const sent = healthyPort.messagesSent as unknown as { type: string; tabId?: number; item?: MediaItem }[];
      await vi.waitFor(() => {
        expect(sent.some((m) => m.type === 'snapshot')).toBe(true);
      });
      expect(sent.some((m) => m.type === 'media.detected' && m.tabId === 7 && m.item?.id === 'bcast_item_1')).toBe(
        true,
      );
      expect(sent.some((m) => m.type === 'media.cleared' && m.tabId === 7)).toBe(true);

      client.disconnect();
    });

    it('routes HLS/audio-only/directViaChrome=false to native host and supports cancel & retry across both engines', async () => {
      const client = new NativeClient();
      const sendReqSpy = vi.spyOn(client, 'sendRequest').mockResolvedValue({});
      const coordinator = new TaskCoordinator(client);
      await coordinator.init();

      await mediaStore.clearTabMedia(1);
      await mediaStore.addMediaItem({
        id: 'hls_item_1',
        tabId: 1,
        kind: 'hls',
        url: 'https://cdn.example.com/stream.m3u8',
        title: 'HLS Seminar',
        pageUrl: 'https://university.edu/seminar',
        qualities: [{ id: 'q1080', label: '1080p', ref: 'https://cdn.example.com/1080p.m3u8' }],
        audioTracks: [{ id: 'a_en', label: 'English', language: 'en', ref: 'https://cdn.example.com/audio_en.m3u8' }],
        subtitles: [
          { id: 's_en', label: 'English CC', language: 'en', url: 'https://cdn.example.com/en.vtt', format: 'vtt' },
        ],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: Date.now(),
      });

      await mediaStore.addMediaItem({
        id: 'direct_item_2',
        tabId: 1,
        kind: 'direct',
        url: 'https://cdn.example.com/clip.mp4',
        title: 'Direct Clip',
        pageUrl: 'https://university.edu/clip',
        qualities: [{ id: 'orig', label: 'Original', ref: 'https://cdn.example.com/clip.mp4' }],
        audioTracks: [],
        subtitles: [],
        source: 'network',
        hasVideo: true,
        hasAudio: true,
        detectedAt: Date.now(),
      });

      // 1. HLS routes to native companion with per-origin cookies & referer
      const { taskId: nativeTaskId } = await coordinator.startDownload({
        itemId: 'hls_item_1',
        qualityId: 'q1080',
        audioId: 'a_en',
      });
      const nativeTask = coordinator.getTask(nativeTaskId)!;
      expect(nativeTask.engine).toBe('native');
      expect(nativeTask.request?.headers.cookie).toBeUndefined();
      // The in-memory task retains credentials; persisted/getTasks copies are scrubbed.
      expect(nativeTask.request?.headers.cookies?.['https://cdn.example.com']).toContain('session_auth=token_xyz_123');

      const startCall = sendReqSpy.mock.calls.find(
        ([request]) => (request as { type?: string }).type === 'download.start',
      );
      const sentRequest = (startCall?.[0] as { request?: NativeDownloadRequest } | undefined)?.request;
      expect(sentRequest?.headers.cookie).toBeUndefined();
      expect(sentRequest?.headers.cookies?.['https://cdn.example.com']).toContain('session_auth=token_xyz_123');
      expect(sentRequest?.tracks[0]?.type).toBe('hls');
      expect(sendReqSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'download.start' }));

      // 2. Cancel native task -> sends download.cancel and transitions to cancelled
      await coordinator.handleTaskAction(nativeTaskId, 'cancel');
      expect(coordinator.getTask(nativeTaskId)?.state).toBe('cancelled');
      expect(sendReqSpy).toHaveBeenCalledWith({ type: 'download.cancel', taskId: nativeTaskId });

      // 3. Retry native task -> resets state to queued and re-sends download.start
      await coordinator.handleTaskAction(nativeTaskId, 'retry');
      expect(coordinator.getTask(nativeTaskId)?.state).toBe('queued');

      // 4. Direct media with directViaChrome = true routes to chrome.downloads
      const chromeCancelSpy = vi.spyOn(mockEnv.mockChrome.downloads, 'cancel').mockResolvedValue();
      const chromeDownloadSpy = vi.spyOn(mockEnv.mockChrome.downloads, 'download').mockResolvedValue(202);

      const { taskId: chromeTaskId } = await coordinator.startDownload({ itemId: 'direct_item_2' });
      expect(coordinator.getTask(chromeTaskId)?.engine).toBe('chrome');
      expect(chromeDownloadSpy).toHaveBeenCalledTimes(1);

      // Cancel Chrome download task
      await coordinator.handleTaskAction(chromeTaskId, 'cancel');
      expect(coordinator.getTask(chromeTaskId)?.state).toBe('cancelled');
      expect(chromeCancelSpy).toHaveBeenCalledWith(202);

      // Retry Chrome download task
      chromeDownloadSpy.mockResolvedValueOnce(303);
      await coordinator.handleTaskAction(chromeTaskId, 'retry');
      expect(coordinator.getTask(chromeTaskId)?.state).toBe('downloading');
      expect(coordinator.getTask(chromeTaskId)?.chromeDownloadId).toBe(303);

      // 5. Direct media with directViaChrome = false routes to native host
      await coordinator.setSettings({ directViaChrome: false });
      const { taskId: directNativeId } = await coordinator.startDownload({ itemId: 'direct_item_2' });
      expect(coordinator.getTask(directNativeId)?.engine).toBe('native');

      client.disconnect();
    });

    it('does not re-submit a normal queued native task on WATCHDOG_ALARM and preserves runId for host promotion', async () => {
      await taskCoordinator.init();
      const internals = taskCoordinator as unknown as {
        tasks: Map<string, DownloadTask>;
        nativeConnected: boolean;
      };
      const prevConnected = internals.nativeConnected;
      const prevTasks = new Map(internals.tasks);
      const now = Date.now();

      const makeRequest = (taskId: string, runId: string): NativeDownloadRequest => ({
        taskId,
        runId,
        title: `Task ${taskId}`,
        fileName: `${taskId}.mp4`,
        container: 'mp4',
        tracks: [{ type: 'hls', url: `https://cdn.example.com/${taskId}.m3u8` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 1000 },
      });

      const activeTask: DownloadTask = {
        id: 'active_native_1',
        runId: 'run-active',
        engine: 'native',
        kind: 'hls',
        title: 'Active Lecture',
        sourceUrl: 'https://cdn.example.com/active_native_1.m3u8',
        pageUrl: 'https://university.edu/watch',
        state: 'downloading',
        interrupted: false,
        request: makeRequest('active_native_1', 'run-active'),
        progress: {
          bytesDownloaded: 2048,
          bytesPerSec: 1024,
          segmentsDone: 2,
          segmentsTotal: 10,
          percent: 20,
          elapsedMs: 2000,
        },
        createdAt: now - 5000,
        updatedAt: now - 1000,
      };

      const queuedTask: DownloadTask = {
        id: 'queued_native_1',
        runId: 'run-1',
        engine: 'native',
        kind: 'hls',
        title: 'Queued Lecture',
        sourceUrl: 'https://cdn.example.com/queued_native_1.m3u8',
        pageUrl: 'https://university.edu/watch',
        state: 'queued',
        interrupted: false,
        request: makeRequest('queued_native_1', 'run-1'),
        progress: {
          bytesDownloaded: 0,
          bytesPerSec: 0,
          segmentsDone: 0,
          segmentsTotal: 0,
          percent: 0,
          elapsedMs: 0,
        },
        createdAt: now - 4000,
        updatedAt: now - 4000,
      };

      try {
        internals.tasks.clear();
        internals.tasks.set(activeTask.id, activeTask);
        internals.tasks.set(queuedTask.id, queuedTask);
        internals.nativeConnected = true;

        vi.spyOn(nativeClient, 'getStatus').mockReturnValue({ connected: true, version: '1.0.0' });
        const sendReqSpy = vi.spyOn(nativeClient, 'sendRequest').mockResolvedValue({});

        await lifecycle.onAlarm({ name: WATCHDOG_ALARM, scheduledTime: Date.now() });

        taskCoordinator.handleNativeTaskUpdate({
          id: 'queued_native_1',
          runId: 'run-1',
          title: 'Queued Lecture',
          state: 'downloading',
          progress: {
            bytesDownloaded: 1024,
            bytesPerSec: 512,
            segmentsDone: 1,
            segmentsTotal: 10,
            percent: 10,
            elapsedMs: 1000,
          },
          createdAt: now - 4000,
          updatedAt: Date.now(),
        });

        const startCalls = sendReqSpy.mock.calls.filter(
          ([req]) => (req as { type?: string }).type === 'download.start',
        );
        expect(startCalls).toHaveLength(0);

        const promoted = taskCoordinator.getTask('queued_native_1');
        expect(promoted?.runId).toBe('run-1');
        expect(promoted?.state).toBe('downloading');
      } finally {
        internals.tasks.clear();
        for (const [id, task] of prevTasks.entries()) {
          internals.tasks.set(id, task);
        }
        internals.nativeConnected = prevConnected;
      }
    });

    it('aborts resumeQueuedTasks if a host promotion update arrives while attachCookies is in flight', async () => {
      const now = Date.now();
      const request: NativeDownloadRequest = {
        taskId: 'interrupted_queued_1',
        runId: 'run-1',
        title: 'Interrupted Lecture',
        fileName: 'interrupted_queued_1.mp4',
        container: 'mp4',
        tracks: [{ type: 'hls', url: 'https://cdn.example.com/interrupted.m3u8' }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 1000 },
      };

      await chrome.storage.local.set({
        tasks: {
          interrupted_queued_1: {
            id: 'interrupted_queued_1',
            runId: 'run-1',
            engine: 'native',
            kind: 'hls',
            title: 'Interrupted Lecture',
            sourceUrl: 'https://cdn.example.com/interrupted.m3u8',
            pageUrl: 'https://university.edu/watch',
            state: 'queued',
            interrupted: true,
            request,
            progress: {
              bytesDownloaded: 0,
              bytesPerSec: 0,
              segmentsDone: 0,
              segmentsTotal: 0,
              percent: 0,
              elapsedMs: 0,
            },
            createdAt: now - 5000,
            updatedAt: now - 5000,
          } satisfies DownloadTask,
        },
      });

      const client = new NativeClient();
      const sendReqSpy = vi.spyOn(client, 'sendRequest').mockResolvedValue({});
      const coordinator = new TaskCoordinator(client);
      await coordinator.init();
      (coordinator as unknown as { nativeConnected: boolean }).nativeConnected = true;

      const proto = Object.getPrototypeOf(coordinator) as {
        attachCookies: (req: NativeDownloadRequest) => Promise<void>;
      };
      const originalAttach = proto.attachCookies;
      let releaseCookies!: () => void;
      let markCookiesStarted!: () => void;
      const cookieGate = new Promise<void>((resolve) => {
        releaseCookies = resolve;
      });
      const cookiesStarted = new Promise<void>((resolve) => {
        markCookiesStarted = resolve;
      });

      const attachSpy = vi.spyOn(proto, 'attachCookies').mockImplementation(async (req: NativeDownloadRequest) => {
        markCookiesStarted();
        await cookieGate;
        return originalAttach.call(coordinator, req);
      });

      try {
        const resumePromise = coordinator.resumeQueuedTasks();
        await cookiesStarted;

        // Host promotes the task while attachCookies() is still pending.
        coordinator.handleNativeTaskUpdate({
          id: 'interrupted_queued_1',
          runId: 'run-1',
          title: 'Interrupted Lecture',
          state: 'downloading',
          progress: {
            bytesDownloaded: 2048,
            bytesPerSec: 1024,
            segmentsDone: 2,
            segmentsTotal: 10,
            percent: 20,
            elapsedMs: 1500,
          },
          createdAt: now - 5000,
          updatedAt: Date.now(),
        });

        releaseCookies();
        await resumePromise;

        const startCalls = sendReqSpy.mock.calls.filter(
          ([req]) => (req as { type?: string }).type === 'download.start',
        );
        expect(startCalls).toHaveLength(0);

        const task = coordinator.getTask('interrupted_queued_1');
        expect(task?.runId).toBe('run-1');
        expect(task?.state).toBe('downloading');
      } finally {
        attachSpy.mockRestore();
        client.disconnect();
      }
    });

    it('marks task pending in restartNativeTask so an immediate watchdog tick does not duplicate download.start', async () => {
      const now = Date.now();
      const request: NativeDownloadRequest = {
        taskId: 'restart_queued_1',
        runId: 'run-old',
        title: 'Restarted Lecture',
        fileName: 'restart_queued_1.mp4',
        container: 'mp4',
        tracks: [{ type: 'hls', url: 'https://cdn.example.com/restart.m3u8' }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: { segmentConcurrency: 4, maxRetries: 3, retryBaseMs: 1000 },
      };

      await chrome.storage.local.set({
        tasks: {
          restart_queued_1: {
            id: 'restart_queued_1',
            runId: 'run-old',
            engine: 'native',
            kind: 'hls',
            title: 'Restarted Lecture',
            sourceUrl: 'https://cdn.example.com/restart.m3u8',
            pageUrl: 'https://university.edu/watch',
            state: 'queued',
            interrupted: false,
            request,
            progress: {
              bytesDownloaded: 0,
              bytesPerSec: 0,
              segmentsDone: 0,
              segmentsTotal: 0,
              percent: 0,
              elapsedMs: 0,
            },
            createdAt: now - 5000,
            updatedAt: now - 5000,
          } satisfies DownloadTask,
        },
      });

      const client = new NativeClient();
      const sendReqSpy = vi.spyOn(client, 'sendRequest').mockResolvedValue({});
      const coordinator = new TaskCoordinator(client);
      await coordinator.init();

      const internals = coordinator as unknown as {
        nativeConnected: boolean;
        nativeStartsPending: Set<string>;
        tasks: Map<string, DownloadTask>;
        restartNativeTask: (task: DownloadTask, generation: number) => Promise<void>;
      };
      internals.nativeConnected = true;

      const task = internals.tasks.get('restart_queued_1')!;
      await internals.restartNativeTask(task, 0);

      expect(internals.nativeStartsPending.has('restart_queued_1')).toBe(true);

      // Even if a watchdog tick runs immediately before host acknowledgment (and even if interrupted),
      // nativeStartsPending prevents any duplicate download.start submission.
      task.interrupted = true;
      await coordinator.resumeQueuedTasks();

      const startCalls = sendReqSpy.mock.calls.filter(([req]) => (req as { type?: string }).type === 'download.start');
      expect(startCalls).toHaveLength(1);

      client.disconnect();
    });
  });
});
