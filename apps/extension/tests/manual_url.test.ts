import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BgRequest, MediaItem } from '@viddock/shared';
import { DEFAULT_SETTINGS } from '@viddock/shared';
import { handleRuntimeMessage } from '../src/background/index.ts';
import { deriveManualTitle, resolveManualMediaUrl } from '../src/background/manual_url.ts';
import { mediaStore } from '../src/background/media_store.ts';
import { taskCoordinator } from '../src/background/task_coordinator.ts';
import { DashboardController } from '../src/dashboard/index.ts';
import { PopupController } from '../src/popup/index.ts';

const SAMPLE_HLS_MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio_en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Spanish",LANGUAGE="es",DEFAULT=NO,URI="audio_es.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English CC",LANGUAGE="en",URI="en.vtt"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="subs"
1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="aud",SUBTITLES="subs"
720p.m3u8
`;

const SAMPLE_HLS_DRM = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay.example.com/key",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:6.0,
seg0.ts
#EXT-X-ENDLIST
`;

const SAMPLE_DASH_MPD = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT2M30S" type="static">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1080" bandwidth="4000000" width="1920" height="1080" codecs="avc1.640028">
        <BaseURL>video_1080.mp4</BaseURL>
      </Representation>
      <Representation id="v720" bandwidth="2000000" width="1280" height="720" codecs="avc1.64001f">
        <BaseURL>video_720.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2">
        <BaseURL>audio_en.m4a</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

const SAMPLE_DASH_DRM = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT1M" type="static">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720">
        <BaseURL>drm_video.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

function makeResponse(
  body: string,
  init: { status?: number; headers?: Record<string, string>; url?: string } = {},
): Response {
  const res = new Response(body, {
    status: init.status ?? 200,
    headers: init.headers,
  });
  if (init.url) {
    Object.defineProperty(res, 'url', { value: init.url });
  }
  return res;
}

