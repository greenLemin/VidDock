import { describe, expect, it, vi } from 'vitest';
import type { DomMediaReport } from '@viddock/shared';
import {
  collectMediaElements,
  harvestPageMetadata,
  initVideoDetector,
  isTrackerOrHidden,
  resolveUrl,
  VideoDetector,
} from '../src/content/video_detector.ts';

class MockElementBase {}
if (typeof globalThis.Element === 'undefined') {
  (globalThis as Record<string, unknown>).Element = MockElementBase;
}

interface MockEvent {
  type: string;
}

type EventListenerFn = (e?: MockEvent) => void;

interface MockElement {
  nodeType: number;
  tagName: string;
  src: string;
  currentSrc: string;
  poster: string;
  duration: number;
  videoWidth: number;
  videoHeight: number;
  clientWidth: number;
  clientHeight: number;
  baseURI?: string;
  title?: string;
  readyState?: DocumentReadyState;
  documentElement?: MockElement;
  parentNode?: MockElement;
  style: Record<string, string>;
  childNodes: MockElement[];
  shadowRoot: MockElement | null;
  mediaKeys: Record<string, unknown> | null;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, val: string) => void;
  appendChild: (child: MockElement) => MockElement;
  querySelector: (sel: string) => MockElement | null;
  querySelectorAll: (sel: string) => MockElement[];
  addEventListener: (event: string, fn: EventListenerFn, _opts?: unknown) => void;
  removeEventListener: (event: string, fn: EventListenerFn) => void;
  dispatchEvent: (event: MockEvent) => void;
}

// Helper to create mock DOM elements for node testing
function createMockElement(
  tag: string,
  attrs: Record<string, string> = {},
  style: Record<string, string> = {},
): MockElement {
  const children: MockElement[] = [];
  const listeners: Record<string, EventListenerFn[]> = {};

  const el: MockElement = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    src: attrs.src || '',
    currentSrc: attrs.src || '',
    poster: attrs.poster || '',
    duration: attrs.duration !== undefined ? parseFloat(attrs.duration) : NaN,
    videoWidth: attrs.videoWidth !== undefined ? parseInt(attrs.videoWidth, 10) : 0,
    videoHeight: attrs.videoHeight !== undefined ? parseInt(attrs.videoHeight, 10) : 0,
    clientWidth: attrs.clientWidth !== undefined ? parseInt(attrs.clientWidth, 10) : 0,
    clientHeight: attrs.clientHeight !== undefined ? parseInt(attrs.clientHeight, 10) : 0,
    style,
    childNodes: children,
    shadowRoot: null,
    mediaKeys: attrs.hasDrm ? {} : null,
    getAttribute: (name: string) => attrs[name] ?? null,
    setAttribute: (name: string, val: string) => {
      attrs[name] = val;
    },
    appendChild: (child: MockElement) => {
      children.push(child);
      child.parentNode = el;
      return child;
    },
    querySelector: (sel: string) => {
      return el.querySelectorAll(sel)[0] ?? null;
    },
    querySelectorAll: (sel: string) => {
      const matchTags = sel
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const results: MockElement[] = [];
      const walk = (node: MockElement) => {
        for (const c of node.childNodes) {
          const cTag = c.tagName?.toLowerCase();
          if (matchTags.includes('*') || (cTag && matchTags.includes(cTag))) {
            results.push(c);
          }
          walk(c);
        }
      };
      walk(el);
      return results;
    },
    addEventListener: (event: string, fn: EventListenerFn, _opts?: unknown) => {
      if (!listeners[event]) listeners[event] = [];
      listeners[event].push(fn);
    },
    removeEventListener: (event: string, fn: EventListenerFn) => {
      if (listeners[event]) {
        listeners[event] = listeners[event].filter((f) => f !== fn);
      }
    },
    dispatchEvent: (event: MockEvent) => {
      const list = listeners[event.type] || [];
      for (const fn of list) fn(event);
    },
  };

  if (tag !== 'shadow-root' && tag !== 'document') {
    Object.setPrototypeOf(el, globalThis.Element.prototype);
  }

  return el;
}

