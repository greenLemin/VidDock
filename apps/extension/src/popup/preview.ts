/**
 * Inline muted preview drawer manager for VidDock popup cards.
 *
 * Enforces:
 * - Strictly user-initiated playback (zero passive media fetches on popup open).
 * - At most one active preview across all cards at any time.
 * - Muted-by-default playback with native `<video>` controls.
 * - URL sanitization before assigning media sources or fetching manifests.
 * - Immediate cleanup (pause, detach, abort, destroy) on close, switch, or unload.
 */

import type { MediaItem } from '@viddock/shared';
import type { HlsPreviewHandle, HlsPreviewOptions } from './hls_preview.ts';
import { validatePreviewUrl } from './url_sanitizer.ts';

export type HlsPreviewStarter = (options: HlsPreviewOptions) => HlsPreviewHandle;

export interface PreviewFeed {
  id: string;
  label: string;
  item: MediaItem;
  url: string;
}

export interface OpenPreviewRequest {
  cardId: string;
  title: string;
  card: HTMLElement;
  toggleButton: HTMLButtonElement;
  insertBefore?: HTMLElement | null;
  feeds: PreviewFeed[];
  initialFeedIndex?: number;
}

interface ActivePreviewState {
  cardId: string;
  title: string;
  card: HTMLElement;
  toggleButton: HTMLButtonElement;
  drawer: HTMLElement;
  body: HTMLElement;
  feeds: PreviewFeed[];
  activeFeedIndex: number;
  video: HTMLVideoElement | null;
  hlsHandle: HlsPreviewHandle | null;
  abortController: AbortController;
}

/** Return true when a MediaItem has a video or audio stream and is not unsupported. */
export function isPreviewableItem(item: MediaItem): boolean {
  if (item.unsupportedReason) return false;
  return Boolean(item.hasVideo || item.hasAudio);
}

/** Resolve the best preview URL for a MediaItem given the user's selected quality id. */
export function resolvePreviewUrl(item: MediaItem, selectedQualityId?: string): string {
  if (selectedQualityId === 'audio-only' && item.audioTracks && item.audioTracks.length > 0) {
    const audioRef = item.audioTracks[0]?.ref;
    if (audioRef && /^https?:\/\//i.test(audioRef)) {
      return audioRef;
    }
  }
  if (item.kind === 'direct' && selectedQualityId && item.qualities && item.qualities.length > 0) {
    const matched = item.qualities.find((q) => q.id === selectedQualityId);
    if (matched?.ref && /^https?:\/\//i.test(matched.ref)) {
      return matched.ref;
    }
  }
  return item.url;
}

function classifyDirectVideoError(video: HTMLVideoElement): string {
  const code = video.error?.code;
  if (code === 2) {
    return 'Preview unavailable — network error or the stream link may have expired. You can still download it.';
  }
  if (code === 4) {
    return "Preview unavailable — this site blocks cross-origin playback or the format isn't supported inline. Download still works.";
  }
  if (code === 3) {
    return 'Could not decode this stream inline. You can still download it normally.';
  }
  return 'Preview unavailable — the stream could not be played inline. Download controls remain available.';
}

function removeElement(el: HTMLElement | null): void {
  if (!el) return;
  const removable = el as HTMLElement & { remove?: () => void };
  if (typeof removable.remove === 'function') {
    removable.remove();
  } else if (el.parentElement && typeof el.parentElement.removeChild === 'function') {
    el.parentElement.removeChild(el);
  }
}

function cleanupVideoElement(video: HTMLVideoElement | null): void {
  if (!video) return;
  try {
    if (typeof video.pause === 'function') {
      video.pause();
    }
  } catch {}
  try {
    if (typeof video.removeAttribute === 'function') {
      video.removeAttribute('src');
    } else {
      video.src = '';
    }
  } catch {}
  try {
    if ('srcObject' in video) {
      video.srcObject = null;
    }
  } catch {}
  try {
    if (typeof video.load === 'function') {
      video.load();
    }
  } catch {}
}

export class PreviewManager {
  private active: ActivePreviewState | null = null;
  private sessionToken = 0;
  private hlsLoader: () => Promise<HlsPreviewStarter>;

  constructor(hlsLoader?: () => Promise<HlsPreviewStarter>) {
    this.hlsLoader =
      hlsLoader ??
      (async () => {
        const mod = await import('./hls_preview.ts');
        return mod.startHlsPreview;
      });
  }

  /** Card ID currently being previewed, or null. */
  getActiveCardId(): string | null {
    return this.active?.cardId ?? null;
  }

