/**
 * Accessibility helpers for WCAG 2.2 SC 2.5.3 (Label in Name, Level A).
 *
 * Ensures accessible names start with the exact visible button label when
 * additional screen-reader context is provided (Technique G208), or fall back
 * directly to the visible label when no extra context is needed (Technique G211).
 */

export interface AriaLabelTarget {
  setAttribute(name: string, value: string): void;
  removeAttribute?(name: string): void;
}

/**
 * Formats an accessible label that begins with the exact visible label text.
 * Returns `${visibleLabel}: ${context}` when non-empty context is provided,
 * and `visibleLabel` otherwise.
 */
export function formatAccessibleLabel(visibleLabel: string, context?: string): string {
  const label = visibleLabel.trim();
  const detail = context?.trim();
  return detail ? `${label}: ${detail}` : label;
}

/**
 * Sets `aria-label` to `${visibleLabel}: ${context}` when context is present
 * (Technique G208), or removes `aria-label` so the button's visible text serves
 * directly as its accessible name (Technique G211).
 */
export function setAccessibleButtonLabel(button: AriaLabelTarget, visibleLabel: string, context?: string): void {
  const detail = context?.trim();
  if (detail) {
    button.setAttribute('aria-label', formatAccessibleLabel(visibleLabel, detail));
  } else {
    button.removeAttribute?.('aria-label');
  }
}
