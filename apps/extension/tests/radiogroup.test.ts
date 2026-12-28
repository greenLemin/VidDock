import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '@viddock/shared';
import { PopupController } from '../src/popup/index.ts';
import { SettingsController } from '../src/settings/index.ts';
import { initRadioGroup, syncRadioGroupSelection } from '../src/ui/radiogroup.ts';
import { setupChromeMock } from './mocks/chrome.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

class MockElement {
  id: string;
  tagName: string;
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, ((event: unknown) => void)[]>();
  style: Record<string, string> = {};
  textContent = '';
  title = '';
  value = '';
  type = '';
  checked = false;
  disabled = false;
  selected = false;
  tabIndex = 0;
  private classes = new Set<string>();
  private doc: MockDocument | null;

  constructor(tagName = 'div', id = '', doc: MockDocument | null = null) {
    this.tagName = tagName;
    this.id = id;
    this.doc = doc;
  }

  get className(): string {
    return Array.from(this.classes).join(' ');
  }

  set className(value: string) {
    this.classes = new Set(value.split(/\s+/).filter(Boolean));
  }

  get classList() {
    return {
      add: (...tokens: string[]) => tokens.forEach((t) => this.classes.add(t)),
      remove: (...tokens: string[]) => tokens.forEach((t) => this.classes.delete(t)),
      toggle: (token: string, force?: boolean) => {
        if (force === true) {
          this.classes.add(token);
          return true;
        }
        if (force === false) {
          this.classes.delete(token);
          return false;
        }
        if (this.classes.has(token)) {
          this.classes.delete(token);
          return false;
        }
        this.classes.add(token);
        return true;
      },
      contains: (token: string) => this.classes.has(token),
    };
  }

  set innerHTML(_val: string) {}
  get innerHTML(): string {
    return '';
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'tabindex') {
      this.tabIndex = Number(value);
    }
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  focus(): void {
    if (this.doc) this.doc.activeElement = this;
  }

  click(): void {
    this.dispatchEvent({ type: 'click', target: this, currentTarget: this });
  }

