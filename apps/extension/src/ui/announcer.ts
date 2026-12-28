/**
 * Shared accessible live-region announcer for VidDock extension views.
 *
 * Mounts two permanent, visually hidden (`.sr-only`) live regions per document:
 * - Polite (`role="status"`, `aria-live="polite"`, `aria-atomic="true"`, WCAG ARIA22)
 * - Assertive (`role="alert"`, `aria-live="assertive"`, `aria-atomic="true"`, WCAG ARIA19)
 *
 * Keeping live regions permanently mounted without `display: none` or
 * `visibility: hidden` avoids WCAG 2.2 Common Failure F103 and ensures
 * reliable first-fire announcements across NVDA, JAWS, VoiceOver, and ChromeVox.
 */

export const POLITE_ANNOUNCER_ID = 'viddock-announcer-polite';
export const ASSERTIVE_ANNOUNCER_ID = 'viddock-announcer-assertive';

export interface AnnounceOptions {
  /** Optional debounce delay in milliseconds (e.g. 350ms for search typing). */
  debounceMs?: number;
}

export interface LiveRegionNodes {
  polite: HTMLElement;
  assertive: HTMLElement;
}

interface ChannelState {
  element: HTMLElement;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  frameCancel: (() => void) | null;
}

interface DocumentAnnouncerState {
  polite: ChannelState;
  assertive: ChannelState;
}

const documentStates = new WeakMap<Document, DocumentAnnouncerState>();

function resolveDocument(doc?: Document): Document | null {
  if (doc) return doc;
  if (typeof document !== 'undefined') return document;
  return null;
}

function createOrReuseRegion(
  doc: Document,
  id: string,
  role: 'status' | 'alert',
  ariaLive: 'polite' | 'assertive',
): HTMLElement | null {
  const existing = typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
  if (!existing && typeof doc.createElement !== 'function') {
    return null;
  }
  const el = existing ?? doc.createElement('div');

  el.id = id;
  el.className = 'sr-only';
  el.setAttribute('role', role);
  el.setAttribute('aria-live', ariaLive);
  el.setAttribute('aria-atomic', 'true');
  if (typeof el.removeAttribute === 'function') {
    el.removeAttribute('aria-hidden');
  }

  if (!existing) {
    const mountTarget = doc.body ?? doc.documentElement;
    if (mountTarget && typeof mountTarget.appendChild === 'function') {
      mountTarget.appendChild(el);
    }
  }

  return el;
}

function ensureDocumentState(doc: Document): DocumentAnnouncerState | null {
  const existing = documentStates.get(doc);
  if (existing) {
    // Re-attach if a caller cleared document.body in a test or DOM reset.
    const mountTarget = doc.body ?? doc.documentElement;
    if (mountTarget && typeof mountTarget.appendChild === 'function') {
      if (existing.polite.element.parentElement === null) {
        mountTarget.appendChild(existing.polite.element);
      }
      if (existing.assertive.element.parentElement === null) {
        mountTarget.appendChild(existing.assertive.element);
      }
    }
    return existing;
  }

  const politeEl = createOrReuseRegion(doc, POLITE_ANNOUNCER_ID, 'status', 'polite');
  const assertiveEl = createOrReuseRegion(doc, ASSERTIVE_ANNOUNCER_ID, 'alert', 'assertive');
  if (!politeEl || !assertiveEl) {
    return null;
  }

  const state: DocumentAnnouncerState = {
    polite: { element: politeEl, debounceTimer: null, frameCancel: null },
    assertive: { element: assertiveEl, debounceTimer: null, frameCancel: null },
  };
  documentStates.set(doc, state);
  return state;
}

function cancelChannelPending(channel: ChannelState): void {
  if (channel.debounceTimer !== null) {
    clearTimeout(channel.debounceTimer);
    channel.debounceTimer = null;
  }
  if (channel.frameCancel !== null) {
    channel.frameCancel();
    channel.frameCancel = null;
  }
}

function scheduleNextFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => callback());
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(id);
      }
    };
  }
  const timer = setTimeout(callback, 16);
  return () => clearTimeout(timer);
}

function writeAnnouncement(channel: ChannelState, message: string): void {
  if (channel.element.textContent === message) {
    // Clearing and re-writing on the next animation frame ensures assistive
    // technologies re-announce repeated identical status messages (e.g. rescan
    // returning the same count).
    channel.element.textContent = '';
    channel.frameCancel = scheduleNextFrame(() => {
      channel.frameCancel = null;
      channel.element.textContent = message;
    });
    return;
  }
  channel.element.textContent = message;
}

function announce(politeness: 'polite' | 'assertive', message: string, options?: AnnounceOptions): void {
  const normalized = message.trim();
  if (!normalized) return;

  const doc = resolveDocument();
  if (!doc) return;

  const state = ensureDocumentState(doc);
  if (!state) return;
  const channel = state[politeness];
  cancelChannelPending(channel);

  const debounceMs = options?.debounceMs ?? 0;
  if (debounceMs > 0) {
    channel.debounceTimer = setTimeout(() => {
      channel.debounceTimer = null;
      writeAnnouncement(channel, normalized);
    }, debounceMs);
    return;
  }

  writeAnnouncement(channel, normalized);
}

/**
 * Mounts (or retrieves) the persistent polite and assertive `.sr-only` live
 * regions on the given document (defaults to `document`).
 */
export function initAnnouncer(doc?: Document): LiveRegionNodes | null {
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return null;
  const state = ensureDocumentState(targetDoc);
  if (!state) return null;
  return {
    polite: state.polite.element,
    assertive: state.assertive.element,
  };
}

/** Announces a non-urgent status confirmation or count via the polite live region. */
export function announcePolite(message: string, options?: AnnounceOptions): void {
  announce('polite', message, options);
}

/** Announces an error or urgent alert via the assertive live region. */
export function announceAssertive(message: string, options?: AnnounceOptions): void {
  announce('assertive', message, options);
}

/** Cancels pending announcement timers and clears both live regions for the document. */
export function clearAnnouncements(doc?: Document): void {
  const targetDoc = resolveDocument(doc);
  if (!targetDoc) return;
  const state = documentStates.get(targetDoc);
  if (!state) return;
  cancelChannelPending(state.polite);
  cancelChannelPending(state.assertive);
  state.polite.element.textContent = '';
  state.assertive.element.textContent = '';
}
