import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem, PopupState } from '@viddock/shared';
import { DEFAULT_SETTINGS } from '@viddock/shared';
import { PopupController } from '../src/popup/index.ts';
import { setupChromeMock } from './mocks/chrome.ts';

interface FakeElement {
  tagName: string;
  id: string;
  className: string;
  textContent: string;
  innerHTML: string;
  title: string;
  value: string;
  type: string;
  disabled: boolean;
  checked: boolean;
  selected: boolean;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attributes: Map<string, string>;
  children: FakeElement[];
  parentElement: FakeElement | null;
  listeners: Map<string, ((...args: unknown[]) => unknown)[]>;
  classList: {
    add: (...cls: string[]) => void;
    remove: (...cls: string[]) => void;
    toggle: (cls: string, force?: boolean) => boolean;
    contains: (cls: string) => boolean;
  };
  appendChild: (child: FakeElement) => FakeElement;
  setAttribute: (name: string, val: string) => void;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
  addEventListener: (event: string, fn: (...args: unknown[]) => unknown) => void;
  dispatchEvent: (event: string) => void;
  querySelector: (selector: string) => FakeElement | null;
  querySelectorAll: (selector: string) => FakeElement[];
}

function makeFakeElement(tag: string): FakeElement {
  const classes = new Set<string>();
  const el: FakeElement = {
    tagName: tag.toUpperCase(),
    id: '',
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val: string) {
      classes.clear();
      for (const c of val.split(/\s+/).filter(Boolean)) classes.add(c);
    },
    textContent: '',
    innerHTML: '',
    title: '',
    value: '',
    type: '',
    disabled: false,
    checked: false,
    selected: false,
    style: {},
    dataset: {},
    attributes: new Map(),
    children: [],
    parentElement: null,
    listeners: new Map(),
    classList: {
      add: (...cls: string[]) => cls.forEach((c) => classes.add(c)),
      remove: (...cls: string[]) => cls.forEach((c) => classes.delete(c)),
      toggle: (cls: string, force?: boolean) => {
        if (force === true) {
          classes.add(cls);
          return true;
        }
        if (force === false) {
          classes.delete(cls);
          return false;
        }
        if (classes.has(cls)) {
          classes.delete(cls);
          return false;
        }
        classes.add(cls);
        return true;
      },
      contains: (cls: string) => classes.has(cls),
    },
    appendChild(child: FakeElement) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    setAttribute(name: string, val: string) {
      el.attributes.set(name, val);
    },
    getAttribute(name: string) {
      return el.attributes.get(name) ?? null;
    },
    removeAttribute(name: string) {
      el.attributes.delete(name);
    },
    addEventListener(event: string, fn: (...args: unknown[]) => unknown) {
      const list = el.listeners.get(event) ?? [];
      list.push(fn);
      el.listeners.set(event, list);
    },
    dispatchEvent(event: string) {
      for (const fn of el.listeners.get(event) ?? []) fn();
    },
    querySelector(selector: string) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      const results: FakeElement[] = [];
      const matches = (node: FakeElement): boolean => {
        if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
        if (selector === 'button.btn-primary')
          return node.tagName === 'BUTTON' && node.classList.contains('btn-primary');
        if (selector === 'select.select-apple')
          return node.tagName === 'SELECT' && node.classList.contains('select-apple');
        return node.tagName.toLowerCase() === selector.toLowerCase();
      };
      const walk = (node: FakeElement) => {
        for (const child of node.children) {
          if (matches(child)) results.push(child);
          walk(child);
        }
      };
      walk(el);
      return results;
    },
  };
  return el;
}