  /** Whether any preview drawer is currently open. */
  isOpen(): boolean {
    return this.active !== null;
  }

  /** Toggle the inline preview drawer for a card. */
  toggle(request: OpenPreviewRequest): void {
    if (this.active && this.active.cardId === request.cardId) {
      this.close({ restoreFocus: false });
      return;
    }
    this.open(request);
  }

  /** Open the inline preview drawer for a card, stopping any previously active preview first. */
  open(request: OpenPreviewRequest): void {
    if (this.active) {
      this.close({ restoreFocus: false });
    }
    if (request.feeds.length === 0) return;

    const drawerId = `preview-drawer-${request.cardId}`;
    const drawer = document.createElement('div');
    drawer.id = drawerId;
    drawer.className = 'preview-drawer';
    drawer.setAttribute('role', 'region');
    drawer.setAttribute('aria-label', `Preview for ${request.title}`);
    drawer.setAttribute('data-preview-card-id', request.cardId);

    const header = document.createElement('div');
    header.className = 'preview-drawer-header';

    const label = document.createElement('span');
    label.className = 'preview-drawer-label';
    label.textContent = 'Muted Preview';
    header.appendChild(label);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'preview-close-btn';
    closeBtn.textContent = 'Close';
    closeBtn.setAttribute('aria-label', `Close preview for ${request.title}`);
    closeBtn.addEventListener('click', () => {
      this.close({ restoreFocus: true });
    });
    header.appendChild(closeBtn);
    drawer.appendChild(header);

    // Optional feed switcher for multi-feed Mediasite presentations
    const initialIndex = Math.min(Math.max(0, request.initialFeedIndex ?? 0), request.feeds.length - 1);
    let feedButtons: HTMLButtonElement[] = [];
    if (request.feeds.length > 1) {
      const feedBar = document.createElement('div');
      feedBar.className = 'preview-feed-switcher';
      feedBar.setAttribute('role', 'tablist');
      feedBar.setAttribute('aria-label', `Preview feeds for ${request.title}`);

      feedButtons = request.feeds.map((feed, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `preview-feed-btn${idx === initialIndex ? ' active' : ''}`;
        btn.textContent = feed.label;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', idx === initialIndex ? 'true' : 'false');
        btn.setAttribute('data-feed-index', String(idx));
        btn.addEventListener('click', () => {
          this.switchFeed(idx, feedButtons);
        });
        feedBar.appendChild(btn);
        return btn;
      });
      drawer.appendChild(feedBar);
    }

    const body = document.createElement('div');
    body.className = 'preview-drawer-body';
    drawer.appendChild(body);

    const insertBefore = request.insertBefore ?? null;
    const cardWithInsert = request.card as HTMLElement & {
      insertBefore?: (node: Node, ref: Node | null) => Node;
    };
    if (insertBefore && typeof cardWithInsert.insertBefore === 'function') {
      cardWithInsert.insertBefore(drawer, insertBefore);
    } else {
      request.card.appendChild(drawer);
    }

    this.updateToggleButton(request.toggleButton, true, drawerId);

    this.active = {
      cardId: request.cardId,
      title: request.title,
      card: request.card,
      toggleButton: request.toggleButton,
      drawer,
      body,
      feeds: request.feeds,
      activeFeedIndex: initialIndex,
      video: null,
      hlsHandle: null,
      abortController: new AbortController(),
    };

    this.startFeed(initialIndex);

    if (typeof drawer.scrollIntoView === 'function') {
      drawer.scrollIntoView({ block: 'nearest' });
    }
  }

  /** Close the active preview drawer, stopping playback and aborting in-flight requests. */
  close(options: { restoreFocus?: boolean } = {}): void {
    const state = this.active;
    if (!state) return;

    this.sessionToken += 1;
    this.active = null;

    this.teardownPlayback(state);
    removeElement(state.drawer);
    this.updateToggleButton(state.toggleButton, false, null);

    if (options.restoreFocus && typeof state.toggleButton.focus === 'function') {
      state.toggleButton.focus();
    }
  }

  private switchFeed(index: number, feedButtons: HTMLButtonElement[]): void {
    const state = this.active;
    if (!state || index === state.activeFeedIndex) return;
    if (index < 0 || index >= state.feeds.length) return;

    state.activeFeedIndex = index;
    feedButtons.forEach((btn, idx) => {
      const isSelected = idx === index;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });

    this.teardownPlayback(state);
    state.abortController = new AbortController();
    this.startFeed(index);
  }

