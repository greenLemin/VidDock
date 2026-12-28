/* global window, document, localStorage, HTMLInputElement, HTMLElement, getComputedStyle, Event */
/**
 * Visual verification harness for the VidDock popup, dashboard, and settings UI.
 *
 * Builds deterministic screenshots in docs/verification/ for light and dark
 * themes, then runs lightweight layout/target-size audits on the rendered DOM.
 *
 * Usage: node scripts/verify_ui.mjs
 */
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'apps/extension/dist');
const outDir = path.join(rootDir, 'docs/verification');

const mimeMap = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function createStaticServer(baseDir) {
  return http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    let filePath = path.join(baseDir, parsedUrl.pathname);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = path.join(filePath, 'index.html');
    }
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': mimeMap[ext] || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

function posterDataUrl(label, start, end) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop stop-color="${start}"/><stop offset="1" stop-color="${end}"/>
    </linearGradient></defs>
    <rect width="320" height="180" fill="url(#g)"/>
    <circle cx="160" cy="90" r="36" fill="rgba(255,255,255,0.22)"/>
    <path d="M148 70L184 90L148 110Z" fill="white" opacity="0.9"/>
    <text x="20" y="164" font-family="system-ui,sans-serif" font-size="14" fill="white" opacity="0.92">${label}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const settings = {
  preferredQuality: 720,
  container: 'auto',
  filenameTemplate: '{title} - {quality}',
  maxSimultaneous: 3,
  segmentConcurrency: 6,
  maxRetries: 5,
  retryBaseMs: 1000,
  notifications: false,
  theme: 'system',
  subtitleMode: 'separate',
  outputDir: '',
  directViaChrome: true,
  minDirectBytes: 262144,
  dualStreamLayout: 'side-by-side',
  segmentToleranceRate: 0.02,
};

const nativeStatus = {
  connected: true,
  version: '1.4.0',
  ffmpeg: '/opt/homebrew/bin/ffmpeg (8.0)',
  ffprobe: '/opt/homebrew/bin/ffprobe (8.0)',
  platform: 'darwin',
  defaultOutputDir: '/Users/alex/Downloads',
};

const popupItems = [
  {
    id: 'item-hls-lecture',
    tabId: 101,
    kind: 'hls',
    url: 'https://example.edu/lectures/cs101/master.m3u8',
    title: 'CS101 Lecture 03 — Systems Design and Feedback Loops',
    pageUrl: 'https://example.edu/lectures/cs101',
    durationSec: 3725,
    qualities: [
      { id: 'q1080', label: '1080p', height: 1080, ref: 'https://example.edu/1080.m3u8' },
      { id: 'q720', label: '720p', height: 720, ref: 'https://example.edu/720.m3u8' },
      { id: 'q480', label: '480p', height: 480, ref: 'https://example.edu/480.m3u8' },
    ],
    audioTracks: [{ id: 'a-en', label: 'English', language: 'en', ref: 'https://example.edu/audio-en.m3u8' }],
    subtitles: [
      { id: 'en', label: 'English', language: 'en', url: 'https://example.edu/en.vtt', format: 'vtt' },
      { id: 'es', label: 'Español', language: 'es', url: 'https://example.edu/es.vtt', format: 'vtt' },
    ],
    thumbnail: posterDataUrl('CS101 · Lecture 03', '#1e3a8a', '#0f766e'),
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now() - 120000,
  },
  {
    id: 'item-direct-demo',
    tabId: 101,
    kind: 'direct',
    url: 'https://cdn.example.com/media/big-buck-bunny.mp4',
    title: 'Big Buck Bunny — Direct MP4',
    pageUrl: 'https://example.com/watch',
    durationSec: 596,
    qualities: [
      { id: 'q1080', label: '1080p', height: 1080, ref: 'https://cdn.example.com/1080.mp4' },
      { id: 'q720', label: '720p', height: 720, ref: 'https://cdn.example.com/720.mp4' },
    ],
    audioTracks: [],
    subtitles: [],
    thumbnail: posterDataUrl('Big Buck Bunny', '#7c2d12', '#ca8a04'),
    source: 'dom',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now() - 60000,
  },
];

const popupTasks = [
  {
    id: 'task-active-popup',
    title: 'CS101 Lecture 03 — Systems Design',
    state: 'downloading',
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/lectures/cs101/master.m3u8',
    pageUrl: 'https://example.edu/lectures/cs101',
    qualityLabel: '720p',
    progress: {
      bytesDownloaded: 186646528,
      totalBytes: 301989888,
      bytesPerSec: 8388608,
      segmentsDone: 412,
      segmentsTotal: 665,
      percent: 62,
      elapsedMs: 104000,
      etaMs: 138000,
    },
    createdAt: Date.now() - 110000,
    updatedAt: Date.now(),
  },
];

const popupFailedTasks = [
  {
    id: 'task-failed-popup',
    title: 'Research Symposium — Afternoon Session',
    state: 'failed',
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/symposium/master.m3u8',
    pageUrl: 'https://example.edu/symposium',
    qualityLabel: '720p',
    errorCode: 'HTTP_403',
    error: 'Access forbidden (HTTP 403). Session may have expired.',
    progress: {
      bytesDownloaded: 77594624,
      totalBytes: 209715200,
      bytesPerSec: 0,
      segmentsDone: 37,
      segmentsTotal: 100,
      percent: 37,
      elapsedMs: 8000,
    },
    createdAt: Date.now() - 10800000,
    updatedAt: Date.now() - 10700000,
  },
];

