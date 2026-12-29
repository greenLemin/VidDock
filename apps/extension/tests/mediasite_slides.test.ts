import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTask, NativeDownloadRequest } from '@viddock/shared';
import { emptyProgress } from '@viddock/shared';
import { collectCookiesForRequest, requestUrlsForDownload } from '../src/background/cookies.ts';
import { mediaStore } from '../src/background/media_store.ts';
import type { NativeClient } from '../src/background/native_client.ts';
import { MediaSniffer } from '../src/background/sniffer.ts';
import { sanitizeTerminalTaskForStorage, TaskCoordinator } from '../src/background/task_coordinator.ts';
import { setupChromeMock } from './mocks/chrome.ts';

describe('Mediasite timed image slides: sniffer, cookies, redaction, and coordinator', () => {
  beforeEach(() => {
    setupChromeMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retains provisional DOM slide decks with empty Streams and merges them with subsequent Mediasite streams', async () => {
    const sniffer = new MediaSniffer();
    const tabId = 41;
    const pageUrl = 'https://uni.edu/Mediasite/Play/11111111111111111111111111111111';
    await mediaStore.clearTabMedia(tabId);

    // 1. Provisional DOM slide report arrives before any media stream
    await sniffer.handleContentReport(
      tabId,
      {
        type: 'mediasiteOptions',
        pageUrl,
        payload: {
          Presentation: {
            Title: 'Algorithms Lecture',
            Streams: [],
            Slides: [
              { index: 0, timeMs: 0, thumbnailUrl: 'https://slides.uni.edu/s0.jpg' },
              { index: 1, timeMs: 15000, thumbnailUrl: 'https://slides.uni.edu/s1.jpg' },
            ],
          },
        },
      },
      { tab: { id: tabId, url: pageUrl } as chrome.tabs.Tab },
    );

    expect(await mediaStore.getTabMedia(tabId)).toHaveLength(0);

    // 2. Later Mediasite stream report arrives without slides
    await sniffer.handleContentReport(
      tabId,
      {
        type: 'mediasiteOptions',
        pageUrl,
        payload: {
          Presentation: {
            Id: '11111111111111111111111111111111',
            Title: 'Algorithms Lecture',
            Duration: 60000,
            Streams: [
              {
                StreamType: 0,
                VideoUrls: [{ Location: 'https://media.uni.edu/camera.mp4', MimeType: 'video/mp4' }],
              },
            ],
          },
        },
      },
      { tab: { id: tabId, url: pageUrl } as chrome.tabs.Tab },
    );

    const items = await mediaStore.getTabMedia(tabId);
    expect(items).toHaveLength(1);
    expect(items[0]?.slides).toHaveLength(2);
    expect(items[0]?.slides?.map((s) => s.thumbnailUrl)).toEqual([
      'https://slides.uni.edu/s0.jpg',
      'https://slides.uni.edu/s1.jpg',
    ]);
  });

  it('merges provisional DOM slide decks into late-loading network-sniffed streams on the same tab', async () => {
    const sniffer = new MediaSniffer();
    const tabId = 42;
    const pageUrl = 'https://uni.edu/Mediasite/Play/22222222222222222222222222222222';
    await mediaStore.clearTabMedia(tabId);

    chrome.tabs.get = vi.fn().mockResolvedValue({
      id: tabId,
      url: pageUrl,
      title: 'Operating Systems',
    }) as unknown as typeof chrome.tabs.get;

    // Provisional DOM slides arrive first
    await sniffer.handleContentReport(
      tabId,
      {
        type: 'mediasiteOptions',
        pageUrl,
        payload: {
          Presentation: {
            Title: 'Operating Systems',
            Streams: [],
            Slides: [
              { index: 0, timeMs: 0, thumbnailUrl: 'https://slides.uni.edu/os1.jpg' },
              { index: 1, timeMs: 30000, thumbnailUrl: 'https://slides.uni.edu/os2.jpg' },
            ],
          },
        },
      },
      { tab: { id: tabId, url: pageUrl } as chrome.tabs.Tab },
    );

    // Late-loading direct audio stream arrives via network headers
    await sniffer.onHeadersReceived({
      tabId,
      url: 'https://media.uni.edu/lecture_audio.m4a',
      responseHeaders: [
        { name: 'Content-Type', value: 'audio/mp4' },
        { name: 'Content-Length', value: '2097152' },
      ],
    } as unknown as chrome.webRequest.WebResponseHeadersDetails);

    await new Promise((r) => setTimeout(r, 30));

    const items = await mediaStore.getTabMedia(tabId);
    expect(items).toHaveLength(1);
    expect(items[0]?.url).toBe('https://media.uni.edu/lecture_audio.m4a');
    expect(items[0]?.slides?.map((s) => s.thumbnailUrl)).toEqual([
      'https://slides.uni.edu/os1.jpg',
      'https://slides.uni.edu/os2.jpg',
    ]);
  });

  it('preserves slidesOnly streams and attaches resolved template slides to presentation MediaItem records', async () => {
    const sniffer = new MediaSniffer();
    const tabId = 43;
    const pageUrl = 'https://uni.edu/Mediasite/Play/33333333333333333333333333333333';
    await mediaStore.clearTabMedia(tabId);

    await sniffer.handleContentReport(
      tabId,
      {
        type: 'mediasiteOptions',
        pageUrl,
        payload: {
          Presentation: {
            Id: '33333333333333333333333333333333',
            Title: 'Voiceover Slides Lecture',
            Duration: 45000,
            Streams: [
              {
                StreamType: 2,
                AudioUrls: [{ Location: 'https://media.uni.edu/voice.m4a', MimeType: 'audio/mp4' }],
              },
              {
                StreamType: 1,
                VideoUrls: [],
                SlideBaseUrl: 'https://cdn.uni.edu/slides/deck3',
                SlideImageFileNameTemplate: 'slide_{0:D4}.jpg',
                Slides: [
                  { Number: 1, Time: 0, Title: 'Welcome' },
                  { Number: 2, Time: 20000, Title: 'Deep Dive' },
                ],
              },
            ],
          },
        },
      },
      { tab: { id: tabId, url: pageUrl } as chrome.tabs.Tab },
    );

    const items = await mediaStore.getTabMedia(tabId);
    expect(items).toHaveLength(1);
    expect(items[0]?.hasVideo).toBe(false);
    expect(items[0]?.hasAudio).toBe(true);
    expect(items[0]?.slides).toEqual([
      {
        index: 0,
        title: 'Welcome',
        timeMs: 0,
        timeSec: 0,
        thumbnailUrl: 'https://cdn.uni.edu/slides/deck3/slide_0001.jpg',
      },
      {
        index: 1,
        title: 'Deep Dive',
        timeMs: 20000,
        timeSec: 20,
        thumbnailUrl: 'https://cdn.uni.edu/slides/deck3/slide_0002.jpg',
      },
    ]);
  });

  it('clears provisional slides when the tab navigates away', async () => {
    const sniffer = new MediaSniffer();
    const tabId = 44;
    await mediaStore.clearTabMedia(tabId);

    await sniffer.handleContentReport(
      tabId,
      {
        type: 'mediasiteOptions',
        pageUrl: 'https://uni.edu/Mediasite/Play/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        payload: {
          Presentation: {
            Title: 'Old Lecture',
            Streams: [],
            Slides: [{ index: 0, timeMs: 0, thumbnailUrl: 'https://slides.uni.edu/old.jpg' }],
          },
        },
      },
      { tab: { id: tabId } as chrome.tabs.Tab },
    );

    await sniffer.onTabUpdated(
      tabId,
      { status: 'loading', url: 'https://uni.edu/Mediasite/Play/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      { id: tabId, url: 'https://uni.edu/Mediasite/Play/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } as chrome.tabs.Tab,
    );

    await sniffer.handleContentReport(
      tabId,
      {
        type: 'mediasiteOptions',
        pageUrl: 'https://uni.edu/Mediasite/Play/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        payload: {
          Presentation: {
            Id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            Title: 'New Lecture',
            Streams: [{ VideoUrls: [{ Location: 'https://media.uni.edu/new.mp4', MimeType: 'video/mp4' }] }],
          },
        },
      },
      { tab: { id: tabId } as chrome.tabs.Tab },
    );

    const items = await mediaStore.getTabMedia(tabId);
    expect(items).toHaveLength(1);
    expect(items[0]?.slides).toBeUndefined();
  });

  it('collects per-origin cookies for slide image hosts and redacts slide URL credentials in terminal storage', async () => {
    const req: NativeDownloadRequest = {
      taskId: 'task_slides_sec',
      title: 'Secured Lecture',
      fileName: 'secured_lecture',
      container: 'mp4',
      tracks: [
        { type: 'direct', url: 'https://media.uni.edu/cam.mp4?token=secret_media' },
        {
          type: 'slides',
          label: 'Slides',
          slides: [
            { url: 'https://slides.uni.edu/s1.jpg?sig=secret1&slide=1', timeSec: 0 },
            { url: 'https://slides.uni.edu/s2.jpg?X-Amz-Signature=secret2&Expires=9999', timeSec: 10 },
          ],
        },
      ],
      slides: [{ url: 'https://slides.uni.edu/s3.jpg?auth=secret3', timeSec: 20 }],
      subtitles: [],
      subtitleMode: 'none',
      headers: {
        cookies: {
          'https://media.uni.edu': 'm=1',
          'https://slides.uni.edu': 's=2',
        },
      },
      options: { segmentConcurrency: 4, maxRetries: 2, retryBaseMs: 100 },
    };

    const urls = requestUrlsForDownload(req);
    expect(urls).toContain('https://media.uni.edu/cam.mp4?token=secret_media');
    expect(urls).toContain('https://slides.uni.edu/s1.jpg?sig=secret1&slide=1');
    expect(urls).toContain('https://slides.uni.edu/s3.jpg?auth=secret3');

    (chrome as unknown as { cookies: { getAll: ReturnType<typeof vi.fn> } }).cookies = {
      getAll: vi.fn(async ({ url }: { url: string }) => {
        if (url.startsWith('https://slides.uni.edu')) {
          return [{ name: 'SlideAuth', value: 'cookie_val', domain: 'slides.uni.edu', path: '/' }];
        }
        return [{ name: 'MediaAuth', value: 'media_val', domain: 'media.uni.edu', path: '/' }];
      }),
    };

    const cookieMap = await collectCookiesForRequest(urls, []);
    expect(cookieMap['https://media.uni.edu']).toBe('MediaAuth=media_val');
    expect(cookieMap['https://slides.uni.edu']).toBe('SlideAuth=cookie_val');

    const task: DownloadTask = {
      id: 'task_slides_sec',
      engine: 'native',
      kind: 'direct',
      title: 'Secured Lecture',
      sourceUrl: 'https://media.uni.edu/cam.mp4?token=secret_media',
      pageUrl: 'https://uni.edu/play?token=page_secret',
      state: 'completed',
      progress: emptyProgress(),
      request: req,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const sanitized = sanitizeTerminalTaskForStorage(task);
    expect(sanitized.request?.headers.cookies).toBeUndefined();
    const slideTrack = sanitized.request?.tracks.find((t) => t.type === 'slides');
    expect(slideTrack?.type).toBe('slides');
    if (slideTrack?.type === 'slides') {
      expect(slideTrack.slides[0]?.url).toBe('https://slides.uni.edu/s1.jpg?slide=1');
      expect(slideTrack.slides[1]?.url).toBe('https://slides.uni.edu/s2.jpg');
    }
    expect(sanitized.request?.slides?.[0]?.url).toBe('https://slides.uni.edu/s3.jpg');
  });

  it('routes direct media with timed slides through the native host with a slides NativeTrack', async () => {
    const sentRequests: unknown[] = [];
    const mockClient: NativeClient = {
      getStatus: () => ({ connected: true }),
      sendRequest: vi.fn(async (msg) => {
        sentRequests.push(msg);
        return { ok: true };
      }),
      onTaskUpdate: vi.fn(() => () => {}),
      onStatusChange: vi.fn(() => () => {}),
    } as unknown as NativeClient;

    const coordinator = new TaskCoordinator(mockClient);
    await mediaStore.clearTabMedia(45);
    await mediaStore.addMediaItem({
      id: 'ms_45_audio_slides',
      tabId: 45,
      kind: 'direct',
      url: 'https://media.uni.edu/narration.m4a',
      title: 'Voiceover Lecture',
      pageUrl: 'https://uni.edu/Mediasite/Play/44444444444444444444444444444444',
      durationSec: 60,
      qualities: [{ id: 'best', label: 'Best Quality', ref: 'https://media.uni.edu/narration.m4a' }],
      audioTracks: [],
      subtitles: [],
      source: 'mediasite',
      groupId: '44444444444444444444444444444444',
      trackLabel: 'Audio',
      hasVideo: false,
      hasAudio: true,
      detectedAt: Date.now(),
      slides: [
        { index: 0, timeMs: 0, timeSec: 0, thumbnailUrl: 'https://slides.uni.edu/v1.jpg', title: 'S1' },
        { index: 1, timeMs: 30000, timeSec: 30, thumbnailUrl: 'https://slides.uni.edu/v2.jpg', title: 'S2' },
      ],
    });

    await coordinator.startDownload({ itemId: 'ms_45_audio_slides', layout: 'side-by-side' });

    const startMsg = sentRequests.find((m): m is { type: 'download.start'; request: NativeDownloadRequest } =>
      Boolean(m && typeof m === 'object' && (m as { type?: string }).type === 'download.start'),
    );
    expect(startMsg).toBeDefined();
    expect(startMsg?.request.tracks).toHaveLength(2);
    expect(startMsg?.request.tracks[0]?.type).toBe('direct');
    expect(startMsg?.request.tracks[1]).toEqual({
      type: 'slides',
      label: 'Slides',
      slides: [
        { url: 'https://slides.uni.edu/v1.jpg', timeSec: 0, title: 'S1' },
        { url: 'https://slides.uni.edu/v2.jpg', timeSec: 30, title: 'S2' },
      ],
    });
  });
});