describe('manual_url: deriveManualTitle & resolveManualMediaUrl', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('derives clean titles from stream URLs including generic manifest names', () => {
    expect(deriveManualTitle('https://cdn.example.com/lectures/cs101/master.m3u8')).toBe('cs101');
    expect(deriveManualTitle('https://cdn.example.com/media/Big%20Buck%20Bunny.mp4')).toBe('Big Buck Bunny');
    expect(deriveManualTitle('https://cdn.example.com/master.m3u8')).toBe('cdn.example.com - master');
  });

  it('resolves an HLS master playlist with qualities, audio tracks, subtitles, and credentials', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse(SAMPLE_HLS_MASTER, {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        url: 'https://cdn.example.com/lectures/week1/master.m3u8',
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const item = await resolveManualMediaUrl('https://cdn.example.com/lectures/week1/master.m3u8', 42);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.example.com/lectures/week1/master.m3u8',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(item.source).toBe('manual');
    expect(item.kind).toBe('hls');
    expect(item.title).toBe('week1');
    expect(item.qualities.map((q) => q.height)).toEqual([1080, 720]);
    expect(item.audioTracks).toHaveLength(2);
    expect(item.subtitles).toHaveLength(1);
  });

  it('resolves a DASH manifest with qualities, audio tracks, and duration', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      makeResponse(SAMPLE_DASH_MPD, {
        headers: { 'content-type': 'application/dash+xml' },
      }),
    ) as unknown as typeof fetch;

    const item = await resolveManualMediaUrl('https://cdn.example.com/vod/lecture.mpd', 7);
    expect(item.source).toBe('manual');
    expect(item.kind).toBe('dash');
    expect(item.durationSec).toBe(150);
    expect(item.qualities.map((q) => q.height)).toEqual([1080, 720]);
    expect(item.audioTracks).toHaveLength(1);
  });

  it('derives HLS for Smooth Streaming (.ism/manifest) URLs', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse(SAMPLE_HLS_MASTER, {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const item = await resolveManualMediaUrl('https://media.example.com/talk.ism/manifest', 9);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://media.example.com/talk.ism/manifest(format=m3u8-aapl)',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(item.kind).toBe('hls');
    expect(item.source).toBe('manual');
  });

  it('probes direct .mp4 URLs with HEAD and falls back to ranged GET when HEAD returns 405', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeResponse('', { status: 405 }))
      .mockResolvedValueOnce(
        makeResponse('x', {
          status: 206,
          headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-0/10485760' },
        }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const item = await resolveManualMediaUrl('https://cdn.example.com/clips/demo.mp4', 3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(item.kind).toBe('direct');
    expect(item.source).toBe('manual');
    expect(item.sizeBytes).toBe(10485760);
    expect(item.hasVideo).toBe(true);
  });

  it('auto-detects extensionless HLS, DASH, and direct URLs from response headers and manifest text', async () => {
    // 1. Extensionless direct MP4 via HEAD Content-Type
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      makeResponse('', {
        headers: { 'content-type': 'video/mp4', 'content-length': '2097152' },
      }),
    ) as unknown as typeof fetch;
    const directItem = await resolveManualMediaUrl('https://cdn.example.com/signed/asset?id=1', 5);
    expect(directItem.kind).toBe('direct');
    expect(directItem.sizeBytes).toBe(2097152);

    // 2. Extensionless HLS via HEAD returning text/plain -> GET body sniffing (#EXTM3U)
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(makeResponse('', { headers: { 'content-type': 'text/plain' } }))
      .mockResolvedValueOnce(
        makeResponse(SAMPLE_HLS_MASTER, { headers: { 'content-type': 'text/plain' } }),
      ) as unknown as typeof fetch;
    const hlsItem = await resolveManualMediaUrl('https://cdn.example.com/signed/stream?id=2', 5);
    expect(hlsItem.kind).toBe('hls');
    expect(hlsItem.qualities).toHaveLength(2);

    // 3. Extensionless DASH via HEAD returning application/dash+xml -> GET manifest
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(makeResponse('', { headers: { 'content-type': 'application/dash+xml' } }))
      .mockResolvedValueOnce(
        makeResponse(SAMPLE_DASH_MPD, { headers: { 'content-type': 'application/dash+xml' } }),
      ) as unknown as typeof fetch;
    const dashItem = await resolveManualMediaUrl('https://cdn.example.com/signed/stream?id=3', 5);
    expect(dashItem.kind).toBe('dash');
    expect(dashItem.qualities).toHaveLength(2);
  });

  it('rejects DRM-protected manifests, HTML pages, unreachable URLs, and non-HTTP schemes', async () => {
    await expect(resolveManualMediaUrl('javascript:alert(1)')).rejects.toThrow(/Unsupported URL scheme/i);
    await expect(resolveManualMediaUrl('file:///tmp/video.mp4')).rejects.toThrow(/Unsupported URL scheme/i);
    await expect(resolveManualMediaUrl('blob:https://example.com/abc')).rejects.toThrow(/Unsupported URL scheme/i);
    await expect(resolveManualMediaUrl('data:text/plain,hi')).rejects.toThrow(/Unsupported URL scheme/i);

    globalThis.fetch = vi.fn().mockResolvedValueOnce(makeResponse(SAMPLE_HLS_DRM)) as unknown as typeof fetch;
    await expect(resolveManualMediaUrl('https://cdn.example.com/drm.m3u8')).rejects.toThrow(/DRM/i);

    globalThis.fetch = vi.fn().mockResolvedValueOnce(makeResponse(SAMPLE_DASH_DRM)) as unknown as typeof fetch;
    await expect(resolveManualMediaUrl('https://cdn.example.com/drm.mpd')).rejects.toThrow(/DRM/i);

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        makeResponse('<html></html>', { headers: { 'content-type': 'text/html' } }),
      ) as unknown as typeof fetch;
    await expect(resolveManualMediaUrl('https://example.com/watch')).rejects.toThrow(/text\/html/i);

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(makeResponse('Not Found', { status: 404 })) as unknown as typeof fetch;
    await expect(resolveManualMediaUrl('https://cdn.example.com/missing.m3u8')).rejects.toThrow(/HTTP 404/i);
  });
});

