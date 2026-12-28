/**
 * Shared WAI-ARIA Radio Group helper for segmented controls.
 *
 * Implements roving tabindex (`0` on the checked radio, `-1` on unchecked
 * radios), `role="radiogroup"` / `role="radio"`, `aria-checked`, and
 * delegated keyboard navigation (`ArrowRight`, `ArrowDown`, `ArrowLeft`,
 * `ArrowUp`, `Home`, `End` with wrap-around).
 */

export interface RadioGroupOptions {
  /** Selector used to locate radio items inside the container. Defaults to `.segment-btn`. */
  itemSelector?: string;
  /** Optional initial active item. Falls back to `[aria-checked="true"]`, `.active`, or the first item. */
  initialActive?: HTMLElement | null;
  /** Invoked whenever a radio item is selected via pointer click or keyboard navigation. */
  onSelect: (selected: HTMLElement) => void;
}

export interface RadioGroupController {
  /** Updates `.active`, `aria-checked`, and roving `tabIndex` across the group. */
  syncSelection(active: HTMLElement | null): void;
  /** Returns the current radio items within the group. */
  getItems(): HTMLElement[];
}

/**
 * Synchronizes `.active`, `aria-checked`, and roving `tabIndex` (`0` for the
 * checked option, `-1` for all other options) across a collection of radio items.
 */
export function syncRadioGroupSelection(items: Iterable<HTMLElement>, active: HTMLElement | null): void {
  const list = Array.from(items);
  if (list.length === 0) return;

  const resolvedActive = active && list.includes(active) ? active : list[0]!;
  for (const item of list) {
    const isActive = item === resolvedActive;
    if (isActive) {
      item.classList.add('active');
    } else {
      item.classList.remove('active');
    }
    item.setAttribute('aria-checked', isActive ? 'true' : 'false');
    item.tabIndex = isActive ? 0 : -1;
    item.setAttribute('tabindex', isActive ? '0' : '-1');
  }
}

function resolveCurrentIndex(items: HTMLElement[], event: Event): number {
  const rawTarget = (event as { target?: unknown }).target as HTMLElement | null | undefined;
  let cursor: HTMLElement | null | undefined = rawTarget;
  while (cursor) {
    const idx = items.indexOf(cursor);
    if (idx >= 0) return idx;
    cursor = cursor.parentElement;
  }

  if (typeof document !== 'undefined' && document.activeElement) {
    const activeIdx = items.indexOf(document.activeElement as HTMLElement);
    if (activeIdx >= 0) return activeIdx;
  }

  const checkedIdx = items.findIndex(
    (item) => item.getAttribute('aria-checked') === 'true' || item.classList.contains('active'),
  );
  return checkedIdx >= 0 ? checkedIdx : 0;
}

/**
 * Initializes an ARIA radio group on `container` with roving tabindex and a
 * single delegated `keydown` listener for arrow/Home/End navigation.
 */
export function initRadioGroup(container: HTMLElement, options: RadioGroupOptions): RadioGroupController {
  const selector = options.itemSelector ?? '.segment-btn';
  const getItems = (): HTMLElement[] => Array.from(container.querySelectorAll<HTMLElement>(selector));

  container.setAttribute('role', 'radiogroup');

  const initialItems = getItems();
  for (const item of initialItems) {
    item.setAttribute('role', 'radio');
  }

  const initialActive =
    (options.initialActive && initialItems.includes(options.initialActive) ? options.initialActive : null) ??
    initialItems.find((item) => item.getAttribute('aria-checked') === 'true') ??
    initialItems.find((item) => item.classList.contains('active')) ??
    initialItems[0] ??
    null;

  const syncSelection = (active: HTMLElement | null): void => {
    syncRadioGroupSelection(getItems(), active);
  };

  syncSelection(initialActive);

  for (const item of initialItems) {
    item.addEventListener('click', () => {
      syncSelection(item);
      options.onSelect(item);
    });
  }

  container.addEventListener('keydown', (event: Event) => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.defaultPrevented || keyEvent.altKey || keyEvent.ctrlKey || keyEvent.metaKey) return;

    const items = getItems();
    if (items.length === 0) return;

    const currentIndex = resolveCurrentIndex(items, event);
    let targetIndex = -1;

    switch (keyEvent.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        targetIndex = (currentIndex + 1) % items.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        targetIndex = (currentIndex - 1 + items.length) % items.length;
        break;
      case 'Home':
        targetIndex = 0;
        break;
      case 'End':
        targetIndex = items.length - 1;
        break;
      default:
        return;
    }

    const target = items[targetIndex];
    if (!target) return;

    keyEvent.preventDefault?.();
    syncSelection(target);
    target.focus?.();
    options.onSelect(target);
  });

  return {
    syncSelection,
    getItems,
  };
}