function makeState(items: MediaItem[], connected: boolean): PopupState {
  return {
    tabId: 1,
    tabTitle: 'Course Page',
    tabUrl: 'https://portal.example.edu/lecture',
    items,
    tasks: [],
    settings: { ...DEFAULT_SETTINGS },
    native: connected
      ? { connected: true, version: '1.1.0', ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' }
      : { connected: false, error: 'Native host not installed' },
    scanning: false,
  };
}

describe('PopupController browser-mode HLS card states', () => {
  beforeEach(() => {
    setupChromeMock();
    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => makeFakeElement(tag),
      getElementById: () => null,
      querySelector: () => null,
    };
  });

  it('enables Download Video with Browser mode badge for standard VOD HLS when companion is disconnected', () => {
    const controller = new PopupController();
    const item: MediaItem = {
      id: 'vod-hls-1',
      tabId: 1,
      kind: 'hls',
      url: 'https://cdn.example.com/vod/master.m3u8',
      title: 'Standard VOD Lecture',
      pageUrl: 'https://portal.example.edu/lecture',
      qualities: [{ id: 'q0', label: '720p', height: 720, ref: 'https://cdn.example.com/vod/720.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    (controller as unknown as { state: PopupState }).state = makeState([item], false);
    const card = (
      controller as unknown as { createMediaCard: (i: MediaItem, s?: boolean) => FakeElement }
    ).createMediaCard(item, false);

    const btn = card.querySelector('button.btn-primary')!;
    const browserBadge = card.querySelector('.badge-browser')!;

    expect(btn.disabled).toBe(false);
    expect(btn.innerHTML).toContain('Download Video');
    expect(btn.getAttribute('data-browser-hls')).toBe('true');
    expect(browserBadge.classList.contains('hidden')).toBe(false);
    expect(browserBadge.textContent).toBe('Browser mode');
  });

  it('shows muxing companion guidance for split-audio HLS when disconnected, and enables browser mode on Audio Only', () => {
    const openOptions = vi.fn();
    chrome.runtime.openOptionsPage = openOptions;

    const controller = new PopupController();
    const splitItem: MediaItem = {
      id: 'split-hls-1',
      tabId: 1,
      kind: 'hls',
      url: 'https://cdn.example.com/split/master.m3u8',
      title: 'Split Audio Lecture',
      pageUrl: 'https://portal.example.edu/lecture',
      qualities: [{ id: 'q0', label: '1080p', height: 1080, ref: 'https://cdn.example.com/v.m3u8', audioGroup: 'aud' }],
      audioTracks: [{ id: 'a0', label: 'English', ref: 'https://cdn.example.com/a.m3u8', groupId: 'aud' }],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      detectedAt: Date.now(),
    };

    (controller as unknown as { state: PopupState }).state = makeState([splitItem], false);
    const card = (
      controller as unknown as { createMediaCard: (i: MediaItem, s?: boolean) => FakeElement }
    ).createMediaCard(splitItem, false);

    const btn = card.querySelector('button.btn-primary')!;
    const browserBadge = card.querySelector('.badge-browser')!;
    const select = card.querySelector('select.select-apple')!;

    expect(btn.textContent).toBe('Install companion for audio-video muxing');
    expect(browserBadge.classList.contains('hidden')).toBe(true);
    btn.dispatchEvent('click');
    expect(openOptions).toHaveBeenCalledTimes(1);

    // Switching quality selector to audio-only enables browser mode
    select.value = 'audio-only';
    select.dispatchEvent('change');
    expect(btn.innerHTML).toContain('Download Video');
    expect(btn.getAttribute('data-browser-hls')).toBe('true');
    expect(browserBadge.classList.contains('hidden')).toBe(false);
  });

  it('shows live recording companion guidance for live HLS and keeps DRM disabled', () => {
    const controller = new PopupController();
    const liveItem: MediaItem = {
      id: 'live-hls-1',
      tabId: 1,
      kind: 'hls',
      url: 'https://cdn.example.com/live.m3u8',
      title: 'Live Broadcast',
      pageUrl: 'https://portal.example.edu/live',
      qualities: [{ id: 'q0', label: 'Original', ref: 'https://cdn.example.com/live.m3u8' }],
      audioTracks: [],
      subtitles: [],
      source: 'network',
      hasVideo: true,
      hasAudio: true,
      isLive: true,
      detectedAt: Date.now(),
    };

    const drmItem: MediaItem = {
      ...liveItem,
      id: 'drm-hls-1',
      isLive: false,
      unsupportedReason: 'Encrypted with SAMPLE-AES (DRM-style protection)',
    };

    (controller as unknown as { state: PopupState }).state = makeState([liveItem, drmItem], false);
    const liveCard = (
      controller as unknown as { createMediaCard: (i: MediaItem, s?: boolean) => FakeElement }
    ).createMediaCard(liveItem, false);
    const drmCard = (
      controller as unknown as { createMediaCard: (i: MediaItem, s?: boolean) => FakeElement }
    ).createMediaCard(drmItem, false);

    expect(liveCard.querySelector('button.btn-primary')!.textContent).toBe('Install companion for live recording');
    const drmBtn = drmCard.querySelector('button.btn-primary')!;
    expect(drmBtn.disabled).toBe(true);
    expect(drmBtn.textContent).toBe('Encrypted with SAMPLE-AES (DRM-style protection)');
  });
});