describe('apps/extension: video_detector.ts', () => {
  describe('resolveUrl', () => {
    it('resolves relative URLs against document baseURI', () => {
      expect(resolveUrl('/video.mp4', 'https://example.com/sub/')).toBe('https://example.com/video.mp4');
      expect(resolveUrl('video.mp4', 'https://example.com/sub/')).toBe('https://example.com/sub/video.mp4');
      expect(resolveUrl('https://other.com/file.mp4', 'https://example.com/')).toBe('https://other.com/file.mp4');
      expect(resolveUrl('', 'https://example.com/')).toBe('');
    });
  });

  describe('isTrackerOrHidden', () => {
    it('detects 0x0 hidden tracker elements', () => {
      const trackerVideo = createMockElement(
        'video',
        { videoWidth: '0', videoHeight: '0', clientWidth: '0', clientHeight: '0', duration: '0' },
        { display: 'none' },
      );
      expect(isTrackerOrHidden(trackerVideo as unknown as HTMLMediaElement)).toBe(true);

      const trackerWithAttrs = createMockElement(
        'video',
        { width: '0', height: '0', clientWidth: '0', clientHeight: '0' },
        { visibility: 'hidden' },
      );
      expect(isTrackerOrHidden(trackerWithAttrs as unknown as HTMLMediaElement)).toBe(true);

      const trackerAudio = createMockElement(
        'audio',
        { clientWidth: '0', clientHeight: '0', duration: '0' },
        { display: 'none' },
      );
      expect(isTrackerOrHidden(trackerAudio as unknown as HTMLMediaElement)).toBe(true);
    });

    it('returns false for visible or valid sized media elements', () => {
      const visibleVideo = createMockElement(
        'video',
        { videoWidth: '1920', videoHeight: '1080', clientWidth: '640', clientHeight: '360', duration: '60' },
        { display: 'block' },
      );
      expect(isTrackerOrHidden(visibleVideo as unknown as HTMLMediaElement)).toBe(false);

      const audioWithDuration = createMockElement('audio', { duration: '120' }, { display: 'none' });
      expect(isTrackerOrHidden(audioWithDuration as unknown as HTMLMediaElement)).toBe(false);
    });
  });

  describe('collectMediaElements', () => {
    it('traverses document tree and penetrates open Shadow DOM recursively', () => {
      const doc = createMockElement('document');
      const video1 = createMockElement('video', { src: 'https://example.com/v1.mp4' });
      doc.appendChild(video1);

      // Custom web component with open shadowRoot containing video2
      const customPlayer = createMockElement('media-player');
      const shadowRoot = createMockElement('shadow-root');
      const video2 = createMockElement('video', { src: 'https://example.com/v2.mp4' });
      shadowRoot.appendChild(video2);
      customPlayer.shadowRoot = shadowRoot;
      doc.appendChild(customPlayer);

      const shadowRootsVisited: ShadowRoot[] = [];
      const collected = collectMediaElements(doc as unknown as Document, (sr) => shadowRootsVisited.push(sr));

      expect(collected.length).toBe(2);
      expect(collected[0]!.src).toBe('https://example.com/v1.mp4');
      expect(collected[1]!.src).toBe('https://example.com/v2.mp4');
      expect(shadowRootsVisited.length).toBe(1);
    });
  });

  describe('harvestPageMetadata', () => {
    it('extracts document title and OpenGraph metadata', () => {
      const mockDoc = {
        title: 'VidDock Presentation Title',
        querySelector: (sel: string) => {
          if (sel.includes('og:title')) return { content: 'OG Video Title' };
          return null;
        },
      } as unknown as Document;

      const meta = harvestPageMetadata(mockDoc);
      expect(meta.pageTitle).toBe('VidDock Presentation Title');
      expect(meta.ogTitle).toBe('OG Video Title');
    });
  });

  describe('VideoDetector class', () => {
    it('scans media elements, handles relative poster resolution and DRM detection', () => {
      const doc = createMockElement('document');
      doc.baseURI = 'https://example.com/watch/';
      doc.title = 'Test Video Page';

      const videoEl = createMockElement('video', {
        src: 'stream.mp4',
        poster: 'thumb.jpg',
        duration: '120.5',
        videoWidth: '1920',
        videoHeight: '1080',
        hasDrm: 'true',
      });

      // Add a source tag child
      const sourceEl = createMockElement('source', { src: 'stream_alt.mp4' });
      videoEl.appendChild(sourceEl);
      doc.appendChild(videoEl);

      const discoveredReports: DomMediaReport[] = [];
      const mockWin = {
        location: { href: 'https://example.com/watch/' },
        self: {},
        top: {},
      } as unknown as Window;

      const detector = new VideoDetector(
        (report) => discoveredReports.push(report),
        doc as unknown as Document,
        mockWin,
      );

      const report = detector.scan();
      expect(report).toBeDefined();
      expect(discoveredReports.length).toBe(1);

      const media = report!.media;
      expect(media.length).toBe(2); // direct src and source child

      expect(media[0]!.url).toBe('https://example.com/watch/stream.mp4');
      expect(media[0]!.poster).toBe('https://example.com/watch/thumb.jpg');
      expect(media[0]!.duration).toBe(120.5);
      expect(media[0]!.width).toBe(1920);
      expect(media[0]!.height).toBe(1080);
      expect(media[0]!.drmDetected).toBe(true);
      expect(media[0]!.unsupportedReason).toContain('DRM-protected stream');

      // Second scan does not duplicate already reported URLs
      const secondReport = detector.scan();
      expect(secondReport).toBeNull();

      detector.stop();
    });

    it('hooks loadedmetadata and encrypted events for asynchronous updates', () => {
      vi.useFakeTimers();
      try {
        const doc = createMockElement('document');
        doc.baseURI = 'https://example.com/';
        const videoEl = createMockElement('video', { src: 'https://example.com/async.mp4' });
        doc.appendChild(videoEl);

        const onReport = vi.fn<(report: DomMediaReport) => void>();
        const mockWin = {
          location: { href: 'https://example.com/' },
        } as unknown as Window;
        const detector = new VideoDetector(onReport, doc as unknown as Document, mockWin);

        detector.scan();
        expect(onReport).toHaveBeenCalledTimes(1);
        expect(onReport.mock.calls[0]![0].media[0]!.duration).toBeUndefined();
        expect(onReport.mock.calls[0]![0].media[0]!.drmDetected).toBe(false);

        // Enrich duration and trigger loadedmetadata event
        videoEl.duration = 95;
        videoEl.dispatchEvent({ type: 'loadedmetadata' });
        vi.advanceTimersByTime(250);

        expect(onReport).toHaveBeenCalledTimes(2);
        expect(onReport.mock.calls[1]![0].media[0]).toEqual(
          expect.objectContaining({
            url: 'https://example.com/async.mp4',
            duration: 95,
            drmDetected: false,
          }),
        );

        // Enrich DRM mediaKeys and trigger encrypted event
        (videoEl as MockElement).mediaKeys = {};
        videoEl.dispatchEvent({ type: 'encrypted' });
        vi.advanceTimersByTime(250);

        expect(onReport).toHaveBeenCalledTimes(3);
        expect(onReport.mock.calls[2]![0].media[0]).toEqual(
          expect.objectContaining({
            url: 'https://example.com/async.mp4',
            duration: 95,
            drmDetected: true,
          }),
        );

        detector.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects data: and javascript: video URLs while allowing https: and blob:', () => {
      const doc = createMockElement('document');
      doc.baseURI = 'https://example.com/';

      const dataVideo = createMockElement('video', { src: 'data:video/mp4;base64,AAAA' });
      const jsVideo = createMockElement('video', { src: 'javascript:alert(1)' });
      const httpsVideo = createMockElement('video', { src: 'https://example.com/valid.mp4' });
      const blobVideo = createMockElement('video', { src: 'blob:https://example.com/1234-5678' });
      const sourceHolder = createMockElement('video');
      sourceHolder.appendChild(createMockElement('source', { src: 'data:video/mp4;base64,BBBB' }));
      sourceHolder.appendChild(createMockElement('source', { src: 'javascript:void(0)' }));
      sourceHolder.appendChild(createMockElement('source', { src: 'https://example.com/source-valid.mp4' }));

      doc.appendChild(dataVideo);
      doc.appendChild(jsVideo);
      doc.appendChild(httpsVideo);
      doc.appendChild(blobVideo);
      doc.appendChild(sourceHolder);

      const discoveredReports: DomMediaReport[] = [];
      const mockWin = {
        location: { href: 'https://example.com/' },
      } as unknown as Window;

      const detector = new VideoDetector((r) => discoveredReports.push(r), doc as unknown as Document, mockWin);
      const report = detector.scan();

      expect(report).not.toBeNull();
      const urls = report!.media.map((m) => m.url);
      expect(urls).toEqual([
        'https://example.com/valid.mp4',
        'blob:https://example.com/1234-5678',
        'https://example.com/source-valid.mp4',
      ]);
      expect(report!.media.find((m) => m.url.startsWith('blob:'))?.blob).toBe(true);
      detector.stop();
    });

    it('clears reported URLs and re-scans on SPA route change', () => {
      const doc = createMockElement('document');
      doc.baseURI = 'https://example.com/page1';
      const videoEl = createMockElement('video', { src: 'https://example.com/shared.mp4' });
      doc.appendChild(videoEl);

      const routeListeners: Record<string, () => void> = {};
      const mockWin = {
        location: { href: 'https://example.com/page1' },
        addEventListener: (event: string, fn: () => void) => {
          routeListeners[event] = fn;
        },
        removeEventListener: vi.fn(),
      } as unknown as Window;

      const discoveredReports: DomMediaReport[] = [];
      const detector = new VideoDetector(
        (report) => discoveredReports.push(report),
        doc as unknown as Document,
        mockWin,
      );
      detector.start();

      detector.scan();
      expect(detector.getReportedUrls().size).toBe(1);

      // Navigate SPA route Page 1 -> Page 2
      mockWin.location.href = 'https://example.com/page2';
      routeListeners.popstate?.();

      expect(detector.getReportedUrls().size).toBe(0); // cleared for rediscovery on new route

      detector.stop();
    });

    it('re-scans via reset() when initVideoDetector is called a second time on the same window', () => {
      const doc = createMockElement('document');
      doc.baseURI = 'https://example.com/';
      const videoEl = createMockElement('video', { src: 'https://example.com/reinit.mp4' });
      doc.appendChild(videoEl);

      const mockWin = {
        document: doc,
        location: { href: 'https://example.com/' },
      } as unknown as Window & {
        __VIDDOCK_DETECTOR_INIT__?: boolean;
        __VIDDOCK_DETECTOR_INSTANCE__?: VideoDetector;
      };

      const first = initVideoDetector(mockWin);
      expect(first).not.toBeNull();
      expect(mockWin.__VIDDOCK_DETECTOR_INIT__).toBe(true);
      expect(mockWin.__VIDDOCK_DETECTOR_INSTANCE__).toBe(first);

      const resetSpy = vi.spyOn(first!, 'reset');
      const second = initVideoDetector(mockWin);
      expect(second).toBe(first);
      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(first!.getReportedUrls().has('https://example.com/reinit.mp4')).toBe(true);

      first!.stop();
    });

    it('observes attached shadow roots and reacts to dynamic mutations', () => {
      const mockObserver = {
        observe: vi.fn(),
        disconnect: vi.fn(),
      };
      (globalThis as Record<string, unknown>).MutationObserver = vi.fn(function () {
        return mockObserver;
      });

      const doc = createMockElement('document');
      const mockWin = {
        document: doc,
        location: { href: 'https://example.com' },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as Window;

      const detector = new VideoDetector(vi.fn(), doc as unknown as Document, mockWin);
      detector.start();

      // Simulate shadow root attached to an added node
      const hostEl = createMockElement('custom-player');
      const shadow = createMockElement('shadow-root');
      hostEl.shadowRoot = shadow;

      const detectorInternal = detector as unknown as {
        handleMutations: (mutations: Partial<MutationRecord>[]) => void;
      };

      detectorInternal.handleMutations([
        {
          type: 'childList',
          addedNodes: [hostEl] as unknown as NodeList,
          target: doc as unknown as Node,
        },
      ]);

      expect(mockObserver.observe).toHaveBeenCalledWith(shadow, expect.objectContaining({ subtree: true }));

      // Test attribute mutation on video element
      const videoEl = createMockElement('video', { src: 'https://example.com/late.mp4' });
      detectorInternal.handleMutations([
        {
          type: 'attributes',
          attributeName: 'src',
          target: videoEl as unknown as Node,
        },
      ]);

      // Stop disconnects observers and shadow observers
      detector.stop();
      expect(mockObserver.disconnect).toHaveBeenCalled();
    });

    it('detects and observes nested Shadow DOM inside a dynamically added wrapper div', () => {
      vi.useFakeTimers();
      try {
        const mockObserver = {
          observe: vi.fn(),
          disconnect: vi.fn(),
        };
        (globalThis as Record<string, unknown>).MutationObserver = vi.fn(function () {
          return mockObserver;
        });

        const doc = createMockElement('document');
        doc.baseURI = 'https://example.com/';
        const mockWin = {
          document: doc,
          location: { href: 'https://example.com/' },
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        } as unknown as Window;

        const onReport = vi.fn<(report: DomMediaReport) => void>();
        const detector = new VideoDetector(onReport, doc as unknown as Document, mockWin);
        detector.start();
        vi.advanceTimersByTime(250);

        // Build wrapper div -> outer-component (shadowRoot) -> inner-player (shadowRoot) -> video
        const wrapperDiv = createMockElement('div');
        const outerHost = createMockElement('outer-component');
        const outerShadow = createMockElement('shadow-root');
        const innerHost = createMockElement('inner-player');
        const innerShadow = createMockElement('shadow-root');
        const nestedVideo = createMockElement('video', { src: 'https://example.com/nested-shadow.mp4' });

        innerShadow.appendChild(nestedVideo);
        innerHost.shadowRoot = innerShadow;
        outerShadow.appendChild(innerHost);
        outerHost.shadowRoot = outerShadow;
        wrapperDiv.appendChild(outerHost);
        doc.appendChild(wrapperDiv);

        const detectorInternal = detector as unknown as {
          handleMutations: (mutations: Partial<MutationRecord>[]) => void;
        };

        detectorInternal.handleMutations([
          {
            type: 'childList',
            addedNodes: [wrapperDiv] as unknown as NodeList,
            target: doc as unknown as Node,
          },
        ]);

        expect(mockObserver.observe).toHaveBeenCalledWith(outerShadow, expect.objectContaining({ subtree: true }));
        expect(mockObserver.observe).toHaveBeenCalledWith(innerShadow, expect.objectContaining({ subtree: true }));

        vi.advanceTimersByTime(250);
        expect(onReport).toHaveBeenCalledTimes(1);
        expect(onReport.mock.calls[0]![0].media[0]!.url).toBe('https://example.com/nested-shadow.mp4');

        detector.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it('re-emits exactly once when a lazy poster or title arrives', () => {
      const doc = createMockElement('document');
      doc.baseURI = 'https://example.com/';
      doc.title = 'Poster Test';
      const videoEl = createMockElement('video', {
        src: 'https://example.com/lazy-poster.mp4',
        poster: 'https://example.com/poster-small.jpg',
      });
      doc.appendChild(videoEl);

      const mockWin = {
        location: { href: 'https://example.com/' },
      } as unknown as Window;
      const reports: DomMediaReport[] = [];
      const detector = new VideoDetector((report) => reports.push(report), doc as unknown as Document, mockWin);

      expect(detector.scan()).not.toBeNull();
      expect(reports).toHaveLength(1);
      expect(detector.scan()).toBeNull();

      videoEl.poster = 'https://example.com/poster-large.jpg';
      videoEl.title = 'Trailer';
      const posterReport = detector.scan();
      expect(posterReport).not.toBeNull();
      expect(reports).toHaveLength(2);
      expect(posterReport!.media[0]!.poster).toBe('https://example.com/poster-large.jpg');
      expect(posterReport!.media[0]!.title).toBe('Trailer');

      // The new signature is stored, so a third scan does not emit again.
      expect(detector.scan()).toBeNull();
      detector.stop();
    });

    it('hooks media event listeners only once per element across repeated scans', () => {
      const doc = createMockElement('document');
      doc.baseURI = 'https://example.com/';
      const videoEl = createMockElement('video', { src: 'https://example.com/once.mp4' });
      doc.appendChild(videoEl);

      const originalAdd = videoEl.addEventListener;
      const hookedEvents: string[] = [];
      videoEl.addEventListener = ((event: string, fn: EventListenerFn, opts?: unknown) => {
        hookedEvents.push(event);
        originalAdd(event, fn, opts);
      }) as MockElement['addEventListener'];

      const mockWin = {
        location: { href: 'https://example.com/' },
      } as unknown as Window;
      const detector = new VideoDetector(vi.fn(), doc as unknown as Document, mockWin);

      detector.scan();
      detector.scan();
      detector.scan();

      expect(hookedEvents.filter((event) => event === 'loadedmetadata')).toHaveLength(1);
      expect(hookedEvents.filter((event) => event === 'encrypted')).toHaveLength(1);
      detector.stop();
    });

    it('prunes shadow observers whose host was detached from the document', () => {
      const mockObserver = {
        observe: vi.fn(),
        disconnect: vi.fn(),
      };
      (globalThis as Record<string, unknown>).MutationObserver = vi.fn(function () {
        return mockObserver;
      });

      const doc = createMockElement('document');
      const mockWin = {
        document: doc,
        location: { href: 'https://example.com/' },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as Window;

      const detector = new VideoDetector(vi.fn(), doc as unknown as Document, mockWin);
      const detectorInternal = detector as unknown as {
        handleMutations: (mutations: Partial<MutationRecord>[]) => void;
      };

      const hostEl = createMockElement('custom-player');
      const shadow = createMockElement('shadow-root');
      hostEl.shadowRoot = shadow;
      (shadow as unknown as { host?: { isConnected: boolean } }).host = { isConnected: true };

      detectorInternal.handleMutations([
        {
          type: 'childList',
          addedNodes: [hostEl] as unknown as NodeList,
          target: doc as unknown as Node,
        },
      ]);
      expect(mockObserver.observe).toHaveBeenCalledWith(shadow, expect.objectContaining({ subtree: true }));

      (shadow as unknown as { host: { isConnected: boolean } }).host.isConnected = false;
      detectorInternal.handleMutations([]);

      expect(mockObserver.disconnect).toHaveBeenCalled();
    });

    it('calls reset() when receiving a rescan runtime message', () => {
      let messageListener: ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => void) | null =
        null;
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          onMessage: {
            addListener: vi.fn((fn) => {
              messageListener = fn;
            }),
          },
          sendMessage: vi.fn(),
        },
      };

      const doc = createMockElement('document');
      const mockWin = {
        document: doc,
        location: { href: 'https://example.com/watch' },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as Window;

      const detector = initVideoDetector(mockWin, doc as unknown as Document);
      expect(detector).not.toBeNull();
      expect(messageListener).not.toBeNull();

      const resetSpy = vi.spyOn(detector!, 'reset');
      const sendResponse = vi.fn();
      messageListener!({ type: 'rescan' }, {}, sendResponse);

      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(sendResponse).toHaveBeenCalledWith({ ok: true });
      detector!.stop();
    });
  });
});