  addEventListener(event: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  dispatchEvent(event: { type: string; bubbles?: boolean; target?: unknown; [key: string]: unknown }): void {
    if (!event.target) event.target = this;
    const list = this.listeners.get(event.type) ?? [];
    for (const fn of [...list]) fn(event);
    if (event.bubbles && this.parentElement) {
      this.parentElement.dispatchEvent(event);
    }
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const matches: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }
}

function matchesSelector(el: MockElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (trimmed.includes(' ')) {
    const parts = trimmed.split(/\s+/);
    const tail = parts[parts.length - 1]!;
    return matchesSelector(el, tail);
  }
  if (trimmed.startsWith('#')) return el.id === trimmed.slice(1);
  if (trimmed.startsWith('.')) {
    return trimmed
      .slice(1)
      .split('.')
      .every((c) => el.classList.contains(c));
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    if (inner.includes('=')) {
      const [k, raw] = inner.split('=');
      return el.getAttribute(k ?? '') === (raw ?? '').replace(/^["']|["']$/g, '');
    }
    return el.hasAttribute(inner);
  }
  return el.tagName.toLowerCase() === trimmed.toLowerCase();
}

class MockDocument {
  body: MockElement;
  activeElement: MockElement;
  elements = new Map<string, MockElement>();

  constructor() {
    this.body = new MockElement('body', 'body', this);
    this.activeElement = this.body;
  }

  createElement(tag: string): MockElement {
    return new MockElement(tag, '', this);
  }

  register(el: MockElement): MockElement {
    if (el.id) this.elements.set(el.id, el);
    return el;
  }

  getElementById(id: string): MockElement | null {
    return this.elements.get(id) ?? null;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const parts = selector.trim().split(/\s+/);
    if (parts.length === 2 && parts[0]!.startsWith('#')) {
      const root = this.elements.get(parts[0]!.slice(1));
      return root ? root.querySelectorAll(parts[1]!) : [];
    }
    const matches: MockElement[] = [];
    for (const el of this.elements.values()) {
      if (matchesSelector(el, selector)) matches.push(el);
      matches.push(...el.querySelectorAll(selector));
    }
    return matches;
  }

  addEventListener(): void {}
}

function makeMediaItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'item-1',
    url: 'https://example.com/master.m3u8',
    pageUrl: 'https://example.com/watch',
    tabId: 1,
    title: 'Sample Lecture',
    kind: 'hls',
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    qualities: [{ id: 'q1080', label: '1080p', height: 1080, ref: 'https://example.com/1080.m3u8' }],
    audioTracks: [],
    subtitles: [],
    detectedAt: Date.now(),
    ...overrides,
  };
}

describe('Shared ARIA Radio Group Helper (initRadioGroup)', () => {
  let doc: MockDocument;

  beforeEach(() => {
    doc = new MockDocument();
    (globalThis as unknown as { document: unknown }).document = doc;
    setupChromeMock();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('initializes ARIA roles, aria-checked, and roving tabIndex', () => {
    const container = doc.createElement('div');
    const buttons = ['a', 'b', 'c'].map((val) => {
      const btn = doc.createElement('button');
      btn.className = 'segment-btn';
      btn.setAttribute('data-val', val);
      container.appendChild(btn);
      return btn;
    });

    const selectedValues: string[] = [];
    const group = initRadioGroup(container as unknown as HTMLElement, {
      initialActive: buttons[1] as unknown as HTMLElement,
      onSelect: (el) => {
        selectedValues.push(el.getAttribute('data-val') ?? '');
      },
    });

    expect(container.getAttribute('role')).toBe('radiogroup');
    expect(buttons.map((b) => b.getAttribute('role'))).toEqual(['radio', 'radio', 'radio']);
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
    expect(buttons.map((b) => b.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
    expect(buttons.map((b) => b.classList.contains('active'))).toEqual([false, true, false]);

    group.syncSelection(buttons[2] as unknown as HTMLElement);
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
    expect(selectedValues).toEqual([]);
  });

  it('supports ArrowRight/ArrowDown/ArrowLeft/ArrowUp wrap-around, Home, and End', () => {
    const container = doc.createElement('div');
    const buttons = ['first', 'second', 'third'].map((val) => {
      const btn = doc.createElement('button');
      btn.className = 'segment-btn';
      btn.setAttribute('data-val', val);
      container.appendChild(btn);
      return btn;
    });

    const selected: string[] = [];
    initRadioGroup(container as unknown as HTMLElement, {
      initialActive: buttons[0] as unknown as HTMLElement,
      onSelect: (el) => selected.push(el.getAttribute('data-val') ?? ''),
    });

    const press = (key: string, target: MockElement) => {
      const preventDefault = vi.fn();
      target.dispatchEvent({ type: 'keydown', key, bubbles: true, preventDefault });
      return preventDefault;
    };

    // ArrowRight: 0 -> 1
    let pd = press('ArrowRight', buttons[0]!);
    expect(pd).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(buttons[1]);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);

    // ArrowDown: 1 -> 2
    pd = press('ArrowDown', buttons[1]!);
    expect(pd).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(buttons[2]);

    // ArrowRight wrap-around: 2 -> 0
    pd = press('ArrowRight', buttons[2]!);
    expect(pd).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(buttons[0]);

    // ArrowLeft wrap-around: 0 -> 2
    pd = press('ArrowLeft', buttons[0]!);
    expect(pd).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(buttons[2]);

    // ArrowUp: 2 -> 1
    pd = press('ArrowUp', buttons[2]!);
    expect(pd).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(buttons[1]);

    // Home -> 0
    pd = press('Home', buttons[1]!);
    expect(pd).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(buttons[0]);

    // End -> 2
    pd = press('End', buttons[0]!);
    expect(pd).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(buttons[2]);

    // Unrelated key does not call preventDefault or onSelect
    pd = press('Tab', buttons[2]!);
    expect(pd).not.toHaveBeenCalled();

    expect(selected).toEqual(['second', 'third', 'first', 'third', 'second', 'first', 'third']);
  });

  it('works cleanly with lightweight mock elements missing focus/preventDefault/click', () => {
    const listeners = new Map<string, ((e: unknown) => void)[]>();
    const makeBareItem = (id: string) => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>(['segment-btn']);
      return {
        id,
        tabIndex: 0,
        parentElement: null,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        addEventListener: () => {},
      };
    };

    const items = [makeBareItem('one'), makeBareItem('two')];
    const container = {
      attributes: new Map<string, string>(),
      setAttribute(k: string, v: string) {
        this.attributes.set(k, v);
      },
      querySelectorAll: () => items,
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
    };

    const onSelect = vi.fn();
    initRadioGroup(container as unknown as HTMLElement, { onSelect });
    expect(items[0]!.tabIndex).toBe(0);
    expect(items[1]!.tabIndex).toBe(-1);

    // Trigger keydown without preventDefault, focus, or click on elements
    for (const fn of listeners.get('keydown') ?? []) {
      fn({ type: 'keydown', key: 'ArrowRight', target: items[0] });
    }
    expect(items[0]!.tabIndex).toBe(-1);
    expect(items[1]!.tabIndex).toBe(0);
    expect(onSelect).toHaveBeenCalledWith(items[1]);
  });

  it('toggles Popup Live Capture Mode duration picker via keyboard navigation', () => {
    const controller = new PopupController();
    const card = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement }).createMediaCard(
      makeMediaItem({ id: 'live-1', title: 'Live Keynote', isLive: true }),
    );

    const group = card.querySelector('.live-mode-control')!;
    const buttons = group.querySelectorAll('.segment-btn');
    const durPicker = card.querySelector('.live-duration-picker')!;

    expect(group.getAttribute('role')).toBe('radiogroup');
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    expect(buttons.map((b) => b.getAttribute('data-focus-key'))).toEqual([
      'live-mode-dvr',
      'live-mode-duration',
      'live-mode-until_stopped',
    ]);
    expect(buttons.every((b) => b.getAttribute('data-focus-item') === 'live-1')).toBe(true);
    expect(durPicker.classList.contains('hidden')).toBe(true);

    // ArrowRight from DVR Window -> Fixed Duration reveals duration picker
    buttons[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, preventDefault: vi.fn() });
    expect(doc.activeElement).toBe(buttons[1]);
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
    expect(durPicker.classList.contains('hidden')).toBe(false);

    // End -> Until Stopped hides duration picker again
    buttons[1]!.dispatchEvent({ type: 'keydown', key: 'End', bubbles: true, preventDefault: vi.fn() });
    expect(doc.activeElement).toBe(buttons[2]);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
    expect(durPicker.classList.contains('hidden')).toBe(true);
  });

  it('supports keyboard navigation and focus restoration attributes on Popup Dual-Stream Layout cards', () => {
    const controller = new PopupController();
    const card = (controller as unknown as { createMediaCard: (item: MediaItem) => MockElement }).createMediaCard(
      makeMediaItem({ id: 'ms-1', source: 'mediasite', title: 'Biology Lecture' }),
    );

    const group = card.querySelector('.segmented-control')!;
    const buttons = group.querySelectorAll('.segment-btn');
    expect(group.getAttribute('role')).toBe('radiogroup');
    expect(buttons.length).toBe(4);
    expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(buttons.map((b) => b.getAttribute('data-focus-key'))).toEqual([
      'layout-side-by-side',
      'layout-pip',
      'layout-multi-track',
      'layout-separate',
    ]);
    expect(buttons.every((b) => b.getAttribute('data-focus-item') === 'ms-1')).toBe(true);

    // ArrowLeft wraps from Side-by-Side (index 0) to Separate (index 3)
    buttons[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true, preventDefault: vi.fn() });
    expect(doc.activeElement).toBe(buttons[3]);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, -1, -1, 0]);
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false', 'true']);

