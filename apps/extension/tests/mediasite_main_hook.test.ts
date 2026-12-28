import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediasiteReport } from '@viddock/shared';
import { setupChromeMock } from './mocks/chrome.ts';
import { MAX_MANIFEST_BYTES, MediaSniffer } from '../src/background/sniffer.ts';
import { mediaStore } from '../src/background/media_store.ts';
import { MAX_MEDIASITE_OPTIONS_BYTES, MEDIASITE_OPTIONS_BRIDGE_TYPE } from '../src/content/mediasite_bridge.ts';
import { MediasiteDetector } from '../src/content/mediasite_detector.ts';
import { installMediasiteMainHook, type MediasiteMainHookHandle } from '../src/content/mediasite_main_hook.ts';

type Listener = (event: unknown) => void;

class MockXMLHttpRequest {
  public status = 0;
  public responseType: XMLHttpRequestResponseType = '';
  public responseText = '';
  public response: unknown = null;
  public openCalls: unknown[][] = [];
  public sendCalls: unknown[][] = [];
  public addedListeners: string[] = [];
  public responseHeaders: Record<string, string> = {};
  private listeners = new Map<string, Listener[]>();

  open(...args: unknown[]): void {
    this.openCalls.push(args);
  }

  send(...args: unknown[]): void {
    this.sendCalls.push(args);
  }

  getResponseHeader(name: string): string | null {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }

