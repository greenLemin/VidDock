/**
 * Lightweight MAIN-world content script that passively observes successful
 * Mediasite `GetPlayerOptions` responses from the page's own `fetch` and
 * `XMLHttpRequest` calls and bridges validated JSON payloads to the
 * isolated-world `MediasiteDetector` via same-window `window.postMessage`.
 *
 * Security & privacy invariants:
 * - Never replays or initiates network requests.
 * - Never logs raw URLs, cookies, titles, or response payloads.
 * - Retains only the latest captured payload in memory per frame and clears it
 *   on SPA route changes (`popstate` / `hashchange` or explicit clear signal).
 * - Non-Mediasite requests pass through untouched without cloning responses.
 */
import { IS_REPLAYABLE_MEDIASITE_OPTIONS } from '@viddock/shared';
import {
  getSafeOrigin,
  hasPresentationObject,
  isWithinPayloadByteLimit,
  isWithinTextByteLimit,
  MAX_MEDIASITE_OPTIONS_BYTES,
  MEDIASITE_OPTIONS_BRIDGE_TYPE,
  MEDIASITE_OPTIONS_CLEAR_TYPE,
  MEDIASITE_OPTIONS_REPLAY_TYPE,
  type MediasiteOptionsBridgeMessage,
} from './mediasite_bridge.ts';

interface CachedOptions {
  pageUrl: string;
  payload: unknown;
}

export interface MediasiteMainHookHandle {
  uninstall: () => void;
  getCached: () => CachedOptions | null;
}

interface HookWindow extends Window {
  __VIDDOCK_MEDIASITE_MAIN_HOOK__?: MediasiteMainHookHandle;
  XMLHttpRequest?: typeof XMLHttpRequest;
}

function extractFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
  if (input && typeof input === 'object' && 'url' in input && typeof input.url === 'string') {
    return input.url;
  }
  return '';
}

function resolveUrl(rawUrl: string, baseHref: string): string {
  if (!rawUrl) return '';
  try {
    if (baseHref && typeof URL !== 'undefined') {
      return new URL(rawUrl, baseHref).href;
    }
  } catch {}
  return rawUrl;
}

function matchesOptionsUrl(rawUrl: string, baseHref: string): boolean {
  if (!rawUrl) return false;
  const resolved = resolveUrl(rawUrl, baseHref);
  return IS_REPLAYABLE_MEDIASITE_OPTIONS.test(resolved);
}