describe('Background routing for resolveManualUrl & queueManualUrls', () => {
  const originalFetch = globalThis.fetch;
  const extensionSender = {
    id: 'viddock-id',
    url: 'chrome-extension://viddock-id/popup/index.html',
  } as chrome.runtime.MessageSender;
  const contentSender = {
    id: 'viddock-id',
    url: 'https://evil.example.com/page',
    tab: { id: 10 },
  } as chrome.runtime.MessageSender;

  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: 'viddock-id',
        getURL: vi.fn((p: string) => `chrome-extension://viddock-id/${p}`),
      },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 12, url: 'https://example.com', title: 'Example' }]),
      },
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        },
        local: {
          get: vi.fn().mockResolvedValue({ settings: DEFAULT_SETTINGS }),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      action: {
        setBadgeText: vi.fn().mockResolvedValue(undefined),
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
      },
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function sendMsg(req: BgRequest, sender = extensionSender): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    return new Promise((resolve) => {
      handleRuntimeMessage(req, sender, (res) => resolve(res as { ok: boolean; data?: unknown; error?: string }));
    });
  }

  it('rejects resolveManualUrl and queueManualUrls from untrusted content scripts', async () => {
    const r1 = await sendMsg({ type: 'resolveManualUrl', url: 'https://cdn.example.com/a.m3u8' }, contentSender);
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/untrusted/i);

    const r2 = await sendMsg({ type: 'queueManualUrls', urls: ['https://cdn.example.com/a.m3u8'] }, contentSender);
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/untrusted/i);
  });

  it('resolves and stores a manual URL for the active tab via resolveManualUrl', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        makeResponse(SAMPLE_HLS_MASTER, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } }),
      ) as unknown as typeof fetch;

    const addSpy = vi.spyOn(mediaStore, 'addMediaItem').mockResolvedValue(true);
    const getTabSpy = vi.spyOn(mediaStore, 'getTabMedia').mockResolvedValue([]);

    const res = await sendMsg({
      type: 'resolveManualUrl',
      url: 'https://cdn.example.com/course/master.m3u8',
      tabId: 12,
    });
    expect(res.ok).toBe(true);
    const item = res.data as MediaItem;
    expect(item.source).toBe('manual');
    expect(item.kind).toBe('hls');
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(getTabSpy).toHaveBeenCalledWith(12);
  });

  it('queues valid URLs and reports invalid ones without aborting the batch via queueManualUrls', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        makeResponse('', { headers: { 'content-type': 'video/mp4', 'content-length': '500000' } }),
      ) as unknown as typeof fetch;

    const startSpy = vi.spyOn(taskCoordinator, 'startManualDownload').mockResolvedValue({ taskId: 'task_manual_1' });

    const res = await sendMsg({
      type: 'queueManualUrls',
      urls: ['javascript:alert(1)', 'https://cdn.example.com/video.mp4'],
    });
    expect(res.ok).toBe(true);
    const { results } = res.data as { results: Array<{ url: string; ok: boolean; taskId?: string; error?: string }> };
    expect(results).toHaveLength(2);
    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.error).toMatch(/Unsupported URL scheme/i);
    expect(results[1]!.ok).toBe(true);
    expect(results[1]!.taskId).toBe('task_manual_1');
    expect(startSpy).toHaveBeenCalledTimes(1);
  });
});

interface MockElement {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  value: string;
  disabled: boolean;
  style: Record<string, string>;
  isContentEditable?: boolean;
  attrs: Record<string, string>;
  listeners: Record<string, Array<(e: unknown) => void>>;
  classList: {
    add: (...cls: string[]) => void;
    remove: (...cls: string[]) => void;
    toggle: (cls: string, force?: boolean) => void;
    contains: (cls: string) => boolean;
  };
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  addEventListener: (ev: string, cb: (e: unknown) => void) => void;
  dispatch: (ev: string, payload?: unknown) => void;
  focus: ReturnType<typeof vi.fn>;
  blur: ReturnType<typeof vi.fn>;
  click: ReturnType<typeof vi.fn>;
  querySelectorAll: () => MockElement[];
  querySelector: () => MockElement | null;
  appendChild: (child: MockElement) => MockElement;
  children: MockElement[];
}

function createMockElement(id: string, tagName = 'DIV'): MockElement {
  const classes = new Set<string>();
  const attrs: Record<string, string> = {};
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const children: MockElement[] = [];

  const el: MockElement = {
    id,
    tagName,
    className: '',
    textContent: '',
    value: '',
    disabled: false,
    style: {},
    attrs,
    listeners,
    children,
    classList: {
      add: (...cls) => {
        cls.forEach((c) => classes.add(c));
        el.className = Array.from(classes).join(' ');
      },
      remove: (...cls) => {
        cls.forEach((c) => classes.delete(c));
        el.className = Array.from(classes).join(' ');
      },
      toggle: (cls, force) => {
        if (force === undefined) {
          if (classes.has(cls)) classes.delete(cls);
          else classes.add(cls);
        } else if (force) classes.add(cls);
        else classes.delete(cls);
        el.className = Array.from(classes).join(' ');
      },
      contains: (cls) => classes.has(cls),
    },
    setAttribute: (k, v) => {
      attrs[k] = v;
    },
    getAttribute: (k) => attrs[k] ?? null,
    addEventListener: (ev, cb) => {
      listeners[ev] = listeners[ev] ?? [];
      listeners[ev]!.push(cb);
    },
    dispatch: (ev, payload = {}) => {
      for (const cb of listeners[ev] ?? []) cb(payload);
    },
    focus: vi.fn(),
    blur: vi.fn(),
    click: vi.fn(),
    querySelectorAll: () => [],
    querySelector: () => null,
    appendChild: (child) => {
      children.push(child);
      return child;
    },
  };
  return el;
}