  addEventListener(type: string, listener: Listener): void {
    this.addedListeners.push(type);
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emitLoad(): void {
    const list = [...(this.listeners.get('load') ?? [])];
    this.listeners.delete('load');
    for (const listener of list) {
      listener({ type: 'load' });
    }
  }
}

interface MockWindowHarness {
  win: Window;
  doc: Document;
  XhrClass: typeof MockXMLHttpRequest;
  setHref: (href: string) => void;
  dispatch: (type: string, event?: unknown) => void;
  postedMessages: { data: unknown; targetOrigin: string }[];
}

function createMockWindow(
  initialHref = 'https://university.edu/Mediasite/Play/a1b2c3d4e5f67890123456789abcdef0',
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): MockWindowHarness {
  const listeners = new Map<string, Set<Listener>>();
  const postedMessages: { data: unknown; targetOrigin: string }[] = [];

  class ScopedMockXhr extends MockXMLHttpRequest {}

  let currentUrl = new URL(initialHref);

  const win = {
    location: {
      get href() {
        return currentUrl.href;
      },
      get origin() {
        return currentUrl.origin;
      },
    },
    fetch: fetchImpl ?? (vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch),
    XMLHttpRequest: ScopedMockXhr as unknown as typeof XMLHttpRequest,
    addEventListener(type: string, listener: Listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: Listener) {
      listeners.get(type)?.delete(listener);
    },
    postMessage(data: unknown, targetOrigin: string) {
      postedMessages.push({ data, targetOrigin });
      const event = {
        data,
        origin: currentUrl.origin,
        source: win,
      } as unknown as MessageEvent;
      for (const listener of [...(listeners.get('message') ?? [])]) {
        listener(event);
      }
    },
  } as unknown as Window;

  const doc = {
    readyState: 'complete',
    title: 'Mediasite Lecture',
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as Document;

  return {
    win,
    doc,
    XhrClass: ScopedMockXhr,
    setHref(href: string) {
      currentUrl = new URL(href);
    },
    dispatch(type: string, event: unknown = {}) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
    postedMessages,
  };
}

function samplePlayerOptionsPayload(id = 'pres_ms04', title = 'CS101 Lecture 4') {
  return {
    d: {
      Presentation: {
        Id: id,
        Title: title,
        Duration: 3600000,
        Streams: [
          {
            StreamType: 0,
            VideoUrls: [
              {
                Location: `https://cdn.university.edu/media/${id}_camera.m3u8`,
                MimeType: 'application/vnd.apple.mpegurl',
              },
            ],
          },
          {
            StreamType: 1,
            VideoUrls: [
              {
                Location: `https://cdn.university.edu/media/${id}_slides.m3u8`,
                MimeType: 'application/vnd.apple.mpegurl',
              },
            ],
          },
        ],
        Transcripts: [
          {
            Url: `https://cdn.university.edu/captions/${id}.vtt`,
            Language: 'en',
            Name: 'English',
          },
        ],
      },
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 15));
}

describe('apps/extension: MAIN-world Mediasite GetPlayerOptions hook & bridge', () => {
  let handle: MediasiteMainHookHandle | null = null;
  let sniffer: MediaSniffer;

  beforeEach(() => {
    setupChromeMock();
    sniffer = new MediaSniffer();
  });

  afterEach(() => {
    handle?.uninstall();
    handle = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('captures POST GetPlayerOptions via fetch and produces grouped streams, title, duration, and captions in MediaSniffer', async () => {
    const payload = samplePlayerOptionsPayload('pres_fetch_ms04', 'Algorithms Lecture 4');
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const harness = createMockWindow(
      'https://university.edu/Mediasite/Play/a1b2c3d4e5f67890123456789abcdef0',
      fetchSpy,
    );
    handle = installMediasiteMainHook(harness.win);

    const reports: MediasiteReport[] = [];
    const detector = new MediasiteDetector((r) => reports.push(r), harness.doc, harness.win);
    detector.start();

    const response = await harness.win.fetch('/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ getPlayerOptionsRequest: { ResourceId: 'a1b2c3d4e5f67890123456789abcdef0' } }),
    });
    expect(response.status).toBe(200);
    // Page can still consume the original response body untouched.
    const pageJson = (await response.json()) as { d: { Presentation: { Title: string } } };
    expect(pageJson.d.Presentation.Title).toBe('Algorithms Lecture 4');

    await flushMicrotasks();

    expect(reports).toHaveLength(1);
    expect(reports[0]!.type).toBe('mediasiteOptions');
    expect(reports[0]!.pageUrl).toBe('https://university.edu/Mediasite/Play/a1b2c3d4e5f67890123456789abcdef0');

    // Forward to MediaSniffer.handleContentReport and confirm grouped presentation items.
    await sniffer.handleContentReport(7, reports[0]!);
    const items = await mediaStore.getTabMedia(7);
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.source === 'mediasite')).toBe(true);
    expect(items.every((item) => item.groupId === 'pres_fetch_ms04')).toBe(true);
    expect(items.every((item) => item.durationSec === 3600)).toBe(true);
    expect(items.every((item) => item.subtitles.length === 1 && item.subtitles[0]!.language === 'en')).toBe(true);
    expect(items[0]!.title).toContain('Algorithms Lecture 4');

    // Confirm background sniffer does NOT issue any duplicate POST replay.
    const bgFetchSpy = vi.fn();
    vi.stubGlobal('fetch', bgFetchSpy);
    sniffer.onBeforeRequest({
      tabId: 7,
      url: 'https://university.edu/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions',
      method: 'POST',
    } as chrome.webRequest.WebRequestBodyDetails);
    await flushMicrotasks();
    expect(bgFetchSpy).not.toHaveBeenCalled();

    detector.stop();
  });

  it('captures POST GetPlayerOptions via XMLHttpRequest (text and json responseType)', async () => {
    const harness = createMockWindow();
    handle = installMediasiteMainHook(harness.win);

    const reports: MediasiteReport[] = [];
    const detector = new MediasiteDetector((r) => reports.push(r), harness.doc, harness.win);
    detector.start();

    const xhr = new harness.XhrClass();
    xhr.open('POST', '/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions');
    xhr.send('{"getPlayerOptionsRequest":{"ResourceId":"abc"}}');
    xhr.status = 200;
    xhr.responseText = JSON.stringify(samplePlayerOptionsPayload('pres_xhr_text', 'Systems Lecture 2'));
    xhr.emitLoad();

    expect(reports).toHaveLength(1);
    await sniffer.handleContentReport(8, reports[0]!);
    const items = await mediaStore.getTabMedia(8);
    expect(items).toHaveLength(2);
    expect(items[0]!.groupId).toBe('pres_xhr_text');
    expect(items[0]!.title).toContain('Systems Lecture 2');

    // Also verify responseType === 'json' after SPA route reset.
    harness.setHref('https://university.edu/Mediasite/Play/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    harness.dispatch('popstate');

    const xhrJson = new harness.XhrClass();
    xhrJson.responseType = 'json';
    xhrJson.open('POST', 'https://university.edu/api/v1/player/options?id=2');
    xhrJson.send('{}');
    xhrJson.status = 200;
    xhrJson.response = samplePlayerOptionsPayload('pres_xhr_json', 'Systems Lecture 3');
    xhrJson.emitLoad();

    expect(reports).toHaveLength(2);
    await sniffer.handleContentReport(9, reports[1]!);
    const jsonItems = await mediaStore.getTabMedia(9);
    expect(jsonItems).toHaveLength(2);
    expect(jsonItems[0]!.groupId).toBe('pres_xhr_json');

    detector.stop();
  });

  it('leaves non-Mediasite fetch and XMLHttpRequest calls completely untouched without cloning', async () => {
    const cloneSpy = vi.fn();
    const fakeResponse = {
      status: 200,
      ok: true,
      headers: new Headers({ 'x-custom': 'keep-me' }),
      clone: cloneSpy,
      text: async () => '{"ok":true}',
    } as unknown as Response;

    const networkError = new TypeError('Failed to fetch');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/fail')) throw networkError;
      return fakeResponse;
    });

    const harness = createMockWindow('https://non-mediasite.example.com/watch', fetchMock);
    handle = installMediasiteMainHook(harness.win);

    // Non-Mediasite fetch returns exact same Response and never calls clone()
    const res = await harness.win.fetch('https://non-mediasite.example.com/api/data');
    expect(res).toBe(fakeResponse);
    expect(res.headers.get('x-custom')).toBe('keep-me');
    expect(cloneSpy).not.toHaveBeenCalled();

    // Non-Mediasite fetch error behavior is identical
    await expect(harness.win.fetch('https://non-mediasite.example.com/fail')).rejects.toBe(networkError);

    // Non-Mediasite XHR passes exact args and attaches zero load listeners
    const xhr = new harness.XhrClass();
    xhr.open('GET', 'https://non-mediasite.example.com/api/items', true);
    xhr.send('hello');
    expect(xhr.openCalls).toEqual([['GET', 'https://non-mediasite.example.com/api/items', true]]);
    expect(xhr.sendCalls).toEqual([['hello']]);
    expect(xhr.addedListeners).toEqual([]);
  });

  it('rejects oversized bodies above 5 MiB in fetch, XMLHttpRequest, and MediasiteDetector', async () => {
    expect(MAX_MEDIASITE_OPTIONS_BYTES).toBe(MAX_MANIFEST_BYTES);
    const oversizedPadding = 'A'.repeat(MAX_MEDIASITE_OPTIONS_BYTES + 1024);
    const oversizedPayload = {
      Presentation: {
        Title: 'Huge',
        Padding: oversizedPadding,
      },
    };
    const oversizedJson = JSON.stringify(oversizedPayload);

    const cloneSpy = vi.fn(() => new Response(oversizedJson, { status: 200 }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('declared=1')) {
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-length': String(MAX_MEDIASITE_OPTIONS_BYTES + 1) }),
          clone: cloneSpy,
        } as unknown as Response;
      }
      return new Response(oversizedJson, { status: 200 });
    });

    const harness = createMockWindow(
      'https://university.edu/Mediasite/Play/11111111111111111111111111111111',
      fetchMock,
    );
    handle = installMediasiteMainHook(harness.win);

    const reports: MediasiteReport[] = [];
    const detector = new MediasiteDetector((r) => reports.push(r), harness.doc, harness.win);
    detector.start();

    // 1. Declared Content-Length > 5 MiB does not even clone
    await harness.win.fetch('/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions?declared=1', {
      method: 'POST',
    });
    await flushMicrotasks();
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(reports).toHaveLength(0);

    // 2. Undeclared Content-Length > 5 MiB is rejected after text read
    await harness.win.fetch('/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions', {
      method: 'POST',
    });
    await flushMicrotasks();
    expect(reports).toHaveLength(0);

    // 3. Oversized XHR is rejected
    const xhr = new harness.XhrClass();
    xhr.open('POST', '/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions');
    xhr.send('{}');
    xhr.status = 200;
    xhr.responseText = oversizedJson;
    xhr.emitLoad();
    expect(reports).toHaveLength(0);

    // 4. Direct oversized postMessage to MediasiteDetector is rejected
    harness.dispatch('message', {
      source: harness.win,
      origin: 'https://university.edu',
      data: {
        type: MEDIASITE_OPTIONS_BRIDGE_TYPE,
        pageUrl: 'https://university.edu/Mediasite/Play/11111111111111111111111111111111',
        payload: oversizedPayload,
      },
    });
    expect(reports).toHaveLength(0);

    detector.stop();
  });

  it('rejects cross-origin, wrong-source, non-2xx, and non-Presentation messages', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('err=1')) {
        return new Response(JSON.stringify(samplePlayerOptionsPayload()), { status: 403 });
      }
      return new Response(JSON.stringify({ status: 'ok', noPres: true }), { status: 200 });
    });

    const harness = createMockWindow(
      'https://university.edu/Mediasite/Play/22222222222222222222222222222222',
      fetchMock,
    );
    handle = installMediasiteMainHook(harness.win);

    const reports: MediasiteReport[] = [];
    const detector = new MediasiteDetector((r) => reports.push(r), harness.doc, harness.win);
    detector.start();

    // Non-2xx fetch ignored
    await harness.win.fetch('/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions?err=1', {
      method: 'POST',
    });
    // Missing Presentation ignored
    await harness.win.fetch('/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions', {
      method: 'POST',
    });
    await flushMicrotasks();
    expect(reports).toHaveLength(0);

    // Cross-origin message rejected
    harness.dispatch('message', {
      source: harness.win,
      origin: 'https://evil.example.com',
      data: {
        type: MEDIASITE_OPTIONS_BRIDGE_TYPE,
        pageUrl: 'https://university.edu/Mediasite/Play/22222222222222222222222222222222',
        payload: samplePlayerOptionsPayload(),
      },
    });
    expect(reports).toHaveLength(0);

    // Wrong event.source rejected
    harness.dispatch('message', {
      source: {} as Window,
      origin: 'https://university.edu',
      data: {
        type: MEDIASITE_OPTIONS_BRIDGE_TYPE,
        pageUrl: 'https://university.edu/Mediasite/Play/22222222222222222222222222222222',
        payload: samplePlayerOptionsPayload(),
      },
    });
    expect(reports).toHaveLength(0);

    // Missing Presentation object in postMessage rejected
    harness.dispatch('message', {
      source: harness.win,
      origin: 'https://university.edu',
      data: {
        type: MEDIASITE_OPTIONS_BRIDGE_TYPE,
        pageUrl: 'https://university.edu/Mediasite/Play/22222222222222222222222222222222',
        payload: { Presentation: 'not-an-object' },
      },
    });
    expect(reports).toHaveLength(0);

    detector.stop();
  });

  it('re-emits cached payload on late detector start and popup Refresh, and clears on SPA route changes', async () => {
    const firstPayload = samplePlayerOptionsPayload('pres_spa_1', 'Lecture 1');
    const secondPayload = samplePlayerOptionsPayload('pres_spa_2', 'Lecture 2');
    let callCount = 0;

    const fetchMock = vi.fn(async () => {
      callCount++;
      const body = callCount === 1 ? firstPayload : secondPayload;
      return new Response(JSON.stringify(body), { status: 200 });
    });

    const harness = createMockWindow(
      'https://university.edu/Mediasite/Play/33333333333333333333333333333333',
      fetchMock,
    );
    handle = installMediasiteMainHook(harness.win);

    // Player sends POST GetPlayerOptions BEFORE content_mediasite.js initializes (document_start vs document_idle).
    await harness.win.fetch('/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions', {
      method: 'POST',
    });
    await flushMicrotasks();
    expect(handle!.getCached()?.pageUrl).toBe('https://university.edu/Mediasite/Play/33333333333333333333333333333333');

    // Now isolated-world detector starts at document_idle and receives the cached payload via replay.
    const reports: MediasiteReport[] = [];
    const detector = new MediasiteDetector((r) => reports.push(r), harness.doc, harness.win);
    detector.start();
    expect(reports).toHaveLength(1);
    expect((reports[0]!.payload as { d: { Presentation: { Id: string } } }).d.Presentation.Id).toBe('pres_spa_1');

    // Popup Refresh calls detector.reset() -> re-emits cached payload with zero new network calls.
    detector.reset();
    expect(reports).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((reports[1]!.payload as { d: { Presentation: { Id: string } } }).d.Presentation.Id).toBe('pres_spa_1');

    // SPA navigation via hashchange clears cached payload in both detector and MAIN-world hook.
    harness.setHref('https://university.edu/Mediasite/Play/44444444444444444444444444444444#chapter=2');
    harness.dispatch('hashchange');
    expect(handle!.getCached()).toBeNull();

    // Refresh after SPA change before new POST does NOT re-emit stale lecture 1 payload.
    detector.reset();
    expect(reports).toHaveLength(2);

    // Next POST GetPlayerOptions for lecture 2 is captured and dispatched.
    await harness.win.fetch('/Mediasite/PlayerService/PlayerService.svc/json/GetPlayerOptions', {
      method: 'POST',
    });
    await flushMicrotasks();
    expect(reports).toHaveLength(3);
    expect((reports[2]!.payload as { d: { Presentation: { Id: string } } }).d.Presentation.Id).toBe('pres_spa_2');

    detector.stop();
  });
});
