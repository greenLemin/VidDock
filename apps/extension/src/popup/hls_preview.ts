/**
 * On-demand locally bundled MSE HLS preview player for the VidDock popup.
 *
 * Loaded via dynamic `import()` only when the user explicitly clicks Preview
 * on an HLS card. Runs without blob web workers (`enableWorker: false`) so it
 * complies strictly with Manifest V3 `script-src 'self'` CSP, and validates
 * every manifest, variant, key, and segment URL before any network fetch.
 */

import type { LoaderCallbacks, LoaderConfiguration, LoaderContext, LoaderStats } from 'hls.js';
import Hls from 'hls.js/dist/hls.light.mjs';
import { validatePreviewUrl, type PreviewUrlContext } from './url_sanitizer.ts';

export interface HlsPreviewHandle {
  destroy(): void;
}

export interface HlsPreviewOptions {
  video: HTMLVideoElement;
  url: string;
  urlContext: PreviewUrlContext;
  onReady?: () => void;
  onError: (message: string) => void;
}

function classifyHlsNetworkError(statusCode: number | undefined, blockedReason: string | null): string {
  if (blockedReason) return blockedReason;
  if (statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 410) {
    return 'Preview unavailable — the stream link may have expired or require page authentication. You can still download it.';
  }
  if (statusCode === 0 || statusCode === undefined) {
    return 'Preview unavailable — this site blocks cross-origin playback or the stream could not be reached. Download still works.';
  }
  return `Preview unavailable (HTTP ${statusCode}). You can still download this stream normally.`;
}

/**
 * Attach a locally bundled HLS MSE player to `video` and begin muted playback.
 * Never creates remote scripts, `eval`, or `blob:` workers.
 */
export function startHlsPreview(options: HlsPreviewOptions): HlsPreviewHandle {
  const { video, url, urlContext, onReady, onError } = options;

  const initialCheck = validatePreviewUrl(url, urlContext);
  if (!initialCheck.ok) {
    onError(initialCheck.reason);
    return { destroy: () => {} };
  }

  let destroyed = false;
  let lastBlockedReason: string | null = null;

  if (!Hls.isSupported()) {
    // Fallback to native HLS if supported by the browser engine.
    if (typeof video.canPlayType === 'function' && video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = initialCheck.url;
      onReady?.();
      const playPromise = typeof video.play === 'function' ? video.play() : undefined;
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {});
      }
      return {
        destroy: () => {
          destroyed = true;
        },
      };
    }
    onError('Inline HLS preview is not supported in this browser. You can still download this stream.');
    return { destroy: () => {} };
  }

  const BaseLoader = Hls.DefaultConfig.loader;

  class SanitizedPreviewLoader extends BaseLoader {
    override load(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>,
    ): void {
      if (destroyed) return;
      const check = validatePreviewUrl(context.url, urlContext);
      if (!check.ok) {
        lastBlockedReason = check.reason;
        const stats: LoaderStats = {
          aborted: true,
          loaded: 0,
          retry: 0,
          total: 0,
          chunkCount: 0,
          bwEstimate: 0,
          loading: { start: 0, first: 0, end: 0 },
          parsing: { start: 0, end: 0 },
          buffering: { start: 0, first: 0, end: 0 },
        };
        callbacks.onError({ code: 0, text: check.reason }, context, null, stats);
        return;
      }
      super.load(context, config, callbacks);
    }
  }

  const hls = new Hls({
    enableWorker: false,
    lowLatencyMode: false,
    startLevel: -1,
    maxBufferLength: 10,
    maxMaxBufferLength: 20,
    backBufferLength: 10,
    loader: SanitizedPreviewLoader,
  });

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    try {
      hls.stopLoad();
    } catch {}
    try {
      hls.detachMedia();
    } catch {}
    try {
      hls.destroy();
    } catch {}
  };

  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    if (destroyed) return;
    onReady?.();
    const playPromise = typeof video.play === 'function' ? video.play() : undefined;
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {});
    }
  });

  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (destroyed || !data.fatal) return;
    const statusCode = data.response?.code;
    const reason =
      data.type === Hls.ErrorTypes.NETWORK_ERROR
        ? classifyHlsNetworkError(statusCode, lastBlockedReason)
        : 'Could not play this HLS stream inline. You can still download it normally.';
    destroy();
    onError(reason);
  });

  hls.loadSource(initialCheck.url);
  hls.attachMedia(video);

  return { destroy };
}