const dashboardTasks = [
  {
    id: 'task-active-dashboard',
    title: 'CS101 Lecture 03 — Systems Design and Feedback Loops',
    state: 'downloading',
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/lectures/cs101/master.m3u8',
    pageUrl: 'https://example.edu/lectures/cs101',
    qualityLabel: '720p',
    thumbnail: posterDataUrl('CS101 · Lecture 03', '#1e3a8a', '#0f766e'),
    progress: {
      bytesDownloaded: 186646528,
      totalBytes: 301989888,
      bytesPerSec: 8388608,
      segmentsDone: 412,
      segmentsTotal: 665,
      percent: 62,
      elapsedMs: 104000,
      etaMs: 138000,
    },
    createdAt: Date.now() - 110000,
    updatedAt: Date.now(),
  },
  {
    id: 'task-queued-dashboard',
    title: 'Algorithms — Week 07 Seminar',
    state: 'queued',
    engine: 'native',
    kind: 'dash',
    sourceUrl: 'https://example.edu/seminar/manifest.mpd',
    pageUrl: 'https://example.edu/seminar',
    qualityLabel: '1080p',
    progress: {
      bytesDownloaded: 0,
      bytesPerSec: 0,
      segmentsDone: 0,
      segmentsTotal: 420,
      percent: 0,
      elapsedMs: 0,
    },
    createdAt: Date.now() - 250000,
    updatedAt: Date.now() - 200000,
  },
  {
    id: 'task-interrupted-dashboard',
    title: 'Operating Systems — Recovered Session',
    state: 'queued',
    interrupted: true,
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/os/recovered.m3u8',
    pageUrl: 'https://example.edu/os',
    qualityLabel: '720p',
    progress: {
      bytesDownloaded: 12582912,
      bytesPerSec: 0,
      segmentsDone: 18,
      segmentsTotal: 240,
      percent: 7.5,
      elapsedMs: 12000,
    },
    createdAt: Date.now() - 310000,
    updatedAt: Date.now() - 260000,
  },
  {
    id: 'task-completed-dashboard',
    title: 'Big Buck Bunny — Direct MP4',
    state: 'completed',
    engine: 'chrome',
    kind: 'direct',
    sourceUrl: 'https://cdn.example.com/media/big-buck-bunny.mp4',
    pageUrl: 'https://example.com/watch',
    qualityLabel: '1080p',
    thumbnail: posterDataUrl('Big Buck Bunny', '#7c2d12', '#ca8a04'),
    outputPath: '/Users/alex/Downloads/Big Buck Bunny - 1080p.mp4',
    outputBytes: 276824064,
    progress: {
      bytesDownloaded: 276824064,
      totalBytes: 276824064,
      bytesPerSec: 0,
      segmentsDone: 1,
      segmentsTotal: 1,
      percent: 100,
      elapsedMs: 94000,
    },
    createdAt: Date.now() - 3600000,
    updatedAt: Date.now() - 3500000,
  },
  {
    id: 'task-paused-dashboard',
    title: 'Design Systems — Guest Lecture',
    state: 'paused',
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/guest/master.m3u8',
    pageUrl: 'https://example.edu/guest',
    qualityLabel: '480p',
    progress: {
      bytesDownloaded: 52428800,
      totalBytes: 157286400,
      bytesPerSec: 0,
      segmentsDone: 120,
      segmentsTotal: 360,
      percent: 33,
      elapsedMs: 42000,
    },
    createdAt: Date.now() - 7200000,
    updatedAt: Date.now() - 7000000,
  },
  {
    id: 'task-failed-dashboard',
    title: 'Research Symposium — Afternoon Session',
    state: 'failed',
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/symposium/master.m3u8',
    pageUrl: 'https://example.edu/symposium',
    qualityLabel: '720p',
    errorCode: 'HTTP_403',
    error: 'Access forbidden (HTTP 403). Session may have expired.',
    progress: {
      bytesDownloaded: 1048576,
      totalBytes: 209715200,
      bytesPerSec: 0,
      segmentsDone: 4,
      segmentsTotal: 300,
      percent: 0.5,
      elapsedMs: 8000,
    },
    createdAt: Date.now() - 10800000,
    updatedAt: Date.now() - 10700000,
  },
  {
    id: 'task-live-dashboard',
    title: 'Live Campus Broadcast',
    state: 'downloading',
    engine: 'native',
    kind: 'hls',
    sourceUrl: 'https://example.edu/live/master.m3u8',
    pageUrl: 'https://example.edu/live',
    qualityLabel: '1080p',
    isLive: true,
    liveMode: 'until_stopped',
    progress: {
      bytesDownloaded: 18874368,
      totalBytes: 0,
      bytesPerSec: 3145728,
      segmentsDone: 34,
      segmentsTotal: 0,
      percent: 18,
      elapsedMs: 62000,
    },
    createdAt: Date.now() - 70000,
    updatedAt: Date.now(),
  },
];

function popupState() {
  return {
    tabId: 101,
    tabTitle: 'CS101 Lecture 03 — Systems Design',
    tabUrl: 'https://example.edu/lectures/cs101',
    items: popupItems,
    tasks: popupTasks,
    settings,
    native: nativeStatus,
    scanning: false,
  };
}

function popupFailedState() {
  return {
    ...popupState(),
    tasks: popupFailedTasks,
  };
}

function dashboardState() {
  return {
    ...popupState(),
    items: [],
    tasks: dashboardTasks,
  };
}

function settingsState() {
  return {
    ...popupState(),
    items: [],
    tasks: dashboardTasks,
  };
}

/**
 * Installed before every page load. Provides a deterministic Chrome API mock
 * (including a live UI port) so the bundled pages run outside the extension.
 */