export function installMediasiteMainHook(
  win: Window = typeof window !== 'undefined' ? window : ({} as Window),
): MediasiteMainHookHandle | null {
  if (!win) return null;
  const hookWin = win as HookWindow;
  if (hookWin.__VIDDOCK_MEDIASITE_MAIN_HOOK__) {
    return hookWin.__VIDDOCK_MEDIASITE_MAIN_HOOK__;
  }

  let latestCapture: CachedOptions | null = null;

  const currentHref = (): string => {
    try {
      return win.location?.href || '';
    } catch {
      return '';
    }
  };

  const emitPayload = (pageUrl: string, payload: unknown): void => {
    try {
      const origin = getSafeOrigin(win);
      if (!origin || typeof win.postMessage !== 'function') return;
      const msg: MediasiteOptionsBridgeMessage = {
        type: MEDIASITE_OPTIONS_BRIDGE_TYPE,
        pageUrl,
        payload,
      };
      win.postMessage(msg, origin);
    } catch {}
  };

  const captureObject = (payload: unknown): void => {
    try {
      if (!hasPresentationObject(payload)) return;
      if (!isWithinPayloadByteLimit(payload, MAX_MEDIASITE_OPTIONS_BYTES)) return;
      const pageUrl = currentHref();
      latestCapture = { pageUrl, payload };
      emitPayload(pageUrl, payload);
    } catch {}
  };

  const captureText = (text: string): void => {
    try {
      if (!text || !isWithinTextByteLimit(text, MAX_MEDIASITE_OPTIONS_BYTES)) return;
      if (!text.includes('Presentation')) return;
      const parsed: unknown = JSON.parse(text);
      if (!hasPresentationObject(parsed)) return;
      const pageUrl = currentHref();
      latestCapture = { pageUrl, payload: parsed };
      emitPayload(pageUrl, parsed);
    } catch {}
  };

  const handleRouteChange = (): void => {
    try {
      if (latestCapture && latestCapture.pageUrl !== currentHref()) {
        latestCapture = null;
      }
    } catch {}
  };

  const handleMessage = (event: MessageEvent): void => {
    try {
      if (event.source !== win) return;
      const expectedOrigin = getSafeOrigin(win);
      if (!expectedOrigin || event.origin !== expectedOrigin) return;
      const data = event.data as { type?: unknown } | null;
      if (!data || typeof data !== 'object') return;

      if (data.type === MEDIASITE_OPTIONS_CLEAR_TYPE) {
        latestCapture = null;
        return;
      }

      if (data.type === MEDIASITE_OPTIONS_REPLAY_TYPE) {
        const href = currentHref();
        if (latestCapture && latestCapture.pageUrl === href) {
          emitPayload(latestCapture.pageUrl, latestCapture.payload);
        }
      }
    } catch {}
  };

  // 1. Passively wrap window.fetch
  const originalFetch = typeof win.fetch === 'function' ? win.fetch : null;
  if (originalFetch) {
    const wrappedFetch: typeof win.fetch = function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      let shouldInspect = false;
      try {
        shouldInspect = matchesOptionsUrl(extractFetchUrl(input), currentHref());
      } catch {}

      const receiver = this === undefined ? win : this;
      const promise = originalFetch.call(receiver, input, init);
      if (!shouldInspect) {
        return promise;
      }

      try {
        promise.then(
          (response) => {
            try {
              if (!response || response.status < 200 || response.status >= 300) return;
              const declared = Number(response.headers?.get?.('content-length'));
              if (Number.isFinite(declared) && declared > MAX_MEDIASITE_OPTIONS_BYTES) return;
              if (typeof response.clone !== 'function') return;
              const cloned = response.clone();
              void cloned
                .text()
                .then((text) => {
                  captureText(text);
                })
                .catch(() => {});
            } catch {}
          },
          () => {},
        );
      } catch {}

      return promise;
    };

    try {
      win.fetch = wrappedFetch;
    } catch {}
  }

  // 2. Passively wrap XMLHttpRequest.prototype.open and send
  const XhrCtor = hookWin.XMLHttpRequest;
  const originalOpen = XhrCtor?.prototype?.open;
  const originalSend = XhrCtor?.prototype?.send;
  const matchedXhrs = new WeakSet<XMLHttpRequest>();

  if (XhrCtor?.prototype && typeof originalOpen === 'function' && typeof originalSend === 'function') {
    const wrappedOpen = function (this: XMLHttpRequest, ...args: unknown[]): void {
      try {
        const url = args[1];
        const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.href : String(url ?? '');
        if (matchesOptionsUrl(urlStr, currentHref())) {
          matchedXhrs.add(this);
        } else {
          matchedXhrs.delete(this);
        }
      } catch {}

      return (originalOpen as (...openArgs: unknown[]) => void).apply(this, args);
    };

    const wrappedSend = function (this: XMLHttpRequest, ...args: unknown[]): void {
      try {
        if (matchedXhrs.has(this) && typeof this.addEventListener === 'function') {
          this.addEventListener(
            'load',
            () => {
              try {
                if (this.status < 200 || this.status >= 300) return;
                const clHeader =
                  typeof this.getResponseHeader === 'function' ? this.getResponseHeader('content-length') : null;
                const declared = clHeader !== null ? Number(clHeader) : NaN;
                if (Number.isFinite(declared) && declared > MAX_MEDIASITE_OPTIONS_BYTES) return;

                if (this.responseType === '' || this.responseType === 'text') {
                  if (typeof this.responseText === 'string') {
                    captureText(this.responseText);
                  }
                } else if (this.responseType === 'json') {
                  captureObject(this.response);
                }
              } catch {}
            },
            { once: true },
          );
        }
      } catch {}

      return (originalSend as (...sendArgs: unknown[]) => void).apply(this, args);
    };

    try {
      XhrCtor.prototype.open = wrappedOpen as typeof XhrCtor.prototype.open;
      XhrCtor.prototype.send = wrappedSend;
    } catch {}
  }

  // 3. Attach SPA route and bridge message listeners
  if (typeof win.addEventListener === 'function') {
    try {
      win.addEventListener('popstate', handleRouteChange);
      win.addEventListener('hashchange', handleRouteChange);
      win.addEventListener('message', handleMessage);
    } catch {}
  }

  const handle: MediasiteMainHookHandle = {
    uninstall: () => {
      try {
        if (originalFetch) win.fetch = originalFetch;
      } catch {}
      try {
        if (XhrCtor?.prototype && originalOpen) XhrCtor.prototype.open = originalOpen;
        if (XhrCtor?.prototype && originalSend) XhrCtor.prototype.send = originalSend;
      } catch {}
      try {
        if (typeof win.removeEventListener === 'function') {
          win.removeEventListener('popstate', handleRouteChange);
          win.removeEventListener('hashchange', handleRouteChange);
          win.removeEventListener('message', handleMessage);
        }
      } catch {}
      latestCapture = null;
      delete hookWin.__VIDDOCK_MEDIASITE_MAIN_HOOK__;
    },
    getCached: () => latestCapture,
  };

  hookWin.__VIDDOCK_MEDIASITE_MAIN_HOOK__ = handle;
  return handle;
}

if (typeof window !== 'undefined') {
  installMediasiteMainHook(window);
}