  private teardownPlayback(state: ActivePreviewState): void {
    try {
      state.abortController.abort();
    } catch {}
    if (state.hlsHandle) {
      try {
        state.hlsHandle.destroy();
      } catch {}
      state.hlsHandle = null;
    }
    if (state.video) {
      cleanupVideoElement(state.video);
      state.video = null;
    }
  }

  private startFeed(feedIndex: number): void {
    const state = this.active;
    if (!state) return;
    const feed = state.feeds[feedIndex];
    if (!feed) return;

    const token = ++this.sessionToken;
    state.body.innerHTML = '';

    // DASH MSE playback is out of scope — show a clear inline fallback without a broken player.
    if (feed.item.kind === 'dash') {
      this.renderFallback(
        state,
        "Inline preview isn't available for DASH streams. You can still download this stream normally.",
      );
      return;
    }

    // Validate URL before creating any media element or making any network request.
    const validation = validatePreviewUrl(feed.url, { pageUrl: feed.item.pageUrl });
    if (!validation.ok) {
      this.renderFallback(state, validation.reason);
      return;
    }

    const frame = document.createElement('div');
    frame.className = 'preview-video-frame';

    const statusEl = document.createElement('div');
    statusEl.className = 'preview-status';
    statusEl.setAttribute('role', 'status');
    statusEl.setAttribute('aria-live', 'polite');
    statusEl.textContent = 'Loading muted preview…';
    frame.appendChild(statusEl);

    const video = document.createElement('video');
    video.className = feed.item.hasVideo ? 'preview-video' : 'preview-video preview-audio-only';
    video.controls = true;
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-label', `Muted preview of ${state.title}`);

    const hideStatus = (): void => {
      statusEl.classList.add('hidden');
    };

    video.addEventListener('loadedmetadata', hideStatus);
    video.addEventListener('canplay', hideStatus);
    video.addEventListener('playing', hideStatus);

    frame.appendChild(video);
    state.body.appendChild(frame);
    state.video = video;

    if (feed.item.kind === 'hls') {
      void this.attachHls(state, video, validation.url, feed.item.pageUrl, token, hideStatus);
      return;
    }

    // Direct stream: play natively in Chrome 123+.
    video.addEventListener('error', () => {
      if (this.sessionToken !== token || this.active !== state) return;
      const message = classifyDirectVideoError(video);
      this.teardownPlayback(state);
      this.renderFallback(state, message);
    });

    video.src = validation.url;
    if (typeof video.load === 'function') {
      video.load();
    }
    const playPromise = typeof video.play === 'function' ? video.play() : undefined;
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {
        // Ignore autoplay rejection; native controls remain available for manual play.
      });
    }
  }

  private async attachHls(
    state: ActivePreviewState,
    video: HTMLVideoElement,
    safeUrl: string,
    pageUrl: string,
    token: number,
    onReady: () => void,
  ): Promise<void> {
    try {
      const startHls = await this.hlsLoader();
      if (this.sessionToken !== token || this.active !== state || state.abortController.signal.aborted) {
        return;
      }
      const handle = startHls({
        video,
        url: safeUrl,
        urlContext: { pageUrl },
        onReady: () => {
          if (this.sessionToken !== token || this.active !== state) return;
          onReady();
        },
        onError: (message: string) => {
          if (this.sessionToken !== token || this.active !== state) return;
          this.teardownPlayback(state);
          this.renderFallback(state, message);
        },
      });
      if (this.sessionToken !== token || this.active !== state) {
        handle.destroy();
        return;
      }
      state.hlsHandle = handle;
    } catch {
      if (this.sessionToken !== token || this.active !== state) return;
      this.teardownPlayback(state);
      this.renderFallback(state, 'Could not load the HLS preview player. You can still download this stream.');
    }
  }

  private renderFallback(state: ActivePreviewState, message: string): void {
    state.body.innerHTML = '';
    const fallback = document.createElement('div');
    fallback.className = 'preview-fallback';
    fallback.setAttribute('role', 'status');
    fallback.setAttribute('aria-live', 'polite');
    fallback.textContent = message;
    state.body.appendChild(fallback);
  }

  private updateToggleButton(button: HTMLButtonElement, expanded: boolean, drawerId: string | null): void {
    button.classList.toggle('active', expanded);
    button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    if (expanded && drawerId) {
      button.setAttribute('aria-controls', drawerId);
    } else if (typeof button.removeAttribute === 'function') {
      button.removeAttribute('aria-controls');
    }
    const labelSpan = button.querySelector?.('.preview-btn-label') as HTMLElement | null;
    if (labelSpan) {
      labelSpan.textContent = expanded ? 'Hide' : 'Preview';
    }
  }
}