function installChromeMock({ state, theme, failGetState = false, getStateDelayMs = 0, disablePortSnapshot = false }) {
  try {
    localStorage.setItem('viddock_theme', theme);
  } catch {}

  const clone = (value) => JSON.parse(JSON.stringify(value));
  const mockState = clone(state);
  let currentSettings = clone(mockState.settings);
  let currentTasks = clone(mockState.tasks);
  const portMessageListeners = [];
  const portDisconnectListeners = [];

  window.chromeMockState = mockState;
  window.__failGetState = failGetState;
  window.__getStateDelayMs = getStateDelayMs;
  window.__disablePortSnapshot = disablePortSnapshot;
  window.__pushUiMessage = (message) => {
    for (const fn of portMessageListeners) fn(message);
  };

  function safeCallback(callback, value) {
    if (typeof callback === 'function') callback(value);
    return value;
  }

  const port = {
    name: 'viddock-ui',
    onMessage: {
      addListener: (fn) => portMessageListeners.push(fn),
    },
    onDisconnect: {
      addListener: (fn) => portDisconnectListeners.push(fn),
    },
    postMessage: () => {},
    disconnect: () => {},
  };

  window.chrome = {
    runtime: {
      id: 'viddock-verification-extension',
      getURL: (relative) => `chrome-extension://viddock-verification-extension/${relative}`,
      connect: () => {
        if (!window.__disablePortSnapshot) {
          setTimeout(() => {
            for (const fn of portMessageListeners) fn({ type: 'snapshot', tasks: clone(currentTasks) });
          }, 0);
        }
        return port;
      },
      sendMessage: async (message, callback) => {
        const type = message?.type;
        if (type === 'getState') {
          if (window.__getStateDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, window.__getStateDelayMs));
          }
          if (window.__failGetState) {
            return safeCallback(callback, { ok: false, error: 'Background service unavailable' });
          }
          return safeCallback(callback, {
            ok: true,
            data: {
              ...clone(mockState),
              settings: clone(currentSettings),
              tasks: clone(currentTasks),
            },
          });
        }
        if (type === 'getSettings') {
          return safeCallback(callback, { ok: true, data: clone(currentSettings) });
        }
        if (type === 'setSettings') {
          currentSettings = { ...currentSettings, ...clone(message.settings ?? {}) };
          return safeCallback(callback, { ok: true, data: clone(currentSettings) });
        }
        if (type === 'nativeStatus') {
          return safeCallback(callback, { ok: true, data: clone(mockState.native) });
        }
        if (type === 'cacheInfo') {
          return safeCallback(callback, { ok: true, data: { bytes: 73400320 } });
        }
        if (type === 'diagnostics') {
          return safeCallback(callback, { ok: true, data: { ok: true } });
        }
        if (type === 'startDownload') {
          return safeCallback(callback, { ok: true, data: { taskId: 'task-verification' } });
        }
        if (type === 'scan' || type === 'refresh') {
          return safeCallback(callback, { ok: true, data: { items: clone(mockState.items) } });
        }
        if (type === 'taskAction' || type === 'clearCompleted') {
          return safeCallback(callback, { ok: true, data: undefined });
        }
        return safeCallback(callback, { ok: true });
      },
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: {
        get: async (keys, callback) => {
          const all = { hasSeenOnboarding: true, settings: currentSettings };
          let result = all;
          if (typeof keys === 'string') {
            result = { [keys]: all[keys] };
          } else if (Array.isArray(keys)) {
            result = Object.fromEntries(keys.map((key) => [key, all[key]]));
          }
          return safeCallback(callback, result);
        },
        set: async (items, callback) => {
          if (items?.settings) currentSettings = { ...currentSettings, ...items.settings };
          return safeCallback(callback, undefined);
        },
      },
    },
    tabs: {
      query: async (_query, callback) =>
        safeCallback(callback, [{ id: 101, active: true, url: mockState.tabUrl, title: mockState.tabTitle }]),
      get: async (tabId, callback) =>
        safeCallback(callback, {
          id: tabId,
          active: true,
          url: mockState.tabUrl,
          title: mockState.tabTitle,
        }),
      create: async (details, callback) => safeCallback(callback, { id: 102, ...details }),
    },
    downloads: {
      download: async (_options, callback) => safeCallback(callback, 101),
    },
  };
}

