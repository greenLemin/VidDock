/**
 * Real-browser validation for the unpacked Chrome extension.
 *
 * Loads apps/extension/dist into Chromium via Playwright, then verifies:
 *  - the MV3 service worker starts and survives a persistent-profile restart,
 *  - the content script reports a <video> item with source === 'dom'
 *    (not merely a webRequest-sniffed duplicate),
 *  - the webRequest sniffer parses a real HLS master playlist with variants,
 *  - the dashboard hydrates a persisted task and Retry creates a real
 *    chrome.downloads entry whose completed file size exactly matches the
 *    fixture byte count,
 *  - the real popup page, opened as an extension tab, renders a media card and
 *    Download button from seeded chrome.storage.session data,
 *  - the settings page loads against the real extension APIs without errors.
 *
 * Screenshots are written to docs/verification/.
 * Run after `npm run build:extension`: node scripts/verify_extension_e2e.mjs
 * Fixtures under .tmp/fixtures are generated on demand (requires FFmpeg) when missing.
 */
/* global chrome */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = path.join(root, 'apps', 'extension', 'dist');
const fixtures = path.join(root, '.tmp', 'fixtures');
const sampleFixturePath = path.join(fixtures, 'sample.mp4');

if (!fs.existsSync(sampleFixturePath)) {
  console.log('E2E fixture media is missing; generating with tests/helpers/fixtures.ts ensureFixtures()...');
  const { ensureFixtures } = await import('../tests/helpers/fixtures.ts');
  await ensureFixtures();
}

