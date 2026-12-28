/** Shared segmented control keyboard navigation and ARIA state helpers. */

export interface SegmentedControlOptions {
  containerId: string;
  valueAttr: string;
  allowVerticalKeys?: boolean;
  onSelect: (value: string, button: HTMLButtonElement) => void;
}

function activateButton(button: HTMLButtonElement | undefined): void {
  if (!button) return;
  button.focus?.();
  if (typeof button.click === 'function') {
    button.click();
  } else if (typeof button.dispatchEvent === 'function') {
    const evt = typeof Event !== 'undefined' ? new Event('click') : ({ type: 'click' } as unknown as Event);
    button.dispatchEvent(evt);
  }
}

function resolveTargetIndex(key: string, currentIndex: number, length: number, allowVerticalKeys: boolean): number {
  if (length <= 0) return -1;
  if (key === 'ArrowRight' || (allowVerticalKeys && key === 'ArrowDown')) {
    return (currentIndex + 1) % length;
  }
  if (key === 'ArrowLeft' || (allowVerticalKeys && key === 'ArrowUp')) {
    return (currentIndex - 1 + length) % length;
  }
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return -1;
}

export function bindSegmentedControl(options: SegmentedControlOptions): void {
  const { containerId, valueAttr, allowVerticalKeys = false, onSelect } = options;
  const selector = `#${containerId} .segment-btn`;
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(selector));

  buttons.forEach((btn, index) => {
    btn.addEventListener('click', (e) => {
      const target = ((e as Event | undefined)?.currentTarget || btn) as HTMLElement;
      const value = target.getAttribute(valueAttr);
      if (!value) return;
      onSelect(value, btn);
    });

    btn.addEventListener('keydown', (e: Event) => {
      const keyEvent = e as KeyboardEvent;
      const targetIndex = resolveTargetIndex(keyEvent.key, index, buttons.length, allowVerticalKeys);
      if (targetIndex >= 0) {
        keyEvent.preventDefault?.();
        activateButton(buttons[targetIndex]);
      }
    });
  });

  const container = document.getElementById(containerId);
  container?.addEventListener('keydown', (e: Event) => {
    const keyEvent = e as KeyboardEvent;
    if (keyEvent.defaultPrevented) return;
    const currentButtons = buttons.length
      ? buttons
      : Array.from(document.querySelectorAll<HTMLButtonElement>(selector));
    if (!currentButtons.length) return;

    const targetEl = keyEvent.target as HTMLElement | null;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    let currentIdx = currentButtons.findIndex((b) => b === targetEl || b === activeEl);
    if (currentIdx < 0) currentIdx = currentButtons.findIndex((b) => b.classList.contains('active'));
    if (currentIdx < 0) currentIdx = 0;

    const targetIndex = resolveTargetIndex(keyEvent.key, currentIdx, currentButtons.length, allowVerticalKeys);
    if (targetIndex >= 0) {
      keyEvent.preventDefault?.();
      activateButton(currentButtons[targetIndex]);
    }
  });
}

export function setSegmentedControlActive(
  containerId: string,
  valueAttr: string,
  activeValue: string,
  ariaAttr: 'aria-checked' | 'aria-selected' = 'aria-checked',
  buttons?: Iterable<HTMLButtonElement>,
): HTMLButtonElement | null {
  const targets = buttons ?? document.querySelectorAll<HTMLButtonElement>(`#${containerId} .segment-btn`);
  let activeButton: HTMLButtonElement | null = null;
  for (const btn of targets) {
    const active = btn.getAttribute(valueAttr) === activeValue;
    btn.classList.toggle('active', active);
    btn.setAttribute(ariaAttr, active ? 'true' : 'false');
    btn.tabIndex = active ? 0 : -1;
    if (active) activeButton = btn;
  }
  return activeButton;
}