const results = [];
function record(name, pass, details = '') {
  results.push({ name, pass, details });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${details ? ` — ${details}` : ''}`);
}

async function auditPage(page, label) {
  const audit = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const selectors = 'button, a, select, input:not([type="hidden"]), [role="button"], label.switch';
    const smallTargets = [];
    for (const element of document.querySelectorAll(selectors)) {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      if (rect.width === 0 || rect.height === 0) continue;
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      if (element instanceof HTMLInputElement && element.type === 'checkbox' && element.closest('label')) {
        // The surrounding label is the target; audited below when it is visible.
        continue;
      }
      if (rect.width < 23.5 || rect.height < 23.5) {
        smallTargets.push({
          tag: element.tagName.toLowerCase(),
          id: element.id,
          className: typeof element.className === 'string' ? element.className : '',
          text: (element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 48),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        });
      }
    }

    const focusables = Array.from(
      document.querySelectorAll('button, a, select, input:not([type="hidden"]), [role="button"]'),
    ).filter((element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    });
    const descriptions = ['.setting-description', '.task-meta', '.media-duration', '.header-subtitle']
      .flatMap((selector) => Array.from(document.querySelectorAll(selector)))
      .slice(0, 12)
      .map((element) => {
        const style = window.getComputedStyle(element);
        return { text: (element.textContent || '').trim().slice(0, 40), color: style.color };
      });

    return {
      overflow,
      smallTargets,
      focusableCount: focusables.length,
      descriptions,
      hasH1: Boolean(document.querySelector('h1')),
    };
  });

  record(
    `${label}: no horizontal overflow`,
    !audit.overflow,
    `viewport=${await page.evaluate(() => window.innerWidth)}px`,
  );
  record(
    `${label}: interactive targets at least 24x24px`,
    audit.smallTargets.length === 0,
    audit.smallTargets.length
      ? audit.smallTargets
          .slice(0, 6)
          .map(
            (item) =>
              `${item.tag}${item.id ? `#${item.id}` : ''}${item.className ? `.${item.className.split(/\s+/).join('.')}` : ''} ${item.width}x${item.height} "${item.text}"`,
          )
          .join('; ')
      : `${audit.focusableCount} focusable elements`,
  );
  record(`${label}: has a document heading`, audit.hasH1);

  return audit;
}

async function auditFocusStyle(page, label) {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press('Tab');
  // Let the component box-shadow transition settle before sampling it.
  await page.waitForTimeout(250);
  const focus = await page.evaluate(() => {
    const element = document.activeElement;
    if (!(element instanceof HTMLElement)) return null;
    const style = window.getComputedStyle(element);
    return {
      tag: element.tagName.toLowerCase(),
      id: element.id,
      active: element.matches(':focus-visible'),
      boxShadow: style.boxShadow,
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
    };
  });
  const hasVisibleShadow =
    focus !== null &&
    focus.boxShadow !== 'none' &&
    !/^rgba\([^)]*,\s*0\)\s+0px\s+0px\s+0px\s+0px$/.test(focus.boxShadow);
  const hasVisibleOutline =
    focus !== null && focus.outlineStyle !== 'none' && Number.parseFloat(focus.outlineWidth) >= 1;
  record(
    `${label}: keyboard focus indicator is visible`,
    focus !== null && focus.active && (hasVisibleShadow || hasVisibleOutline),
    focus
      ? `${focus.tag}${focus.id ? `#${focus.id}` : ''} focus-visible=${focus.active} box-shadow=${focus.boxShadow} outline=${focus.outlineStyle} ${focus.outlineWidth}`
      : 'no focusable element',
  );
}

async function verifyPopupDefaults(page) {
  const hlsCard = page.locator('.media-card[data-item-id="item-hls-lecture"]');
  const quality = await hlsCard.locator('select.select-apple').first().inputValue();
  record('popup: preferredQuality 720 preselects the 720p option', quality === 'q720', `selected=${quality}`);

  const subtitles = await hlsCard.locator('select.subtitle-select').inputValue();
  record('popup: subtitleMode separate defaults to All Subtitles', subtitles === 'all', `selected=${subtitles}`);

  const directQualityOptions = await page
    .locator('.media-card[data-item-id="item-direct-demo"] select.select-apple option')
    .evaluateAll((options) => options.map((option) => option.value));
  record(
    'popup: video-only direct file does not offer Audio Only',
    !directQualityOptions.includes('audio-only'),
    directQualityOptions.join(', '),
  );

  const hostPill = page.locator('#host-status-pill');
  const hostText = page.locator('#host-status-text');
  const hostLive = page.locator('#host-status-live');
  const connectedLabel = (await hostPill.getAttribute('aria-label')) || '';
  record(
    'popup: host pill accessible name and text describe Connected',
    connectedLabel.includes('Connected') && (await hostText.textContent())?.trim() === 'Connected',
    `aria-label="${connectedLabel}" text="${(await hostText.textContent())?.trim()}"`,
  );
  record(
    'popup: host status changes are announced in a polite live region',
    (await hostLive.getAttribute('aria-live')) === 'polite' &&
      ((await hostLive.textContent()) || '').includes('Connected'),
    `aria-live=${await hostLive.getAttribute('aria-live')} text="${(await hostLive.textContent())?.trim()}"`,
  );

  // Change the host status without a manual refresh: the popup's 2s
  // nativeStatus poll must update the pill on its own.
  await page.evaluate(() => {
    window.chromeMockState.native = { connected: false, error: 'Host process not running' };
  });
  await page.waitForTimeout(2300);
  const offlineLabel = (await hostPill.getAttribute('aria-label')) || '';
  record(
    'popup: host pill reflects Offline after the nativeStatus poll',
    offlineLabel.includes('Offline') &&
      (await hostText.textContent())?.trim() === 'Offline' &&
      ((await hostLive.textContent()) || '').includes('Offline'),
    `aria-label="${offlineLabel}" text="${(await hostText.textContent())?.trim()}"`,
  );

  await page.evaluate(() => {
    window.chromeMockState.native = {
      connected: true,
      version: '1.4.0',
      ffmpeg: undefined,
      ffprobe: undefined,
    };
    document.getElementById('btn-refresh-media')?.click();
  });
  await page.waitForTimeout(600);
  const warningLabel = (await hostPill.getAttribute('aria-label')) || '';
  record(
    'popup: host pill reflects FFmpeg missing after a state change',
    warningLabel.includes('FFmpeg missing') &&
      (await hostText.textContent())?.trim() === 'FFmpeg Missing' &&
      (await page.locator('#ffmpeg-warning-banner').isVisible()),
    `aria-label="${warningLabel}" text="${(await hostText.textContent())?.trim()}"`,
  );

  // Focus preservation across a live media update in a real browser DOM. Re-rendering the card list
  // must not drop keyboard focus to <body>.
  const firstQuality = hlsCard.locator('select.select-apple').first();
  await firstQuality.focus();
  await page.evaluate(() => {
    const items = JSON.parse(JSON.stringify(window.chromeMockState.items));
    if (items[0]) items[0].title = `${items[0].title} (updated)`;
    window.__pushUiMessage({ type: 'media.detected', items });
  });
  await page.waitForTimeout(250);
  const popupFocus = await page.evaluate(() => {
    const element = document.activeElement;
    return element ? { tag: element.tagName.toLowerCase(), select: element.classList.contains('select-apple') } : null;
  });
  record(
    'popup: focus survives a live media update',
    !!popupFocus && popupFocus.tag === 'select' && popupFocus.select,
    JSON.stringify(popupFocus),
  );
}

async function verifyFailedProgress(page) {
  const track = page.locator('#tasks-summary-dock .progress-track');
  const valueNow = await track.getAttribute('aria-valuenow');
  const valueText = await track.getAttribute('aria-valuetext');
  const width = await page.locator('#dock-progress-fill').evaluate((el) => el.style.width);
  const speed = (await page.locator('#dock-task-speed').textContent())?.trim();

  record(
    'popup: failed task progress reports the real 37% stopping point',
    valueNow === '37' && width === '37%' && speed?.includes('37%') === true,
    `aria-valuenow=${valueNow} width=${width} speed="${speed}"`,
  );
  record(
    'popup: failed task progress is not falsely shown as 100%',
    valueNow !== '100' && width !== '100%',
    `aria-valuenow=${valueNow} width=${width}`,
  );
  record(
    'popup: failed progress exposes a truthful aria-valuetext label',
    valueText === 'Failed at 37%',
    `aria-valuetext="${valueText}"`,
  );
}

async function verifyPopupLoading(page) {
  const loading = page.locator('#popup-loading');
  record(
    'popup loading: visible status while the first snapshot is pending',
    (await loading.isVisible()) && (await loading.getAttribute('role')) === 'status',
    `role=${await loading.getAttribute('role')}`,
  );
  record(
    'popup loading: error banner stays hidden while loading',
    await page.locator('#popup-error-banner').isHidden(),
  );
}

async function verifyPopupErrorRecovery(page) {
  const banner = page.locator('#popup-error-banner');
  const retry = page.locator('#btn-popup-retry');
  record(
    'popup error: accessible alert banner visible when getState fails',
    (await banner.isVisible()) && (await banner.getAttribute('role')) === 'alert',
    `role=${await banner.getAttribute('role')}`,
  );
  record(
    'popup error: Retry action is visible and at least 24x24px',
    (await retry.isVisible()) && (await retry.boundingBox()).width >= 24 && (await retry.boundingBox()).height >= 24,
  );

  await page.evaluate(() => {
    window.__failGetState = false;
  });
  await retry.click();
  await page.waitForFunction(() => document.getElementById('popup-error-banner')?.classList.contains('hidden'), null, {
    timeout: 3000,
  });
  record(
    'popup error: Retry recovers the UI and hides the alert',
    await banner.isHidden(),
    `media cards=${await page.locator('.media-card').count()}`,
  );
}

async function verifyDashboardErrorRecovery(page) {
  const banner = page.locator('#dashboard-error-banner');
  const retry = page.locator('#btn-dashboard-retry');
  record(
    'dashboard error: accessible alert banner visible when getState fails',
    (await banner.isVisible()) && (await banner.getAttribute('role')) === 'alert',
    `role=${await banner.getAttribute('role')}`,
  );

  await page.evaluate(() => {
    window.__failGetState = false;
  });
  await retry.click();
  await page.waitForFunction(
    () => document.getElementById('dashboard-error-banner')?.classList.contains('hidden'),
    null,
    { timeout: 3000 },
  );
  record(
    'dashboard error: Retry recovers the task list',
    (await banner.isHidden()) && (await page.locator('.task-card').count()) >= 1,
    `task cards=${await page.locator('.task-card').count()}`,
  );
}

async function verifyDashboardLiveActions(page) {
  const liveCard = page.locator('.task-card').filter({ hasText: 'Live Campus Broadcast' });
  const liveLabels = await liveCard
    .locator('.task-actions button')
    .evaluateAll((buttons) => buttons.map((button) => (button.textContent || '').trim()));
  record(
    'dashboard: live task shows Stop & Save and Cancel without Pause',
    liveLabels.includes('Stop & Save') && liveLabels.includes('Cancel') && !liveLabels.includes('Pause'),
    liveLabels.join(', '),
  );

  const downloadCard = page.locator('.task-card').filter({ hasText: 'CS101 Lecture 03' });
  const downloadLabels = await downloadCard
    .locator('.task-actions button')
    .evaluateAll((buttons) => buttons.map((button) => (button.textContent || '').trim()));
  record(
    'dashboard: non-live active task still exposes Pause',
    downloadLabels.includes('Pause') && !downloadLabels.includes('Stop & Save'),
    downloadLabels.join(', '),
  );

  // Focus preservation across a live task progress update in a real browser DOM.
  const pauseBtn = downloadCard.locator('button.btn-pause').first();
  await pauseBtn.focus();
  await page.evaluate(() => {
    const tasks = JSON.parse(JSON.stringify(window.chromeMockState.tasks));
    const target = tasks.find((task) => String(task.title || '').includes('CS101 Lecture 03'));
    if (target) target.progress = { ...(target.progress || {}), percent: 77, bytesPerSec: 123456 };
    window.__pushUiMessage({ type: 'snapshot', tasks });
  });
  await page.waitForTimeout(250);
  const dashboardFocus = await page.evaluate(() => {
    const element = document.activeElement;
    return element
      ? {
          tag: element.tagName.toLowerCase(),
          action: element.getAttribute?.('data-action') || '',
          label: element.getAttribute?.('aria-label') || '',
        }
      : null;
  });
  record(
    'dashboard: focus survives a live task progress update',
    !!dashboardFocus &&
      dashboardFocus.tag === 'button' &&
      (dashboardFocus.action === 'pause' || dashboardFocus.label.includes('Pause')),
    JSON.stringify(dashboardFocus),
  );
}

async function verifyDashboardTabs(page) {
  const startButtons = page.locator('.btn-start');
  const startLabels = await startButtons.evaluateAll((buttons) => buttons.map((button) => button.textContent?.trim()));
  const startSecondary = await page
    .locator('.btn-start.btn-secondary')
    .evaluateAll((buttons) => buttons.map((button) => button.textContent?.trim()));
  const startPrimary = await page
    .locator('.btn-start.btn-primary')
    .evaluateAll((buttons) => buttons.map((button) => button.textContent?.trim()));

  record(
    'dashboard: queued action is renamed to Start Now',
    startLabels.length === 2 && startLabels.every((label) => label === 'Start Now'),
    startLabels.join(', '),
  );
  record(
    'dashboard: Start Now is secondary for ordinary queued tasks',
    startSecondary.length === 1,
    `secondary buttons=${startSecondary.length}`,
  );
  record(
    'dashboard: Start Now stays primary for interrupted task recovery',
    startPrimary.length === 1,
    `primary buttons=${startPrimary.length}`,
  );

  const tabs = page.locator('#filter-tabs [role="tab"]');
  const controls = await tabs.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-controls')));
  record(
    'dashboard tabs: every tab points to the task tabpanel',
    controls.length === 5 && controls.every((value) => value === 'tasks-container'),
    controls.join(', '),
  );
  record(
    'dashboard tabs: task list is a labelled tabpanel',
    (await page.locator('#tasks-container').getAttribute('role')) === 'tabpanel' &&
      (await page.locator('#tasks-container').getAttribute('aria-labelledby')) === 'tab-all',
  );

  const initialTabIndexes = await tabs.evaluateAll((nodes) => nodes.map((node) => node.tabIndex));
  record(
    'dashboard tabs: roving tabindex leaves only the selected tab tabbable',
    initialTabIndexes.filter((index) => index === 0).length === 1 && initialTabIndexes[0] === 0,
    initialTabIndexes.join(', '),
  );

  await page.locator('#tab-all').focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(80);
  const activeAfterArrow = await page.evaluate(() => document.activeElement?.id);
  const selectedAfterArrow = await page.locator('#filter-tabs [aria-selected="true"]').getAttribute('id');
  const tabIndexesAfterArrow = await tabs.evaluateAll((nodes) => nodes.map((node) => node.tabIndex));
  record(
    'dashboard tabs: ArrowRight moves selection, focus, and roving tabindex',
    activeAfterArrow === 'tab-active' &&
      selectedAfterArrow === 'tab-active' &&
      tabIndexesAfterArrow[1] === 0 &&
      tabIndexesAfterArrow[0] === -1 &&
      (await page.locator('#tasks-container').getAttribute('aria-labelledby')) === 'tab-active',
    `focus=${activeAfterArrow} selected=${selectedAfterArrow} tabindex=${tabIndexesAfterArrow.join(',')}`,
  );

  await verifyDashboardLiveActions(page);
}

async function verifySettingsControls(page) {
  const expected = {
    'pref-quality': '720',
    'pref-container': 'auto',
    'pref-max-simultaneous': '3',
    'pref-concurrency': '6',
    'pref-max-retries': '5',
    'pref-subtitle-mode': 'separate',
    'pref-output-dir': '',
    'pref-min-direct-bytes': '256',
    'pref-tolerance': '2',
  };
  for (const [id, value] of Object.entries(expected)) {
    const actual = await page.locator(`#${id}`).inputValue();
    record(
      `settings: #${id} populated from persisted settings`,
      actual === value,
      `expected=${value} actual=${actual}`,
    );
  }

  const maxInput = page.locator('#pref-max-simultaneous');
  await maxInput.fill('0');
  await maxInput.dispatchEvent('change');
  const error = await page.locator('#error-pref-max-simultaneous').textContent();
  const invalid = await maxInput.getAttribute('aria-invalid');
  record(
    'settings: out-of-range numeric input shows an inline aria-live error',
    error?.includes('between 1 and 10') === true && invalid === 'true',
    `error="${error?.trim()}" aria-invalid=${invalid}`,
  );

  await maxInput.fill('3');
  await maxInput.dispatchEvent('change');
  const cleared = await page.locator('#error-pref-max-simultaneous').textContent();
  record('settings: valid numeric input clears the inline error', cleared?.trim() === '', `error="${cleared?.trim()}"`);

  const previewText = (await page.locator('#template-preview-text').textContent())?.trim();
  record(
    'settings: filename preview uses the selected preferredQuality (720p)',
    previewText === 'CS101 Lecture 03 - 720p.mp4',
    `preview="${previewText}"`,
  );

  const loadingHidden = await page.locator('#settings-loading').isHidden();
  record('settings: loading indicator is hidden after the initial loads', loadingHidden);

  const notif = page.locator('#pref-notifications');
  const notifBefore = await notif.isChecked();
  await page.evaluate(() => {
    const original = window.chrome.runtime.sendMessage;
    window.chrome.runtime.sendMessage = async (message, callback) => {
      if (message?.type === 'setSettings') {
        const response = { ok: false, error: 'Background service unavailable' };
        if (typeof callback === 'function') callback(response);
        return response;
      }
      return original(message, callback);
    };
  });
  await page.evaluate(() => {
    const checkbox = document.getElementById('pref-notifications');
    checkbox.checked = !checkbox.checked;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(150);
  const saveError = page.locator('#settings-save-error');
  record(
    'settings: failed save shows an accessible alert and reverts the control',
    (await saveError.isVisible()) &&
      (await saveError.getAttribute('role')) === 'alert' &&
      ((await page.locator('#settings-save-error-text').textContent()) || '').includes(
        'Background service unavailable',
      ) &&
      (await notif.isChecked()) === notifBefore &&
      (await page.locator('#settings-save-toast').isHidden()),
    `checked=${await notif.isChecked()} expected=${notifBefore} text="${(
      await page.locator('#settings-save-error-text').textContent()
    )?.trim()}"`,
  );

  await page.evaluate(() => {
    const original = window.chrome.runtime.sendMessage;
    window.chrome.runtime.sendMessage = async (message, callback) => {
      if (message?.type === 'diagnostics') {
        throw new Error('Companion unreachable');
      }
      return original(message, callback);
    };
  });
  await page.locator('#btn-test-companion').click();
  await page.waitForTimeout(100);
  const testError = page.locator('#companion-test-error');
  record(
    'settings: Test Connection failure shows an accessible visible alert',
    (await testError.isVisible()) &&
      (await testError.getAttribute('role')) === 'alert' &&
      ((await page.locator('#companion-test-error-text').textContent()) || '').includes('Companion unreachable'),
    `text="${(await page.locator('#companion-test-error-text').textContent())?.trim()}"`,
  );

  await verifySwitchOffContrast(page, 'light');
  await verifySettingsDesktopLayout(page);
}

async function verifySettingsDesktopLayout(page) {
  const layout = await page.evaluate(() => {
    const templateInput = document.getElementById('filename-template-input');
    const templateSection = templateInput?.closest('.settings-section');
    let templateBounds = null;
    if (templateInput && templateSection) {
      const inputRect = templateInput.getBoundingClientRect();
      const sectionRect = templateSection.getBoundingClientRect();
      const cs = getComputedStyle(templateSection);
      const contentLeft = sectionRect.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      const contentRight = sectionRect.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
      templateBounds = {
        fitsContentBox: inputRect.left >= contentLeft - 1 && inputRect.right <= contentRight + 1,
        inputWidth: Math.round(inputRect.width),
        contentWidth: Math.round(contentRight - contentLeft),
        overflowPx: Math.round(inputRect.right - contentRight),
      };
    }

    const sections = Array.from(document.querySelectorAll('.settings-section'));
    const cardAlignments = [];
    for (const section of sections) {
      const heading = section.querySelector('.section-heading')?.textContent?.trim() ?? 'unknown';
      const controls = Array.from(section.querySelectorAll('.setting-control, .setting-select, .theme-segmented'));
      if (controls.length === 0) continue;
      const rects = controls.map((el) => el.getBoundingClientRect());
      const lefts = rects.map((r) => r.left);
      const widths = rects.map((r) => r.width);
      const minLeft = Math.min(...lefts);
      const maxLeft = Math.max(...lefts);
      const minWidth = Math.min(...widths);
      const maxWidth = Math.max(...widths);
      cardAlignments.push({
        heading,
        count: controls.length,
        aligned: maxLeft - minLeft <= 1,
        uniformWidth: Math.abs(minWidth - 240) <= 1 && Math.abs(maxWidth - 240) <= 1,
        minLeft: Math.round(minLeft),
        maxLeft: Math.round(maxLeft),
        minWidth: Math.round(minWidth),
        maxWidth: Math.round(maxWidth),
      });
    }

    return { templateBounds, cardAlignments };
  });

  record(
    'settings desktop: #filename-template-input stays inside its card content box',
    layout.templateBounds !== null && layout.templateBounds.fitsContentBox,
    layout.templateBounds
      ? `input=${layout.templateBounds.inputWidth}px content=${layout.templateBounds.contentWidth}px overflow=${layout.templateBounds.overflowPx}px`
      : 'template input not found',
  );

  const allAligned =
    layout.cardAlignments.length >= 3 && layout.cardAlignments.every((card) => card.aligned && card.uniformWidth);
  record(
    'settings desktop: controls share aligned left edges and 240px width per card',
    allAligned,
    layout.cardAlignments
      .map(
        (card) =>
          `${card.heading}(n=${card.count}, left=${card.minLeft}-${card.maxLeft}, w=${card.minWidth}-${card.maxWidth})`,
      )
      .join('; '),
  );
}

async function verifySettingsNarrowLayout(page) {
  const layout = await page.evaluate(() => {
    const templateInput = document.getElementById('filename-template-input');
    const templateSection = templateInput?.closest('.settings-section');
    let templateBounds = null;
    if (templateInput && templateSection) {
      const inputRect = templateInput.getBoundingClientRect();
      const sectionRect = templateSection.getBoundingClientRect();
      const cs = getComputedStyle(templateSection);
      const contentLeft = sectionRect.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      const contentRight = sectionRect.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
      templateBounds = {
        fitsContentBox: inputRect.left >= contentLeft - 1 && inputRect.right <= contentRight + 1,
        inputWidth: Math.round(inputRect.width),
        contentWidth: Math.round(contentRight - contentLeft),
        overflowPx: Math.round(inputRect.right - contentRight),
      };
    }

    const controls = Array.from(
      document.querySelectorAll('.theme-segmented, .setting-select, .setting-control, .mediasite-segmented'),
    );
    const controlChecks = controls.map((el) => {
      const row = el.closest('.setting-row');
      const rect = el.getBoundingClientRect();
      const rowRect = row ? row.getBoundingClientRect() : null;
      const fillsRow = rowRect !== null && Math.abs(rect.width - rowRect.width) <= 1.5;
      const withinRow = rowRect !== null && rect.left >= rowRect.left - 1 && rect.right <= rowRect.right + 1;
      return {
        id: el.id || el.querySelector('select, input')?.id || el.className,
        width: Math.round(rect.width),
        rowWidth: rowRect ? Math.round(rowRect.width) : 0,
        fillsRow,
        withinRow,
      };
    });

    return {
      templateBounds,
      controlChecks,
      noHorizontalScroll: document.documentElement.scrollWidth <= window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });

  record(
    'settings narrow (420px): #filename-template-input stays inside its card content box',
    layout.templateBounds !== null && layout.templateBounds.fitsContentBox,
    layout.templateBounds
      ? `input=${layout.templateBounds.inputWidth}px content=${layout.templateBounds.contentWidth}px overflow=${layout.templateBounds.overflowPx}px`
      : 'template input not found',
  );

  const allFillWidth =
    layout.controlChecks.length > 0 && layout.controlChecks.every((item) => item.fillsRow && item.withinRow);
  const failingControls = layout.controlChecks
    .filter((item) => !item.fillsRow || !item.withinRow)
    .map((item) => `${item.id}(${item.width}/${item.rowWidth}px)`);
  record(
    'settings narrow (420px): controls fill 100% row width without overflow',
    allFillWidth && layout.noHorizontalScroll,
    failingControls.length === 0
      ? `checked=${layout.controlChecks.length} scroll=${layout.scrollWidth}/${layout.innerWidth}px`
      : `mismatched=[${failingControls.join(', ')}] scroll=${layout.scrollWidth}/${layout.innerWidth}px`,
  );
}

async function verifySwitchOffContrast(page, theme) {
  const data = await page.evaluate(() => {
    const slider = document.querySelector('.switch input:not(:checked) + .slider');
    if (!slider) return null;

    const parse = (value) => {
      const match = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(value);
      if (!match) return null;
      return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
        a: match[4] === undefined ? 1 : Number(match[4]),
      };
    };
    const composite = (foreground, background) => ({
      r: foreground.r * foreground.a + background.r * (1 - foreground.a),
      g: foreground.g * foreground.a + background.g * (1 - foreground.a),
      b: foreground.b * foreground.a + background.b * (1 - foreground.a),
      a: 1,
    });
    const luminance = (rgb) => {
      const channel = (value) => {
        const v = value / 255;
        return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
    };
    const ratio = (a, b) => {
      const l1 = luminance(a);
      const l2 = luminance(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const body = parse(getComputedStyle(document.body).backgroundColor) ?? { r: 255, g: 255, b: 255, a: 1 };
    const section = slider.closest('.settings-section');
    const rawCard = section ? parse(getComputedStyle(section).backgroundColor) : null;
    const card = rawCard ? composite(rawCard, body) : body;
    const track = parse(getComputedStyle(slider).backgroundColor);
    const knob = parse(getComputedStyle(slider, '::before').backgroundColor);
    if (!track || !knob) return null;

    return {
      track: `rgb(${Math.round(track.r)}, ${Math.round(track.g)}, ${Math.round(track.b)})`,
      knob: `rgb(${Math.round(knob.r)}, ${Math.round(knob.g)}, ${Math.round(knob.b)})`,
      cardRatio: ratio(track, card),
      canvasRatio: ratio(track, body),
      knobRatio: ratio(knob, track),
    };
  });

  record(
    `settings ${theme}: off-state switch track and knob keep >= 3:1 non-text contrast`,
    data !== null && data.cardRatio >= 3 && data.canvasRatio >= 3 && data.knobRatio >= 3,
    data
      ? `track=${data.track} card=${data.cardRatio.toFixed(2)}:1 canvas=${data.canvasRatio.toFixed(2)}:1 knob=${data.knobRatio.toFixed(2)}:1`
      : 'unchecked switch not found',
  );
}

async function verifySettingsDarkA11y(page) {
  const switchContrast = await page.evaluate(() => {
    const slider = document.querySelector('.switch input:checked + .slider');
    if (!slider) return null;
    const track = getComputedStyle(slider).backgroundColor;
    const knob = getComputedStyle(slider, '::before').backgroundColor;

    const parse = (value) => {
      const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value);
      return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
    };
    const luminance = (rgb) => {
      const channels = rgb.map((channel) => {
        const v = channel / 255;
        return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const trackRgb = parse(track);
    const knobRgb = parse(knob);
    if (!trackRgb || !knobRgb) return null;
    const l1 = luminance(trackRgb);
    const l2 = luminance(knobRgb);
    return {
      track,
      knob,
      ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
    };
  });
  record(
    'settings dark: switch knob contrast against the on-state track is >= 3:1',
    switchContrast !== null && switchContrast.ratio >= 3,
    switchContrast
      ? `track=${switchContrast.track} knob=${switchContrast.knob} ratio=${switchContrast.ratio.toFixed(2)}:1`
      : 'switch not found',
  );

  const badgeCursor = await page.locator('#companion-badge').evaluate((el) => getComputedStyle(el).cursor);
  record(
    'settings: non-interactive companion badge does not show a pointer cursor',
    badgeCursor === 'default',
    `cursor=${badgeCursor}`,
  );

  await verifySwitchOffContrast(page, 'dark');
}

async function capture({ context, url, selector, screenshotPath, label, fullPage = false, interact }) {
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(error.message));

  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(350);

  if (selector) {
    await page.locator(selector).screenshot({ path: screenshotPath });
  } else {
    await page.screenshot({ path: screenshotPath, fullPage });
  }

  if (interact) await interact(page);
  const audit = await auditPage(page, label);
  await auditFocusStyle(page, label);
  record(`${label}: no console/page errors`, consoleErrors.length === 0, consoleErrors.slice(0, 2).join('; '));
  await page.close();
  return audit;
}

async function run() {
  if (!fs.existsSync(distDir)) {
    throw new Error(`Extension build not found at ${distDir}. Run npm run build:extension first.`);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const server = createStaticServer(distDir);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });

  const scenarios = [
    {
      key: 'popup',
      theme: 'light',
      state: popupState(),
      viewport: { width: 380, height: 600 },
      url: `${baseUrl}/popup/index.html`,
      selector: '#popup-root',
      screenshot: 'popup-light-380.png',
      interact: verifyPopupDefaults,
    },
    {
      key: 'popup',
      theme: 'dark',
      state: popupState(),
      viewport: { width: 380, height: 600 },
      url: `${baseUrl}/popup/index.html`,
      selector: '#popup-root',
      screenshot: 'popup-dark-380.png',
    },
    {
      key: 'popup failed',
      theme: 'light',
      state: popupFailedState(),
      viewport: { width: 380, height: 600 },
      url: `${baseUrl}/popup/index.html`,
      selector: '#popup-root',
      screenshot: 'popup-failed-light-380.png',
      interact: verifyFailedProgress,
    },
    {
      key: 'popup loading',
      theme: 'light',
      state: popupState(),
      mock: { getStateDelayMs: 5000, disablePortSnapshot: true },
      viewport: { width: 380, height: 600 },
      url: `${baseUrl}/popup/index.html`,
      selector: '#popup-root',
      screenshot: 'popup-loading-light-380.png',
      interact: verifyPopupLoading,
    },
    {
      key: 'popup error',
      theme: 'light',
      state: popupState(),
      mock: { failGetState: true, disablePortSnapshot: true },
      viewport: { width: 380, height: 600 },
      url: `${baseUrl}/popup/index.html`,
      selector: '#popup-root',
      screenshot: 'popup-error-light-380.png',
      interact: verifyPopupErrorRecovery,
    },
    {
      key: 'dashboard',
      theme: 'light',
      state: dashboardState(),
      viewport: { width: 1280, height: 900 },
      url: `${baseUrl}/dashboard/index.html`,
      fullPage: true,
      screenshot: 'dashboard-light-desktop.png',
      interact: verifyDashboardTabs,
    },
    {
      key: 'dashboard',
      theme: 'dark',
      state: dashboardState(),
      viewport: { width: 1280, height: 900 },
      url: `${baseUrl}/dashboard/index.html`,
      fullPage: true,
      screenshot: 'dashboard-dark-desktop.png',
    },
    {
      key: 'dashboard error',
      theme: 'light',
      state: dashboardState(),
      mock: { failGetState: true, disablePortSnapshot: true },
      viewport: { width: 1280, height: 900 },
      url: `${baseUrl}/dashboard/index.html`,
      fullPage: true,
      screenshot: 'dashboard-error-light-desktop.png',
      interact: verifyDashboardErrorRecovery,
    },
    {
      key: 'settings',
      theme: 'light',
      state: settingsState(),
      viewport: { width: 1100, height: 1000 },
      url: `${baseUrl}/settings/index.html`,
      fullPage: true,
      screenshot: 'settings-light-desktop.png',
      interact: verifySettingsControls,
    },
    {
      key: 'settings',
      theme: 'dark',
      state: settingsState(),
      viewport: { width: 1100, height: 1000 },
      url: `${baseUrl}/settings/index.html`,
      fullPage: true,
      screenshot: 'settings-dark-desktop.png',
      interact: verifySettingsDarkA11y,
    },
    {
      key: 'settings narrow',
      theme: 'light',
      state: settingsState(),
      viewport: { width: 420, height: 900 },
      url: `${baseUrl}/settings/index.html`,
      fullPage: true,
      screenshot: 'settings-light-420.png',
      interact: verifySettingsNarrowLayout,
    },
  ];

  console.log('=== VidDock UI verification ===\n');
  for (const scenario of scenarios) {
    const context = await browser.newContext({
      viewport: scenario.viewport,
      colorScheme: scenario.theme,
      deviceScaleFactor: 1,
    });
    await context.addInitScript(installChromeMock, {
      state: scenario.state,
      theme: scenario.theme,
      ...(scenario.mock ?? {}),
    });
    const screenshotPath = path.join(outDir, scenario.screenshot);
    await capture({
      context,
      url: scenario.url,
      selector: scenario.selector,
      screenshotPath,
      label: `${scenario.key} ${scenario.theme}`,
      fullPage: scenario.fullPage,
      interact: scenario.interact,
    });
    console.log(`      screenshot: ${path.relative(rootDir, screenshotPath)}\n`);
    await context.close();
  }

  await browser.close();
  server.close();

  const failed = results.filter((result) => !result.pass);
  console.log('========================================');
  console.log(`Checks: ${results.length} | Passed: ${results.length - failed.length} | Failed: ${failed.length}`);
  console.log(`Screenshots: ${path.relative(rootDir, outDir)}`);
  console.log('========================================');
  if (failed.length > 0) {
    console.error('\nFailures:');
    for (const failure of failed) console.error(`- ${failure.name}: ${failure.details}`);
    process.exit(1);
  }
}

run().catch((error) => {
  console.error('Verification runner failed:', error);
  process.exit(1);
});
