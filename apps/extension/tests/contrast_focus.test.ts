import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function sRGBtoLin(colorChannel: number): number {
  if (colorChannel <= 0.04045) return colorChannel / 12.92;
  return Math.pow((colorChannel + 0.055) / 1.055, 2.4);
}

function hexToLuminance(hex: string): number {
  hex = hex.replace('#', '');
  const r = sRGBtoLin(parseInt(hex.substring(0, 2), 16) / 255);
  const g = sRGBtoLin(parseInt(hex.substring(2, 4), 16) / 255);
  const b = sRGBtoLin(parseInt(hex.substring(4, 6), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  hex = hex.replace('#', '');
  return {
    r: parseInt(hex.substring(0, 2), 16),
    g: parseInt(hex.substring(2, 4), 16),
    b: parseInt(hex.substring(4, 6), 16),
  };
}

function compositeRgbaOverHex(r: number, g: number, b: number, a: number, bgHex: string): string {
  const bg = hexToRgb(bgHex);
  const cr = Math.round(r * a + bg.r * (1 - a));
  const cg = Math.round(g * a + bg.g * (1 - a));
  const cb = Math.round(b * a + bg.b * (1 - a));
  return '#' + [cr, cg, cb].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function contrastRatio(hex1: string, hex2: string): number {
  const l1 = hexToLuminance(hex1);
  const l2 = hexToLuminance(hex2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('TASK-P1-05: WCAG 2.1 AA Contrast Ratios & Focus Rings', () => {
  const tokensPath = path.resolve(__dirname, '../src/styles/tokens.css');
  const componentsPath = path.resolve(__dirname, '../src/styles/components.css');
  const glassPath = path.resolve(__dirname, '../src/styles/glass.css');
  const tokensCss = fs.readFileSync(tokensPath, 'utf8');
  const componentsCss = fs.readFileSync(componentsPath, 'utf8');
  const glassCss = fs.readFileSync(glassPath, 'utf8');

  it('verifies --text-tertiary meets or exceeds WCAG 2.1 AA 4.5:1 contrast against light canvas and dark surface', () => {
    const match = /--text-tertiary:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(tokensCss);
    expect(match).not.toBeNull();
    const lightTertiary = match![1]!;
    const darkTertiary = match![2]!;

    expect(lightTertiary.toLowerCase()).toBe('#59595e');
    expect(darkTertiary.toLowerCase()).toBe('#8e8e93');

    // Contrast against light canvas #f5f5f7
    const lightRatio = contrastRatio('#f5f5f7', lightTertiary);
    expect(lightRatio).toBeGreaterThanOrEqual(4.5);

    // Contrast against dark surface #1c1c1e
    const darkSurfaceRatio = contrastRatio('#1c1c1e', darkTertiary);
    expect(darkSurfaceRatio).toBeGreaterThanOrEqual(4.5);

    // Contrast against dark canvas #000000
    const darkCanvasRatio = contrastRatio('#000000', darkTertiary);
    expect(darkCanvasRatio).toBeGreaterThanOrEqual(4.5);
  });

  it('verifies all text/bg color token combinations in light and dark mode meet or exceed 4.5:1 contrast', () => {
    const primaryMatch = /--text-primary:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(
      tokensCss,
    );
    const secondaryMatch = /--text-secondary:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(
      tokensCss,
    );
    const tertiaryMatch = /--text-tertiary:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(
      tokensCss,
    );

    expect(primaryMatch).not.toBeNull();
    expect(secondaryMatch).not.toBeNull();
    expect(tertiaryMatch).not.toBeNull();

    const lightPrimary = primaryMatch![1]!;
    const darkPrimary = primaryMatch![2]!;
    const lightSecondary = secondaryMatch![1]!;
    const darkSecondary = secondaryMatch![2]!;
    const lightTertiary = tertiaryMatch![1]!;
    const darkTertiary = tertiaryMatch![2]!;

    // Light mode text vs canvas (#f5f5f7), surface-elevated (#ffffff), surface-secondary (#f2f2f7)
    const lightBgs = ['#f5f5f7', '#ffffff', '#f2f2f7'];
    for (const bg of lightBgs) {
      expect(contrastRatio(bg, lightPrimary)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(bg, lightSecondary)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(bg, lightTertiary)).toBeGreaterThanOrEqual(4.5);
    }

    // Dark mode text vs canvas (#000000) and surface-secondary (#1c1c1e)
    const darkBgs = ['#000000', '#1c1c1e'];
    for (const bg of darkBgs) {
      expect(contrastRatio(bg, darkPrimary)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(bg, darkSecondary)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(bg, darkTertiary)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('verifies font size tokens and focus ring definitions on interactive components and glass elements', () => {
    // 1. Font size tokens
    expect(tokensCss).toMatch(/--text-2xs:\s*11px;/);
    expect(tokensCss).toMatch(/--text-xs:\s*12px;/);

    // 2. Focus ring token exists
    expect(tokensCss).toContain('--accent-ring:');

    // 3. Components have :focus-visible rules with outline: none and box-shadow with accent-ring
    expect(componentsCss).toContain(':focus-visible');
    expect(componentsCss).toContain('var(--accent-ring)');
    expect(componentsCss).toMatch(/box-shadow:\s*0 0 0 2px var\(--accent-ring\);/);
    expect(componentsCss).toContain('@media (forced-colors: active)');

    // 4. Glass input focus-visible rules
    expect(glassCss).toContain('.glass-input:focus-visible');
    expect(glassCss).toContain('var(--accent-ring)');
    expect(glassCss).toContain('@media (forced-colors: active)');
  });

  it('verifies WCAG 2.2 AA status colors meet >= 4.5:1 contrast in light and dark modes', () => {
    const greenMatch = /--status-green:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(
      tokensCss,
    );
    const orangeMatch = /--status-orange:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(
      tokensCss,
    );
    const redMatch = /--status-red:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(tokensCss);

    expect(greenMatch).not.toBeNull();
    expect(orangeMatch).not.toBeNull();
    expect(redMatch).not.toBeNull();

    const lightGreen = greenMatch![1]!;
    const darkGreen = greenMatch![2]!;
    const lightOrange = orangeMatch![1]!;
    const darkOrange = orangeMatch![2]!;
    const lightRed = redMatch![1]!;
    const darkRed = redMatch![2]!;

    // Light mode text vs canvas #f5f5f7 and surface #ffffff
    expect(contrastRatio('#f5f5f7', lightGreen)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', lightGreen)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#f5f5f7', lightOrange)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', lightOrange)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#f5f5f7', lightRed)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', lightRed)).toBeGreaterThanOrEqual(4.5);

    // Dark mode text vs dark canvas #000000 and dark surface #1c1c1e
    expect(contrastRatio('#000000', darkGreen)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#1c1c1e', darkGreen)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#000000', darkOrange)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#1c1c1e', darkOrange)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#000000', darkRed)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#1c1c1e', darkRed)).toBeGreaterThanOrEqual(4.5);
  });

  it('verifies primary button accent contrast in dark mode meets >= 4.5:1 with white text', () => {
    const accentMatch = /--accent:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(tokensCss);
    expect(accentMatch).not.toBeNull();
    const lightAccent = accentMatch![1]!;
    const darkAccent = accentMatch![2]!;

    // White text on accent
    expect(contrastRatio('#ffffff', lightAccent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', darkAccent)).toBeGreaterThanOrEqual(4.5);
  });

  it('verifies stream badges (Mediasite & DASH) have >= 4.5:1 text contrast across all gradient stops', () => {
    // Mediasite gradient stops: #ff8008 and #ffc837 with dark text #0f172a
    expect(contrastRatio('#0f172a', '#ff8008')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#0f172a', '#ffc837')).toBeGreaterThanOrEqual(4.5);

    // DASH gradient stops: #38bdf8 and #00dfd8 with dark text #0f172a
    expect(contrastRatio('#0f172a', '#38bdf8')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#0f172a', '#00dfd8')).toBeGreaterThanOrEqual(4.5);

    // In components.css, verify badge-dash and badge-mediasite use #0f172a
    expect(componentsCss).toMatch(/\.badge-dash\s*\{[^}]*color:\s*#0f172a/);
    expect(componentsCss).toMatch(/\.badge-mediasite\s*\{[^}]*color:\s*#0f172a/);
  });

  it('verifies WCAG 2.2 AA target size (minimum 24px) on interactive elements', () => {
    const popupCssPath = path.resolve(__dirname, '../src/popup/style.css');
    const settingsCssPath = path.resolve(__dirname, '../src/settings/style.css');
    const popupCss = fs.readFileSync(popupCssPath, 'utf8');
    const settingsCss = fs.readFileSync(settingsCssPath, 'utf8');

    // .status-pill has min-height: 24px
    expect(componentsCss).toMatch(/\.status-pill\s*\{[^}]*min-height:\s*24px;/);

    // .btn-sm has min-height: 24px
    expect(componentsCss).toMatch(/\.btn-sm\s*\{[^}]*min-height:\s*24px;/);

    // #btn-download-all has min-height: 24px
    expect(popupCss).toMatch(/#btn-download-all\s*\{[^}]*min-height:\s*24px;/);

    // .btn-text-action (#btn-refresh-media) has min-height: 24px and min-width: 24px
    expect(popupCss).toMatch(/\.btn-text-action\s*\{[^}]*min-height:\s*24px;/);
    expect(popupCss).toMatch(/\.btn-text-action\s*\{[^}]*min-width:\s*24px;/);

    // .token-chip in settings/style.css has min-height: 24px
    expect(settingsCss).toMatch(/\.token-chip\s*\{[^}]*min-height:\s*24px;/);
  });

  it('verifies --text-accent achieves >= 4.5:1 across light and dark surfaces', () => {
    const match = /--text-accent:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(tokensCss);
    expect(match).not.toBeNull();
    const light = match![1]!;
    const dark = match![2]!;

    // Light text-accent (#0055b3) vs light surfaces
    for (const bg of ['#ffffff', '#f5f5f7', '#f2f2f7']) {
      expect(contrastRatio(bg, light)).toBeGreaterThanOrEqual(4.5);
    }

    // Dark text-accent (#4da3ff) vs dark surfaces
    for (const bg of ['#000000', '#1c1c1e', '#2c2c2e']) {
      expect(contrastRatio(bg, dark)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('verifies --badge-hls has >= 4.5:1 contrast on both gradient stops with #ffffff text', () => {
    const match =
      /--badge-hls:\s*linear-gradient\(135deg,\s*(#[0-9a-fA-F]{6})\s*0%,\s*(#[0-9a-fA-F]{6})\s*100%\);/.exec(tokensCss);
    expect(match).not.toBeNull();
    const stop0 = match![1]!;
    const stop1 = match![2]!;

    expect(stop1.toLowerCase()).toBe('#d9006c');
    expect(contrastRatio('#ffffff', stop0)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', stop1)).toBeGreaterThanOrEqual(4.5);
  });

  it('verifies focus ring --accent-ring achieves >= 3:1 appearance contrast against adjacent surfaces', () => {
    // --accent-ring: light-dark(rgba(0, 113, 227, 0.8), rgba(77, 163, 255, 0.75));
    const match =
      /--accent-ring:\s*light-dark\(rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\),\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)\);/.exec(
        tokensCss,
      );
    expect(match).not.toBeNull();

    const lightR = parseInt(match![1]!, 10);
    const lightG = parseInt(match![2]!, 10);
    const lightB = parseInt(match![3]!, 10);
    const lightA = parseFloat(match![4]!);

    const darkR = parseInt(match![5]!, 10);
    const darkG = parseInt(match![6]!, 10);
    const darkB = parseInt(match![7]!, 10);
    const darkA = parseFloat(match![8]!);

    // Light mode focus ring on light surfaces (>= 3.0:1)
    for (const bg of ['#ffffff', '#f5f5f7', '#f2f2f7']) {
      const blended = compositeRgbaOverHex(lightR, lightG, lightB, lightA, bg);
      expect(contrastRatio(blended, bg)).toBeGreaterThanOrEqual(3.0);
    }

    // Dark mode focus ring on dark surfaces (>= 3.0:1)
    for (const bg of ['#000000', '#1c1c1e', '#2c2c2e']) {
      const blended = compositeRgbaOverHex(darkR, darkG, darkB, darkA, bg);
      expect(contrastRatio(blended, bg)).toBeGreaterThanOrEqual(3.0);
    }
  });

  it('verifies dark mode composited status-red pill achieves >= 4.5:1 contrast', () => {
    const redMatch = /--status-red:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(tokensCss);
    const redBgMatch =
      /--status-red-bg:\s*light-dark\(rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\),\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)\);/.exec(
        tokensCss,
      );
    expect(redMatch).not.toBeNull();
    expect(redBgMatch).not.toBeNull();

    const darkRedText = redMatch![2]!;
    expect(darkRedText.toLowerCase()).toBe('#ff6961');

    const darkBgR = parseInt(redBgMatch![5]!, 10);
    const darkBgG = parseInt(redBgMatch![6]!, 10);
    const darkBgB = parseInt(redBgMatch![7]!, 10);
    const darkBgA = parseFloat(redBgMatch![8]!);

    // Composited background on dark surface #1c1c1e
    const compositedBg = compositeRgbaOverHex(darkBgR, darkBgG, darkBgB, darkBgA, '#1c1c1e');
    const ratio = contrastRatio(darkRedText, compositedBg);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });

  it('verifies the dark-mode switch knob reaches >= 3:1 against the on-state track', () => {
    const switchMatch = /--switch-on:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(tokensCss);
    expect(switchMatch).not.toBeNull();
    const lightTrack = switchMatch![1]!;
    const darkTrack = switchMatch![2]!;

    expect(contrastRatio('#ffffff', lightTrack)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio('#ffffff', darkTrack)).toBeGreaterThanOrEqual(3);
    // The track must also stand out from the dark settings surface.
    expect(contrastRatio('#1c1c1e', darkTrack)).toBeGreaterThanOrEqual(3);

    const settingsCssPath = path.resolve(__dirname, '../src/settings/style.css');
    const settingsCss = fs.readFileSync(settingsCssPath, 'utf8');
    expect(settingsCss).toMatch(/input:checked \+ \.slider\s*\{[^}]*background-color:\s*var\(--switch-on\)/);
  });

  it('verifies the switch off-state track reaches >= 3:1 against light and dark surfaces', () => {
    const switchMatch = /--switch-off:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(
      tokensCss,
    );
    expect(switchMatch).not.toBeNull();
    const lightTrack = switchMatch![1]!;
    const darkTrack = switchMatch![2]!;

    // Light surfaces: canvas, elevated surface, and secondary surface.
    for (const bg of ['#f5f5f7', '#ffffff', '#f2f2f7']) {
      expect(contrastRatio(bg, lightTrack)).toBeGreaterThanOrEqual(3);
    }
    // Dark surfaces: canvas, surface, and elevated surface.
    for (const bg of ['#000000', '#1c1c1e', '#2c2c2e']) {
      expect(contrastRatio(bg, darkTrack)).toBeGreaterThanOrEqual(3);
    }
    // The white knob must remain distinguishable from the off-state track.
    expect(contrastRatio('#ffffff', lightTrack)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio('#ffffff', darkTrack)).toBeGreaterThanOrEqual(3);

    const settingsCssPath = path.resolve(__dirname, '../src/settings/style.css');
    const settingsCss = fs.readFileSync(settingsCssPath, 'utf8');
    expect(settingsCss).toMatch(/\.slider\s*\{[^}]*background-color:\s*var\(--switch-off\)/);
    expect(settingsCss).toMatch(/\.slider\s*\{[^}]*border:\s*1px solid var\(--switch-off\)/);
  });

  it('verifies 380px horizontal viewport safety layout rules in popup/style.css', () => {
    const popupCssPath = path.resolve(__dirname, '../src/popup/style.css');
    const popupCss = fs.readFileSync(popupCssPath, 'utf8');

    expect(popupCss).toMatch(/body\s*\{[^}]*width:\s*380px;/);
    expect(popupCss).toMatch(/\.popup-container\s*\{[^}]*max-width:\s*380px;/);
    expect(popupCss).toMatch(/\.section-header\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(popupCss).toMatch(/\.select-all-container\s*\{[^}]*min-height:\s*24px;/);
    expect(popupCss).toMatch(/#btn-download-all\s*\{[^}]*white-space:\s*nowrap;/);
    expect(popupCss).toMatch(/\.btn-text-action\s*\{[^}]*white-space:\s*nowrap;/);
  });

  it('preserves >= 3:1 focus rings on invalid inputs and adds forced-colors outlines on token chips', () => {
    const settingsCssPath = path.resolve(__dirname, '../src/settings/style.css');
    const settingsCss = fs.readFileSync(settingsCssPath, 'utf8');

    // Invalid glass inputs must preserve the red error border while restoring var(--accent-ring) on focus
    expect(settingsCss).toMatch(
      /\.glass-input\[aria-invalid='true'\]:focus,\s*\.glass-input\[aria-invalid='true'\]:focus-visible\s*\{[^}]*border-color:\s*var\(--status-red\);[^}]*box-shadow:\s*0 0 0 2px var\(--accent-ring\);/,
    );

    // Token chips must have a forced-colors: active Highlight outline fallback
    const forcedColorsBlocks = [
      ...settingsCss.matchAll(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/g),
    ].map((m) => m[1] ?? '');
    expect(
      forcedColorsBlocks.some((block) =>
        /\.token-chip:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight;[^}]*outline-offset:\s*2px;/.test(block),
      ),
    ).toBe(true);
  });

  it('verifies segmented control container and active state borders achieve >= 3:1 non-text contrast', () => {
    // Segmented control uses --border-control, inactive segments reserve 1px border, active pill uses --border-focus
    expect(componentsCss).toMatch(/\.segmented-control\s*\{[^}]*border:\s*1px solid var\(--border-control\);/);
    expect(componentsCss).toMatch(/\.segment-btn\s*\{[^}]*border:\s*1px solid transparent;/);
    expect(componentsCss).toMatch(/\.segment-btn\.active\s*\{[^}]*border-color:\s*var\(--border-focus\);/);

    // Forced-colors fallback keeps active pill visible
    const forcedColorsBlock = /@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/.exec(componentsCss);
    expect(forcedColorsBlock).not.toBeNull();
    expect(forcedColorsBlock![1]).toMatch(/\.segment-btn\.active\s*\{[^}]*border:\s*1px solid Highlight;/);

    // Verify --border-control reaches >= 3.0:1 across light and dark surfaces
    const borderControlMatch =
      /--border-control:\s*light-dark\(rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\),\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)\);/.exec(
        tokensCss,
      );
    expect(borderControlMatch).not.toBeNull();
    const lightCtrl = {
      r: parseInt(borderControlMatch![1]!, 10),
      g: parseInt(borderControlMatch![2]!, 10),
      b: parseInt(borderControlMatch![3]!, 10),
      a: parseFloat(borderControlMatch![4]!),
    };
    const darkCtrl = {
      r: parseInt(borderControlMatch![5]!, 10),
      g: parseInt(borderControlMatch![6]!, 10),
      b: parseInt(borderControlMatch![7]!, 10),
      a: parseFloat(borderControlMatch![8]!),
    };

    // Verify --border-focus reaches >= 3.0:1 across light and dark surfaces
    const borderFocusMatch = /--border-focus:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\);/.exec(
      tokensCss,
    );
    expect(borderFocusMatch).not.toBeNull();
    const lightFocus = borderFocusMatch![1]!;
    const darkFocus = borderFocusMatch![2]!;

    for (const bg of ['#ffffff', '#f5f5f7', '#f2f2f7']) {
      const blendedCtrl = compositeRgbaOverHex(lightCtrl.r, lightCtrl.g, lightCtrl.b, lightCtrl.a, bg);
      expect(contrastRatio(blendedCtrl, bg)).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(lightFocus, bg)).toBeGreaterThanOrEqual(3.0);
    }

    for (const bg of ['#000000', '#1c1c1e', '#2c2c2e']) {
      const blendedCtrl = compositeRgbaOverHex(darkCtrl.r, darkCtrl.g, darkCtrl.b, darkCtrl.a, bg);
      expect(contrastRatio(blendedCtrl, bg)).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(darkFocus, bg)).toBeGreaterThanOrEqual(3.0);
    }
  });
});
