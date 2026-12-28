import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindSegmentedControl, setSegmentedControlActive } from '../src/ui/segmented-control.ts';

interface MockKeyEvent {
  type: string;
  key?: string;
  target?: unknown;
  currentTarget?: unknown;
  defaultPrevented?: boolean;
  preventDefault?: () => void;
}

interface MockButton {
  id: string;
  tabIndex: number;
  focused: boolean;
  attributes: Map<string, string>;
  listeners: Map<string, ((e?: unknown) => void)[]>;
  classList: {
    add: (...tokens: string[]) => void;
    remove: (...tokens: string[]) => void;
    toggle: (token: string, force?: boolean) => boolean;
    contains: (token: string) => boolean;
  };
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  addEventListener: (event: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (event: MockKeyEvent) => void;
  focus: () => void;
  click?: () => void;
}

function createMockButton(id: string, valueAttr: string, value: string, includeClick = true): MockButton {
  const classes = new Set<string>(['segment-btn']);
  const attributes = new Map<string, string>([[valueAttr, value]]);
  const listeners = new Map<string, ((e?: unknown) => void)[]>();

  const btn: MockButton = {
    id,
    tabIndex: 0,
    focused: false,
    attributes,
    listeners,
    classList: {
      add: (...tokens: string[]) => tokens.forEach((t) => classes.add(t)),
      remove: (...tokens: string[]) => tokens.forEach((t) => classes.delete(t)),
      toggle: (token: string, force?: boolean) => {
        if (force === true) {
          classes.add(token);
          return true;
        }
        if (force === false) {
          classes.delete(token);
          return false;
        }
        if (classes.has(token)) {
          classes.delete(token);
          return false;
        }
        classes.add(token);
        return true;
      },
      contains: (token: string) => classes.has(token),
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, val: string) => attributes.set(name, val),
    addEventListener: (event: string, fn: (e?: unknown) => void) => {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    dispatchEvent: (event: MockKeyEvent) => {
      const list = listeners.get(event.type) || [];
      for (const fn of list) fn({ currentTarget: btn, target: btn, ...event });
    },
    focus: () => {
      btn.focused = true;
    },
  };

  if (includeClick) {
    btn.click = () => {
      btn.dispatchEvent({ type: 'click' });
    };
  }

  return btn;
}

function setupSegmentedDom(containerId: string, valueAttr: string, values: string[], includeClick = true) {
  const containerListeners = new Map<string, ((e?: unknown) => void)[]>();
  const container = {
    id: containerId,
    addEventListener: (event: string, fn: (e?: unknown) => void) => {
      const list = containerListeners.get(event) || [];
      list.push(fn);
      containerListeners.set(event, list);
    },
    dispatchEvent: (event: MockKeyEvent) => {
      const list = containerListeners.get(event.type) || [];
      for (const fn of list) fn(event);
    },
  };

  const buttons = values.map((val, idx) => createMockButton(`${containerId}-btn-${idx}`, valueAttr, val, includeClick));

  const mockDocument = {
    activeElement: null as MockButton | null,
    getElementById: (id: string) => (id === containerId ? container : null),
    querySelectorAll: (selector: string) => (selector === `#${containerId} .segment-btn` ? buttons : []),
  };

  for (const btn of buttons) {
    const originalFocus = btn.focus;
    btn.focus = () => {
      originalFocus();
      mockDocument.activeElement = btn;
    };
  }

  (globalThis as unknown as { document: unknown }).document = mockDocument;
  return { container, buttons, mockDocument };
}

describe('segmented-control helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handles click selection and horizontal arrow wrapping', () => {
    const { buttons } = setupSegmentedDom('filter-tabs', 'data-filter', ['all', 'active', 'completed']);
    const selected: string[] = [];

    bindSegmentedControl({
      containerId: 'filter-tabs',
      valueAttr: 'data-filter',
      allowVerticalKeys: false,
      onSelect: (value) => {
        selected.push(value);
        setSegmentedControlActive('filter-tabs', 'data-filter', value, 'aria-selected');
      },
    });

    buttons[0]!.click!();
    expect(selected).toEqual(['all']);

    // ArrowRight wraps from last to first
    const rightEvt: MockKeyEvent = {
      type: 'keydown',
      key: 'ArrowRight',
      preventDefault: vi.fn(),
    };
    buttons[2]!.dispatchEvent(rightEvt);
    expect(rightEvt.preventDefault).toHaveBeenCalled();
    expect(buttons[0]!.focused).toBe(true);
    expect(selected).toEqual(['all', 'all']);

    // ArrowLeft wraps from first to last
    const leftEvt: MockKeyEvent = {
      type: 'keydown',
      key: 'ArrowLeft',
      preventDefault: vi.fn(),
    };
    buttons[0]!.dispatchEvent(leftEvt);
    expect(leftEvt.preventDefault).toHaveBeenCalled();
    expect(buttons[2]!.focused).toBe(true);
    expect(selected).toEqual(['all', 'all', 'completed']);

    // Home and End jump to bounds
    buttons[1]!.dispatchEvent({ type: 'keydown', key: 'Home', preventDefault: vi.fn() });
    expect(selected.at(-1)).toBe('all');
    buttons[0]!.dispatchEvent({ type: 'keydown', key: 'End', preventDefault: vi.fn() });
    expect(selected.at(-1)).toBe('completed');
  });

  it('gates ArrowUp and ArrowDown based on allowVerticalKeys', () => {
    const horizontal = setupSegmentedDom('filter-tabs', 'data-filter', ['all', 'active']);
    const horizontalSelected: string[] = [];
    bindSegmentedControl({
      containerId: 'filter-tabs',
      valueAttr: 'data-filter',
      allowVerticalKeys: false,
      onSelect: (value) => horizontalSelected.push(value),
    });

    horizontal.buttons[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: vi.fn() });
    horizontal.buttons[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowUp', preventDefault: vi.fn() });
    horizontal.container.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: vi.fn() });
    horizontal.container.dispatchEvent({ type: 'keydown', key: 'ArrowUp', preventDefault: vi.fn() });
    expect(horizontalSelected).toEqual([]);

    const fourWay = setupSegmentedDom('theme-segmented', 'data-theme', ['system', 'light', 'dark']);
    const fourWaySelected: string[] = [];
    bindSegmentedControl({
      containerId: 'theme-segmented',
      valueAttr: 'data-theme',
      allowVerticalKeys: true,
      onSelect: (value) => {
        fourWaySelected.push(value);
        setSegmentedControlActive('theme-segmented', 'data-theme', value, 'aria-checked');
      },
    });

    fourWay.buttons[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: vi.fn() });
    expect(fourWaySelected).toEqual(['light']);
    fourWay.buttons[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowUp', preventDefault: vi.fn() });
    expect(fourWaySelected).toEqual(['light', 'dark']);
  });

  it('handles container keydown and ignores already defaultPrevented events', () => {
    const { container, buttons } = setupSegmentedDom('theme-segmented', 'data-theme', ['system', 'light', 'dark']);
    const selected: string[] = [];
    bindSegmentedControl({
      containerId: 'theme-segmented',
      valueAttr: 'data-theme',
      allowVerticalKeys: true,
      onSelect: (value) => {
        selected.push(value);
        setSegmentedControlActive('theme-segmented', 'data-theme', value, 'aria-checked');
      },
    });

    setSegmentedControlActive('theme-segmented', 'data-theme', 'light', 'aria-checked');

    // Bubbled event already handled by a button should be ignored
    container.dispatchEvent({ type: 'keydown', key: 'ArrowRight', defaultPrevented: true });
    expect(selected).toEqual([]);

    // Direct container keydown advances from the active button
    container.dispatchEvent({ type: 'keydown', key: 'ArrowRight', defaultPrevented: false, preventDefault: vi.fn() });
    expect(selected).toEqual(['dark']);
    expect(buttons[2]!.focused).toBe(true);
  });

  it('falls back to dispatchEvent when mock buttons lack click() and when global Event is undefined', () => {
    const { buttons } = setupSegmentedDom('layout-segmented', 'data-layout', ['side-by-side', 'pip'], false);
    const selected: string[] = [];
    bindSegmentedControl({
      containerId: 'layout-segmented',
      valueAttr: 'data-layout',
      allowVerticalKeys: true,
      onSelect: (value) => selected.push(value),
    });

    buttons[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault: vi.fn() });
    expect(selected).toEqual(['pip']);

    const originalEvent = globalThis.Event;
    try {
      (globalThis as unknown as { Event: unknown }).Event = undefined;
      buttons[1]!.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault: vi.fn() });
      expect(selected).toEqual(['pip', 'side-by-side']);
    } finally {
      (globalThis as unknown as { Event: unknown }).Event = originalEvent;
    }
  });

  it('updates active class, ARIA attribute, and roving tabIndex via setSegmentedControlActive', () => {
    const { buttons } = setupSegmentedDom('filter-tabs', 'data-filter', ['all', 'active', 'failed']);

    const activeTab = setSegmentedControlActive('filter-tabs', 'data-filter', 'active', 'aria-selected');
    expect(activeTab).toBe(buttons[1]);
    expect(buttons.map((b) => b.classList.contains('active'))).toEqual([false, true, false]);
    expect(buttons.map((b) => b.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);

    const missing = setSegmentedControlActive('filter-tabs', 'data-filter', 'nonexistent', 'aria-checked');
    expect(missing).toBeNull();
    expect(buttons.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false']);
  });
});
