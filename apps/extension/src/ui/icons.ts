/** Shared decorative SVG and select-chevron helpers with WCAG 2.2 SC 1.1.1 attributes. */

export interface DecorativeSvgOptions {
  width: number;
  height: number;
  viewBox?: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number | string;
  content: string;
}

/**
 * Build a decorative `<svg>` markup string that is hidden from assistive
 * technology (`aria-hidden="true"`) and excluded from legacy SVG focus
 * traversal (`focusable="false"`).
 */
export function createDecorativeSvgMarkup(options: DecorativeSvgOptions): string {
  const viewBox = options.viewBox ?? '0 0 24 24';
  const fill = options.fill ?? 'none';
  const stroke = options.stroke ?? 'currentColor';
  const strokeWidth = options.strokeWidth !== undefined ? ` stroke-width="${options.strokeWidth}"` : '';
  return `<svg width="${options.width}" height="${options.height}" viewBox="${viewBox}" fill="${fill}" stroke="${stroke}"${strokeWidth} aria-hidden="true" focusable="false">${options.content}</svg>`;
}

export function chevronIconSvg(): string {
  return createDecorativeSvgMarkup({
    width: 10,
    height: 10,
    strokeWidth: 2.5,
    content: '<polyline points="6 9 12 15 18 9"/>',
  });
}

export function videoFallbackIconSvg(): string {
  return createDecorativeSvgMarkup({
    width: 24,
    height: 24,
    strokeWidth: 2,
    content:
      '<rect x="2" y="4" width="20" height="16" rx="4"/><polygon points="10 9 16 12 10 15 10 9" fill="currentColor" fill-opacity="0.3"/>',
  });
}

export function downloadIconSvg(): string {
  return createDecorativeSvgMarkup({
    width: 14,
    height: 14,
    strokeWidth: 2.5,
    content: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  });
}

export function recordIconSvg(): string {
  return createDecorativeSvgMarkup({
    width: 14,
    height: 14,
    strokeWidth: 2.5,
    content: '<circle cx="12" cy="12" r="6" fill="currentColor"/>',
  });
}

export function removeIconSvg(): string {
  return createDecorativeSvgMarkup({
    width: 14,
    height: 14,
    strokeWidth: 2,
    content:
      '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  });
}

/** Create a decorative `.select-chevron` wrapper span with an accessible-hidden SVG icon. */
export function createSelectChevron(): HTMLSpanElement {
  const chevron = document.createElement('span');
  chevron.className = 'select-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.innerHTML = chevronIconSvg();
  return chevron;
}