    // Home jumps back to Side-by-Side (index 0)
    buttons[3]!.dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true, preventDefault: vi.fn() });
    expect(doc.activeElement).toBe(buttons[0]);
    expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1]);
  });

  it('applies roving tabIndex in Settings applyMediasiteLayout and persists keyboard selection', () => {
    const themeGroup = doc.register(new MockElement('div', 'theme-segmented', doc));
    ['system', 'light', 'dark'].forEach((t, i) => {
      const btn = doc.createElement('button');
      btn.className = i === 0 ? 'segment-btn active' : 'segment-btn';
      btn.setAttribute('data-theme', t);
      btn.setAttribute('aria-checked', i === 0 ? 'true' : 'false');
      themeGroup.appendChild(btn);
    });

    const layoutGroup = doc.register(new MockElement('div', 'mediasite-layout-segmented', doc));
    const layoutBtns = ['side-by-side', 'pip', 'multi-track', 'separate'].map((l, i) => {
      const btn = doc.createElement('button');
      btn.className = i === 0 ? 'segment-btn active' : 'segment-btn';
      btn.setAttribute('data-layout', l);
      btn.setAttribute('aria-checked', i === 0 ? 'true' : 'false');
      layoutGroup.appendChild(btn);
      return btn;
    });

    const controller = new SettingsController();
    (controller as unknown as { bindEvents: () => void }).bindEvents();

    expect(layoutBtns.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(layoutBtns.map((b) => b.getAttribute('tabindex'))).toEqual(['0', '-1', '-1', '-1']);

    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValue({ ok: true } as never);

    // ArrowRight on Mediasite layout moves from side-by-side -> pip and saves setting
    layoutBtns[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, preventDefault: vi.fn() });
    expect(doc.activeElement).toBe(layoutBtns[1]);
    expect(layoutBtns.map((b) => b.tabIndex)).toEqual([-1, 0, -1, -1]);
    expect(layoutBtns.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false', 'false']);
    expect(sendSpy).toHaveBeenCalledWith({
      type: 'setSettings',
      settings: { dualStreamLayout: 'pip' },
    });

    // Direct call to applyMediasiteLayout updates roving tabIndex
    (controller as unknown as { applyMediasiteLayout: (layout: string) => void }).applyMediasiteLayout('separate');
    expect(layoutBtns.map((b) => b.tabIndex)).toEqual([-1, -1, -1, 0]);
    expect(layoutBtns.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false', 'true']);
  });

  it('includes initial roving tabindex attributes in settings/index.html', () => {
    const html = fs.readFileSync(path.resolve(__dirname, '../src/settings/index.html'), 'utf8');
    expect(html).toMatch(/data-theme="system"[^>]*tabindex="0"/);
    expect(html).toMatch(/data-theme="light"[^>]*tabindex="-1"/);
    expect(html).toMatch(/data-theme="dark"[^>]*tabindex="-1"/);
    expect(html).toMatch(/data-layout="side-by-side"[^>]*tabindex="0"/);
    expect(html).toMatch(/data-layout="pip"[^>]*tabindex="-1"/);
    expect(html).toMatch(/data-layout="multi-track"[^>]*tabindex="-1"/);
    expect(html).toMatch(/data-layout="separate"[^>]*tabindex="-1"/);
  });

  it('syncRadioGroupSelection safely handles empty iterables and unknown active elements', () => {
    expect(() => syncRadioGroupSelection([], null)).not.toThrow();

    const a = doc.createElement('button');
    const b = doc.createElement('button');
    const orphan = doc.createElement('button');
    syncRadioGroupSelection(
      [a as unknown as HTMLElement, b as unknown as HTMLElement],
      orphan as unknown as HTMLElement,
    );
    expect(a.tabIndex).toBe(0);
    expect(b.tabIndex).toBe(-1);
    expect(a.getAttribute('aria-checked')).toBe('true');
    expect(b.getAttribute('aria-checked')).toBe('false');
  });
});