describe('Popup & Dashboard URL paste bar interactions and shortcut preservation', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      globalThis.document = originalDocument;
    }
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      globalThis.window = originalWindow;
    }
    vi.restoreAllMocks();
  });

  it('PopupController resolves single URL, queues multi-line paste, handles global paste, and guards Alt+R', async () => {
    const elements = new Map<string, MockElement>();
    const addEl = (id: string, tag = 'DIV') => {
      const el = createMockElement(id, tag);
      elements.set(id, el);
      return el;
    };

    const form = addEl('manual-url-form', 'FORM');
    const input = addEl('manual-url-input', 'TEXTAREA');
    const submitBtn = addEl('btn-manual-url-submit', 'BUTTON');
    const feedback = addEl('manual-url-feedback', 'DIV');
    const refreshBtn = addEl('btn-refresh-media', 'BUTTON');
    const onboarding = addEl('onboarding-modal', 'DIV');
    onboarding.classList.add('hidden');
    addEl('media-list', 'DIV');
    addEl('empty-state', 'DIV');
    addEl('media-count', 'SPAN');

    const docListeners: Record<string, Array<(e: unknown) => void>> = {};
    const mockDoc = {
      activeElement: null as MockElement | null,
      body: createMockElement('body', 'BODY'),
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag: string) => createMockElement('', tag.toUpperCase()),
      addEventListener: (ev: string, cb: (e: unknown) => void) => {
        docListeners[ev] = docListeners[ev] ?? [];
        docListeners[ev]!.push(cb);
      },
    };
    (globalThis as Record<string, unknown>).document = mockDoc;

    const sendMessage = vi.fn(async (msg: BgRequest) => {
      if (msg.type === 'getState') {
        return {
          ok: true,
          data: {
            tabId: 10,
            tabTitle: 'Test',
            tabUrl: 'https://example.com',
            items: [],
            tasks: [],
            settings: DEFAULT_SETTINGS,
            native: { connected: true, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
            scanning: false,
          },
        };
      }
      if (msg.type === 'resolveManualUrl') {
        return {
          ok: true,
          data: {
            id: 'manual_1',
            tabId: 10,
            kind: 'hls',
            url: msg.url,
            title: 'Manual Lecture',
            pageUrl: msg.url,
            qualities: [{ id: 'q0', label: '1080p', height: 1080, ref: msg.url }],
            audioTracks: [],
            subtitles: [],
            source: 'manual',
            hasVideo: true,
            hasAudio: true,
            detectedAt: Date.now(),
          } satisfies MediaItem,
        };
      }
      if (msg.type === 'queueManualUrls') {
        return {
          ok: true,
          data: {
            results: msg.urls.map((url, idx) => ({ url, ok: true, taskId: `task_${idx}` })),
          },
        };
      }
      return { ok: true, data: undefined };
    });

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        sendMessage,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          disconnect: vi.fn(),
        })),
        getURL: (p: string) => `chrome-extension://id/${p}`,
      },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({ hasSeenOnboarding: true }),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      tabs: { create: vi.fn() },
    };

    const controller = new PopupController();
    await controller.init();

    // 1. Invalid scheme shows inline error without calling background
    input.value = 'javascript:alert(1)';
    await controller.submitManualUrls();
    expect(feedback.textContent).toMatch(/Unsupported URL scheme/i);
    expect(feedback.className).toContain('url-paste-feedback-error');
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'resolveManualUrl' }));

    // 2. Global paste when focus is idle resolves single URL
    mockDoc.activeElement = mockDoc.body;
    const pasteEv = {
      target: mockDoc.body,
      preventDefault: vi.fn(),
      clipboardData: { getData: () => 'https://cdn.example.com/lecture/master.m3u8' },
    };
    for (const cb of docListeners.paste ?? []) cb(pasteEv);
    await new Promise((r) => setTimeout(r, 10));
    expect(pasteEv.preventDefault).toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'resolveManualUrl', url: 'https://cdn.example.com/lecture/master.m3u8' }),
    );
    expect(feedback.textContent).toMatch(/Added HLS stream/i);

    // 3. Multi-line submit queues directly via queueManualUrls
    input.value = 'https://cdn.example.com/a.mp4\nhttps://cdn.example.com/b.mp4';
    form.dispatch('submit', { preventDefault: vi.fn() });
    await new Promise((r) => setTimeout(r, 10));
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'queueManualUrls',
        urls: ['https://cdn.example.com/a.mp4', 'https://cdn.example.com/b.mp4'],
      }),
    );
    expect(submitBtn.disabled).toBe(false);

    // 4. Alt+R must NOT fire rescan when manual-url-input is focused
    mockDoc.activeElement = input;
    for (const cb of docListeners.keydown ?? []) {
      cb({ key: 'r', altKey: true, ctrlKey: false, metaKey: false, preventDefault: vi.fn() });
    }
    expect(refreshBtn.click).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('DashboardController queues batch URLs, guards global paste in search input, and preserves Alt+/ and Escape', async () => {
    const elements = new Map<string, MockElement>();
    const addEl = (id: string, tag = 'DIV') => {
      const el = createMockElement(id, tag);
      elements.set(id, el);
      return el;
    };

    addEl('dashboard-url-form', 'FORM');
    const urlInput = addEl('dashboard-url-input', 'TEXTAREA');
    addEl('btn-dashboard-url-queue', 'BUTTON');
    const feedback = addEl('dashboard-url-feedback', 'DIV');
    const searchInput = addEl('search-input', 'INPUT');
    addEl('tasks-container', 'DIV');
    addEl('dashboard-empty-state', 'DIV');

    const docListeners: Record<string, Array<(e: unknown) => void>> = {};
    const mockDoc = {
      activeElement: null as MockElement | null,
      body: createMockElement('body', 'BODY'),
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag: string) => createMockElement('', tag.toUpperCase()),
      addEventListener: (ev: string, cb: (e: unknown) => void) => {
        docListeners[ev] = docListeners[ev] ?? [];
        docListeners[ev]!.push(cb);
      },
    };
    (globalThis as Record<string, unknown>).document = mockDoc;

    const sendMessage = vi.fn(async (msg: BgRequest) => {
      if (msg.type === 'getState') {
        return { ok: true, data: { tasks: [], settings: DEFAULT_SETTINGS } };
      }
      if (msg.type === 'queueManualUrls') {
        return {
          ok: true,
          data: {
            results: msg.urls.map((url, idx) => ({ url, ok: true, taskId: `task_${idx}` })),
          },
        };
      }
      return { ok: true, data: undefined };
    });

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        sendMessage,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          disconnect: vi.fn(),
        })),
        getURL: (p: string) => `chrome-extension://id/${p}`,
      },
      tabs: { create: vi.fn() },
    };

    const controller = new DashboardController();
    await controller.init();

    // 1. Global paste while searchInput is focused must NOT trigger URL submission
    mockDoc.activeElement = searchInput;
    const ignoredPaste = {
      target: searchInput,
      preventDefault: vi.fn(),
      clipboardData: { getData: () => 'https://cdn.example.com/ignore.mp4' },
    };
    for (const cb of docListeners.paste ?? []) cb(ignoredPaste);
    expect(ignoredPaste.preventDefault).not.toHaveBeenCalled();

    // 2. Global paste when focus is idle queues multi-line URLs
    mockDoc.activeElement = mockDoc.body;
    const batchPaste = {
      target: mockDoc.body,
      preventDefault: vi.fn(),
      clipboardData: { getData: () => 'https://cdn.example.com/1.m3u8\nhttps://cdn.example.com/2.mp4' },
    };
    for (const cb of docListeners.paste ?? []) cb(batchPaste);
    await new Promise((r) => setTimeout(r, 10));
    expect(sendMessage).toHaveBeenCalledWith({
      type: 'queueManualUrls',
      urls: ['https://cdn.example.com/1.m3u8', 'https://cdn.example.com/2.mp4'],
    });
    expect(feedback.textContent).toBe('Queued 2 downloads.');

    // 3. Alt+/ must NOT steal focus from dashboard-url-input
    mockDoc.activeElement = urlInput;
    for (const cb of docListeners.keydown ?? []) {
      cb({ key: '/', altKey: true, ctrlKey: false, metaKey: false, target: urlInput, preventDefault: vi.fn() });
    }
    expect(searchInput.focus).not.toHaveBeenCalled();

    // 4. Escape in dashboard-url-input must NOT clear searchInput
    searchInput.value = 'lecture';
    for (const cb of docListeners.keydown ?? []) {
      cb({ key: 'Escape', target: urlInput, preventDefault: vi.fn() });
    }
    expect(searchInput.value).toBe('lecture');

    controller.dispose();
  });
});