const sampleFixtureSize = fs.existsSync(sampleFixturePath) ? fs.statSync(sampleFixturePath).size : 0;
const screenshots = path.join(root, 'docs', 'verification');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-ext-e2e-'));
const results = [];
let failures = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`  ${ok ? '✓ [PASS]' : '✗ [FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function contentType(file) {
  if (file.endsWith('.mp4')) return 'video/mp4';
  if (file.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (file.endsWith('.ts')) return 'video/mp2t';
  if (file.endsWith('.vtt')) return 'text/vtt';
  return 'application/octet-stream';
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/page.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><title>VidDock E2E Sample Page</title></head><body>' +
        '<h1>E2E</h1><video id="v" width="320" height="180" controls poster="/poster.png" ' +
        'src="/sample.mp4"></video></body></html>',
    );
    return;
  }
  if (url.pathname === '/hls-page.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><title>VidDock HLS E2E</title></head><body>' +
        '<video id="v" width="320" height="180" controls src="/hls/master.m3u8"></video>' +
        '</body></html>',
    );
    return;
  }
  const file = path.join(fixtures, url.pathname.replace(/^\/+/, ''));
  if (!file.startsWith(fixtures) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': contentType(file), 'content-length': fs.statSync(file).size });
  fs.createReadStream(file).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function launchExtension() {
  return chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1280, height: 900 },
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-component-update',
    ],
  });
}

let context;
let sw;
let extensionId;
try {
  fs.mkdirSync(screenshots, { recursive: true });
  context = await launchExtension();

  [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
  extensionId = new URL(sw.url()).host;
  check('MV3 service worker starts', Boolean(extensionId), extensionId);

  // --- Real content-script detection ---
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(`${base}/page.html`, { waitUntil: 'load' });
  await page.waitForTimeout(1500);

  const pageTab = await sw.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url === url || t.url === url + '/') ?? null;
  }, `${base}/page.html`);
  check('test page tab is visible to the extension', Boolean(pageTab?.id), pageTab?.id ? `tab ${pageTab.id}` : '');

  const directStorage = pageTab?.id
    ? await sw.evaluate(async (tabId) => {
        const key = `media_tab_${tabId}`;
        const res = await chrome.storage.session.get(key);
        return res[key] ?? [];
      }, pageTab.id)
    : [];
  const directItem = directStorage.find((item) => String(item.url).includes('/sample.mp4'));
  check('content script detects a real <video> element', Boolean(directItem), directItem?.title ?? '');
  check(
    'detected item originates from the DOM content script (not the webRequest sniffer)',
    directItem?.source === 'dom',
    directItem?.source ?? 'missing',
  );
  check('detected item carries the page URL', Boolean(directItem?.pageUrl?.includes('/page.html')));
  check('monolithic MP4 is classified as direct', directItem?.kind === 'direct');

  // --- Real HLS sniff + manifest parsing ---
  const hlsPage = await context.newPage();
  await hlsPage.goto(`${base}/hls-page.html`, { waitUntil: 'load' });
  await hlsPage.waitForTimeout(2500);
  const hlsTab = await sw.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url === url) ?? null;
  }, `${base}/hls-page.html`);
  const hlsStorage = hlsTab?.id
    ? await sw.evaluate(async (tabId) => {
        const key = `media_tab_${tabId}`;
        const res = await chrome.storage.session.get(key);
        return res[key] ?? [];
      }, hlsTab.id)
    : [];
  const hlsItem = hlsStorage.find((item) => item.kind === 'hls');
  check('HLS manifest is detected', Boolean(hlsItem), hlsItem?.url ?? '');
  check(
    'HLS master playlist exposes variants',
    (hlsItem?.qualities?.length ?? 0) >= 2,
    `${hlsItem?.qualities?.length ?? 0} qualities`,
  );

  // --- Dashboard UI + real Chrome download through TaskCoordinator ---
  const title = `VidDock E2E Download ${Date.now()}`;
  const taskId = `task_e2e_${Date.now()}`;
  await sw.evaluate(
    async ({ taskId, title, url, pageUrl }) => {
      const now = Date.now();
      const task = {
        id: taskId,
        engine: 'chrome',
        kind: 'direct',
        title,
        sourceUrl: url,
        pageUrl,
        qualityLabel: 'Original',
        state: 'failed',
        error: 'Seeded for real-browser verification.',
        progress: {
          bytesDownloaded: 0,
          bytesPerSec: 0,
          segmentsDone: 0,
          segmentsTotal: 0,
          percent: 0,
          elapsedMs: 0,
        },
        createdAt: now,
        updatedAt: now,
      };
      const stored = await chrome.storage.local.get('tasks');
      const tasks = stored.tasks && typeof stored.tasks === 'object' ? stored.tasks : {};
      tasks[taskId] = task;
      await chrome.storage.local.set({ tasks });
    },
    { taskId, title, url: `${base}/sample.mp4`, pageUrl: `${base}/page.html` },
  );

  // Restart the browser with the same profile so the coordinator hydrates the persisted task
  // from storage.local, exercising the real MV3 service-worker recovery path.
  await context.close();
  context = await launchExtension();
  [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
  check('extension restarts with the same id', new URL(sw.url()).host === extensionId, new URL(sw.url()).host);

  const dashboard = await context.newPage();
  const dashboardErrors = [];
  dashboard.on('pageerror', (e) => dashboardErrors.push(String(e)));
  await dashboard.goto(`chrome-extension://${extensionId}/dashboard/index.html`, { waitUntil: 'load' });
  await dashboard.waitForTimeout(1200);
  const dashboardText = await dashboard.locator('body').innerText();
  check('dashboard renders the download task', dashboardText.includes(title), title);
  check('dashboard exposes a Retry action', (await dashboard.locator('.btn-retry').count()) > 0);
  await dashboard.screenshot({ path: path.join(screenshots, 'dashboard-real-extension.png'), fullPage: true });

  await dashboard.locator('.btn-retry').first().click();
  let downloadItem;
  for (let i = 0; i < 60; i++) {
    const items = await sw.evaluate(async () => chrome.downloads.search({}));
    downloadItem = items.find((d) => String(d.filename).includes(title) || String(d.url).includes('/sample.mp4'));
    if (downloadItem?.state === 'complete') break;
    await dashboard.waitForTimeout(250);
  }
  check('dashboard Retry starts a real chrome.downloads entry', Boolean(downloadItem), downloadItem?.state ?? 'none');
  check('Chrome download completes', downloadItem?.state === 'complete', downloadItem?.state ?? 'none');
  const downloadedSize =
    downloadItem?.filename && fs.existsSync(downloadItem.filename) ? fs.statSync(downloadItem.filename).size : null;
  check(
    'downloaded file size exactly equals the fixture size',
    sampleFixtureSize > 0 && downloadedSize === sampleFixtureSize,
    `${downloadedSize ?? 'missing'} / ${sampleFixtureSize} bytes`,
  );
  const storedTasks = await sw.evaluate(async () => chrome.storage.local.get('tasks'));
  const storedTask = storedTasks.tasks?.[taskId];
  check('persisted task reflects completion', storedTask?.state === 'completed', storedTask?.state ?? 'missing');

  // --- Real popup page renders a media item seeded in chrome.storage.session ---
  // Seed before the first popup navigation so the background's per-tab memory
  // cache is hydrated from storage rather than from an earlier empty snapshot.
  const knownTabIds = await sw.evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.id));
  const popup = await context.newPage();
  const popupErrors = [];
  popup.on('pageerror', (error) => popupErrors.push(String(error)));
  await popup.setViewportSize({ width: 380, height: 600 });
  await popup.goto('about:blank');
  const popupTab = await sw.evaluate(async (knownIds) => {
    const tabs = await chrome.tabs.query({});
    const created = tabs.filter((tab) => !knownIds.includes(tab.id));
    return created.length > 0 ? created[created.length - 1] : null;
  }, knownTabIds);
  check(
    'popup extension tab is visible to the service worker',
    Boolean(popupTab?.id),
    popupTab?.id ? `tab ${popupTab.id}` : 'missing',
  );

  const seededMediaKey = popupTab?.id ? `media_tab_${popupTab.id}` : '';
  const seededItem = {
    id: 'e2e_popup_media_1',
    tabId: popupTab?.id ?? -1,
    kind: 'direct',
    url: `${base}/sample.mp4`,
    title: 'Real Extension Popup Item',
    pageUrl: `${base}/page.html`,
    durationSec: 596,
    qualities: [{ id: 'q0', label: 'Original', ref: `${base}/sample.mp4` }],
    audioTracks: [],
    subtitles: [],
    source: 'dom',
    hasVideo: true,
    hasAudio: true,
    detectedAt: Date.now(),
  };
  if (seededMediaKey) {
    await sw.evaluate(
      async ({ key, item }) => {
        await chrome.storage.session.set({ [key]: [item] });
      },
      { key: seededMediaKey, item: seededItem },
    );
  }
  // The screenshot must show the rendered popup, not the first-run modal.
  await sw.evaluate(async () => {
    await chrome.storage.local.set({ hasSeenOnboarding: true });
  });

  const popupUrl = `chrome-extension://${extensionId}/popup/index.html`;
  await popup.bringToFront();
  await popup.goto(popupUrl, { waitUntil: 'load' });
  await popup.waitForTimeout(1200);
  const popupCardSelector = '.media-card[data-item-id="e2e_popup_media_1"]';
  check(
    'real popup renders the seeded media card',
    (await popup.locator(popupCardSelector).count()) > 0 &&
      (await popup.locator(popupCardSelector).innerText()).includes('Real Extension Popup Item'),
  );

  await popup.reload({ waitUntil: 'load' });
  await popup.waitForTimeout(1000);
  const completedStatusText = (
    (await popup
      .locator(`${popupCardSelector} .card-task-status--completed`)
      .first()
      .innerText()
      .catch(() => '')) || ''
  ).trim();
  const downloadButtonText = (
    (await popup
      .locator(`${popupCardSelector} button.card-task-redownload, ${popupCardSelector} button.btn-primary`)
      .first()
      .innerText()
      .catch(() => '')) || ''
  ).trim();
  check(
    'real popup keeps the seeded card after reload and syncs completed task status',
    (await popup.locator(popupCardSelector).count()) > 0 &&
      completedStatusText === 'Downloaded' &&
      downloadButtonText.includes('Download Again'),
    `status="${completedStatusText}" button="${downloadButtonText}"`,
  );
  check('real popup has no uncaught page errors', popupErrors.length === 0, popupErrors.join('; '));
  await popup.screenshot({ path: path.join(screenshots, 'popup-real-extension-380.png') });

  if (seededMediaKey) {
    await sw.evaluate(async (key) => {
      await chrome.storage.session.remove(key);
    }, seededMediaKey);
  }
  await popup.close();

  // --- Settings page loads against real APIs ---
  const settings = await context.newPage();
  const settingsErrors = [];
  settings.on('pageerror', (e) => settingsErrors.push(String(e)));
  await settings.goto(`chrome-extension://${extensionId}/settings/index.html`, { waitUntil: 'load' });
  await settings.waitForTimeout(800);
  const settingsText = await settings.locator('body').innerText();
  check(
    'settings page renders',
    settingsText.includes('VidDock Settings') || settingsText.includes('DOWNLOAD PREFERENCES'),
  );
  check('settings page has no uncaught page errors', settingsErrors.length === 0, settingsErrors.join('; '));

  check('content page has no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
  check('dashboard has no uncaught page errors', dashboardErrors.length === 0, dashboardErrors.join('; '));
} catch (error) {
  check('real-extension harness completed', false, error instanceof Error ? error.message : String(error));
} finally {
  try {
    await context?.close();
  } catch {}
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log('\n========================================');
console.log(`Real Extension E2E: ${results.length - failures} passed, ${failures} failed`);
console.log('========================================');
process.exit(failures === 0 ? 0 : 1);
