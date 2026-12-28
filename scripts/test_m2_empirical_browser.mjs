import { chromium } from 'playwright';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'apps/extension/dist');

// MIME map for static server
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
    const contentType = mimeMap[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

const results = [];
function record(name, pass, details = '') {
  results.push({ name, pass, details });
  console.log(`${pass ? '✓ [PASS]' : '✗ [FAIL]'} ${name} ${details ? '(' + details + ')' : ''}`);
}

async function run() {
  console.log('=== VidDock M2 Empirical Browser Stress Harness (with Local HTTP Server) ===\n');

  const server = createStaticServer(distDir);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`Local test server running at ${baseUrl}`);

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();

  const chromeMockInit = `
    window.chromeMockState = {
      items: [],
      tasks: [],
      native: { connected: true, version: '1.0.0', ffmpeg: 'ffmpeg 6.0', ffprobe: 'ffprobe 6.0' },
      settings: {
        dualStreamLayout: 'side-by-side',
        directViaChrome: false,
        segmentConcurrency: 6,
        filenameTemplate: '{title} - {quality}',
      },
      tabId: 101,
    };

    window.chrome = {
      runtime: {
        id: 'test-extension-id',
        getURL: (path) => 'chrome-extension://test-extension-id/' + path,
        sendMessage: (msg, callback) => {
          if (msg.type === 'getState') {
            const resp = { ok: true, data: window.chromeMockState };
            if (callback) callback(resp);
            return Promise.resolve(resp);
          }
          if (msg.type === 'startDownload' || msg.type === 'taskAction') {
            const resp = { ok: true, data: { taskId: 'task-live-1' } };
            if (callback) callback(resp);
            return Promise.resolve(resp);
          }
          if (callback) callback({ ok: true });
          return Promise.resolve({ ok: true });
        },
        connect: (opts) => {
          const port = {
            onMessage: {
              addListener: (cb) => { window.__uiPortListener = cb; }
            },
            onDisconnect: { addListener: () => {} },
            postMessage: () => {},
          };
          window.__activeUiPort = port;
          return port;
        },
      },
      storage: {
        local: {
          get: (keys, cb) => {
            const res = { settings: window.chromeMockState.settings, tasks: {} };
            if (cb) cb(res);
            return Promise.resolve(res);
          },
          set: (items, cb) => {
            if (items.settings) Object.assign(window.chromeMockState.settings, items.settings);
            if (cb) cb();
            return Promise.resolve();
          },
        },
        sync: {
          get: (keys, cb) => {
            const res = { settings: window.chromeMockState.settings };
            if (cb) cb(res);
            return Promise.resolve(res);
          },
          set: (items, cb) => {
            if (items.settings) Object.assign(window.chromeMockState.settings, items.settings);
            if (cb) cb();
            return Promise.resolve();
          },
        },
      },
      tabs: {
        query: (query, cb) => {
          const tabs = [{ id: 101, url: 'https://example.com/video', title: 'Example Video' }];
          if (cb) cb(tabs);
          return Promise.resolve(tabs);
        },
        create: (opts) => Promise.resolve({ id: 102 }),
      },
    };
  `;

  // =========================================================================
  // SECTION 1: Target Size Measurements (Bounding Boxes)
  // =========================================================================
  console.log('\n--- SECTION 1: Target Size Measurements (Bounding Boxes) ---');

  // 1.1 Settings Target Sizes (.token-chip)
  {
    const page = await context.newPage();
    await page.addInitScript(chromeMockInit);
    await page.goto(`${baseUrl}/settings/index.html`);
    await page.waitForLoadState('networkidle');

    const tokenChips = await page.$$('.token-chip');
    record('Settings: token chips rendered', tokenChips.length >= 5, `found ${tokenChips.length} chips`);

    for (let i = 0; i < tokenChips.length; i++) {
      const chip = tokenChips[i];
      const box = await chip.boundingBox();
      const text = await chip.textContent();
      const passes = box && box.width >= 24 && box.height >= 24;
      record(
        `Target Size: .token-chip "${text?.trim()}" >= 24x24px`,
        passes,
        `width=${box?.width?.toFixed(1)}px, height=${box?.height?.toFixed(1)}px`,
      );
    }
    await page.close();
  }

  // 1.2 Popup Target Sizes
  {
    const page = await context.newPage();
    await page.addInitScript(chromeMockInit);
    await page.addInitScript(`
      window.chromeMockState.items = [
        {
          id: 'item-1',
          url: 'https://example.com/v1.mp4',
          pageUrl: 'https://example.com',
          tabId: 101,
          title: 'Big Buck Bunny 1080p',
          kind: 'direct',
          source: 'dom',
          hasVideo: true,
          hasAudio: true,
          durationSec: 596,
          thumbnail: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          qualities: [{ id: 'q1', label: '1080p', ref: 'https://example.com/v1.mp4' }],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'item-2',
          url: 'https://example.com/v2.m3u8',
          pageUrl: 'https://example.com',
          tabId: 101,
          title: 'Elephant Dream HLS',
          kind: 'hls',
          source: 'network',
          hasVideo: true,
          hasAudio: true,
          durationSec: 653,
          thumbnail: 'http://127.0.0.1:9999/broken.jpg',
          qualities: [{ id: 'q1', label: '720p', ref: 'https://example.com/v2.m3u8' }],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];
      window.chromeMockState.tasks = [
        {
          id: 'task-live-1',
          title: 'Live Stream Recording',
          state: 'downloading',
          isLive: true,
          sourceUrl: 'https://example.com/live.m3u8',
          progress: { percent: 45, bytesDownloaded: 2048000, bytesPerSec: 102400 },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];
    `);

    await page.setViewportSize({ width: 400, height: 600 });
    await page.goto(`${baseUrl}/popup/index.html`);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);

    // Measure #host-status-pill
    const hostPill = await page.$('#host-status-pill');
    const pillBox = await hostPill?.boundingBox();
    record(
      'Target Size: #host-status-pill >= 24x24px',
      pillBox && pillBox.width >= 24 && pillBox.height >= 24,
      `width=${pillBox?.width?.toFixed(1)}px, height=${pillBox?.height?.toFixed(1)}px`,
    );

    // Measure #btn-refresh-media
    const refreshBtn = await page.$('#btn-refresh-media');
    const refreshBox = await refreshBtn?.boundingBox();
    record(
      'Target Size: #btn-refresh-media >= 24x24px',
      refreshBox && refreshBox.width >= 24 && refreshBox.height >= 24,
      `width=${refreshBox?.width?.toFixed(1)}px, height=${refreshBox?.height?.toFixed(1)}px`,
    );

    // Measure #btn-open-dashboard
    const dashBtn = await page.$('#btn-open-dashboard');
    const dashBox = await dashBtn?.boundingBox();
    record(
      'Target Size: #btn-open-dashboard >= 24x24px',
      dashBox && dashBox.width >= 24 && dashBox.height >= 24,
      `width=${dashBox?.width?.toFixed(1)}px, height=${dashBox?.height?.toFixed(1)}px`,
    );

    // Measure #btn-open-settings
    const settBtn = await page.$('#btn-open-settings');
    const settBox = await settBtn?.boundingBox();
    record(
      'Target Size: #btn-open-settings >= 24x24px',
      settBox && settBox.width >= 24 && settBox.height >= 24,
      `width=${settBox?.width?.toFixed(1)}px, height=${settBox?.height?.toFixed(1)}px`,
    );

    // Measure #btn-download-all
    const btnDownloadAll = await page.$('#btn-download-all');
    const dlAllBox = await btnDownloadAll?.boundingBox();
    record(
      'Target Size: #btn-download-all >= 24x24px',
      dlAllBox && dlAllBox.width >= 24 && dlAllBox.height >= 24,
      `width=${dlAllBox?.width?.toFixed(1)}px, height=${dlAllBox?.height?.toFixed(1)}px`,
    );

    // Measure .media-select-checkbox
    const checkboxes = await page.$$('.media-select-checkbox');
    record('Popup: Media select checkboxes rendered', checkboxes.length === 2, `count=${checkboxes.length}`);
    for (let i = 0; i < checkboxes.length; i++) {
      const cb = checkboxes[i];
      const cbBox = await cb.boundingBox();
      record(
        `Target Size: .media-select-checkbox [${i}] box size`,
        cbBox && cbBox.width >= 14 && cbBox.height >= 14,
        `width=${cbBox?.width?.toFixed(1)}px, height=${cbBox?.height?.toFixed(1)}px`,
      );
    }

    // Measure card action button (.btn-primary)
    const cardDownloadBtn = await page.$('.media-card .btn-primary');
    const cardBtnBox = await cardDownloadBtn?.boundingBox();
    record(
      'Target Size: Media card .btn-primary >= 24x24px',
      cardBtnBox && cardBtnBox.width >= 24 && cardBtnBox.height >= 24,
      `width=${cardBtnBox?.width?.toFixed(1)}px, height=${cardBtnBox?.height?.toFixed(1)}px`,
    );

    // Measure .dock-stop-btn (.btn-sm)
    const dockStopBtn = await page.$('.dock-stop-btn');
    const dockStopBox = await dockStopBtn?.boundingBox();
    record(
      'Target Size: .dock-stop-btn (.btn-sm) >= 24x24px',
      dockStopBox && dockStopBox.width >= 24 && dockStopBox.height >= 24,
      `width=${dockStopBox?.width?.toFixed(1)}px, height=${dockStopBox?.height?.toFixed(1)}px`,
    );

    await page.close();
  }

  // 1.3 Dashboard Target Sizes (.btn-sm)
  {
    const page = await context.newPage();
    await page.addInitScript(chromeMockInit);
    await page.addInitScript(`
      window.chromeMockState.tasks = [
        {
          id: 'task-d-1',
          title: 'Active Download Task',
          state: 'downloading',
          progress: { percent: 30, bytesDownloaded: 1048576, bytesPerSec: 512000 },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        {
          id: 'task-d-2',
          title: 'Completed Task',
          state: 'completed',
          outputPath: '/Users/test/Downloads/video.mp4',
          progress: { percent: 100, bytesDownloaded: 10485760 },
          createdAt: Date.now() - 60000,
          updatedAt: Date.now() - 10000,
        },
        {
          id: 'task-d-3',
          title: 'Paused Task',
          state: 'paused',
          progress: { percent: 50, bytesDownloaded: 5242880 },
          createdAt: Date.now() - 120000,
          updatedAt: Date.now() - 30000,
        },
        {
          id: 'task-d-4',
          title: 'Failed Task',
          state: 'failed',
          errorCode: 'HTTP_403',
          error: 'Forbidden',
          progress: { percent: 10, bytesDownloaded: 102400 },
          createdAt: Date.now() - 180000,
          updatedAt: Date.now() - 40000,
        },
      ];
    `);

    await page.goto(`${baseUrl}/dashboard/index.html`);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);

    const smButtons = await page.$$('.task-actions .btn-sm, .task-actions .icon-button, .task-error-banner .btn-sm');
    record('Dashboard: Rendered action buttons count', smButtons.length >= 6, `found ${smButtons.length} buttons`);

    for (let i = 0; i < smButtons.length; i++) {
      const btn = smButtons[i];
      const box = await btn.boundingBox();
      const txt = (await btn.textContent()) || (await btn.getAttribute('aria-label')) || `btn-${i}`;
      record(
        `Target Size: Dashboard .btn-sm "${txt.trim()}" >= 24x24px`,
        box && box.width >= 24 && box.height >= 24,
        `width=${box?.width?.toFixed(1)}px, height=${box?.height?.toFixed(1)}px`,
      );
    }
    await page.close();
  }

  // =========================================================================
  // SECTION 2: Poster Thumbnail Rendering & Error Fallback
  // =========================================================================
  console.log('\n--- SECTION 2: Poster Thumbnail Rendering & Error Fallback ---');

  {
    const page = await context.newPage();
    const pageConsoleErrors = [];
    page.on('console', (msg) => {
      if (
        msg.type() === 'error' &&
        !msg.text().includes('ERR_CONNECTION_REFUSED') &&
        !msg.text().includes('Failed to load resource')
      ) {
        pageConsoleErrors.push(msg.text());
      }
    });

    await page.addInitScript(chromeMockInit);
    await page.addInitScript(`
      window.chromeMockState.items = [
        {
          id: 'item-valid-poster',
          url: 'https://example.com/v1.mp4',
          pageUrl: 'https://example.com/page',
          tabId: 101,
          title: 'Valid Poster Video',
          kind: 'direct',
          source: 'dom',
          hasVideo: true,
          hasAudio: true,
          thumbnail: 'https://example.com/poster.png',
          qualities: [{ id: 'q1', label: '1080p', ref: 'https://example.com/v1.mp4' }],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'item-broken-poster',
          url: 'https://example.com/v2.mp4',
          pageUrl: 'https://example.com/page',
          tabId: 101,
          title: 'Broken Poster 404 Video',
          kind: 'direct',
          source: 'dom',
          hasVideo: true,
          hasAudio: true,
          thumbnail: 'https://example.com/missing.jpg',
          qualities: [{ id: 'q1', label: '1080p', ref: 'https://example.com/v2.mp4' }],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'item-hostile-poster',
          url: 'https://example.com/v4.mp4',
          pageUrl: 'https://example.com/page',
          tabId: 101,
          title: 'Hostile Loopback Poster Video',
          kind: 'direct',
          source: 'dom',
          hasVideo: true,
          hasAudio: true,
          thumbnail: 'http://127.0.0.1:9999/tracker.jpg',
          qualities: [{ id: 'q1', label: '1080p', ref: 'https://example.com/v4.mp4' }],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'item-data-poster',
          url: 'https://example.com/v5.mp4',
          pageUrl: 'https://example.com/page',
          tabId: 101,
          title: 'Data Poster Video',
          kind: 'direct',
          source: 'dom',
          hasVideo: true,
          hasAudio: true,
          thumbnail: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          qualities: [{ id: 'q1', label: '1080p', ref: 'https://example.com/v5.mp4' }],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'item-no-poster',
          url: 'https://example.com/v3.mp4',
          pageUrl: 'https://example.com/page',
          tabId: 101,
          title: 'No Poster Video',
          kind: 'direct',
          source: 'dom',
          hasVideo: true,
          hasAudio: true,
          qualities: [{ id: 'q1', label: '1080p', ref: 'https://example.com/v3.mp4' }],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];
    `);

    // Poster privacy: only first-party https posters may load. Fulfil the one
    // legitimate fixture; 404 everything else so the fallback path is exercised.
    const posterPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    await page.route('https://example.com/**', (route) => {
      if (route.request().url().endsWith('/poster.png')) {
        return route.fulfill({ status: 200, contentType: 'image/png', body: posterPng });
      }
      return route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
    });

    await page.setViewportSize({ width: 400, height: 600 });
    await page.goto(`${baseUrl}/popup/index.html`);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);

    // 2.1 Valid Poster: verify <img> rendered and visible
    const validImg = await page.$('.media-card[data-item-id="item-valid-poster"] img.media-thumbnail');
    record('Poster: Valid poster renders <img> tag', !!validImg);
    const validImgBox = await validImg?.boundingBox();
    record(
      'Poster: Valid poster image bounding box',
      validImgBox && validImgBox.width > 0 && validImgBox.height > 0,
      `w=${validImgBox?.width}px, h=${validImgBox?.height}px`,
    );

    // Container dimensions (72x44px content + 1px border = 74x46px border-box)
    const validContainer = await page.$('.media-card[data-item-id="item-valid-poster"] .media-thumbnail-container');
    const validContainerBox = await validContainer?.boundingBox();
    record(
      'Poster: Valid container outer dimensions (74x46px border-box)',
      validContainerBox && Math.round(validContainerBox.width) === 74 && Math.round(validContainerBox.height) === 46,
      `w=${validContainerBox?.width}px, h=${validContainerBox?.height}px`,
    );

    // 2.2 Broken/404 Poster: verify onerror executes and replaces with SVG fallback
    const brokenCard = await page.$('.media-card[data-item-id="item-broken-poster"]');
    await page.evaluate(() => {
      const img = document.querySelector('.media-card[data-item-id="item-broken-poster"] img.media-thumbnail');
      if (img && typeof img.onerror === 'function') {
        img.onerror(new Event('error'));
      }
    });
    await page.waitForTimeout(100);

    const fallbackDiv = await brokenCard?.$('.media-thumbnail-fallback');
    record('Poster Fallback: Broken image replaced by .media-thumbnail-fallback', !!fallbackDiv);

    const svgIcon = await fallbackDiv?.$('svg');
    record('Poster Fallback: Fallback contains inline <svg>', !!svgIcon);

    const svgBox = await svgIcon?.boundingBox();
    record(
      'Poster Fallback: Inline SVG has rendered dimensions (24x24px)',
      svgBox && Math.round(svgBox.width) === 24 && Math.round(svgBox.height) === 24,
      `w=${svgBox?.width}px, h=${svgBox?.height}px`,
    );

    // Verify container size did NOT collapse or shift
    const brokenContainer = await brokenCard?.$('.media-thumbnail-container');
    const brokenContainerBox = await brokenContainer?.boundingBox();
    record(
      'Poster Fallback: Container retains identical dimensions without collapsing',
      brokenContainerBox &&
        Math.round(brokenContainerBox.width) === Math.round(validContainerBox.width) &&
        Math.round(brokenContainerBox.height) === Math.round(validContainerBox.height),
      `w=${brokenContainerBox?.width}px, h=${brokenContainerBox?.height}px`,
    );

    // 2.3 No Poster: verify layout renders title cleanly without empty thumbnail container
    const noPosterCard = await page.$('.media-card[data-item-id="item-no-poster"]');
    const noPosterThumb = await noPosterCard?.$('.media-thumbnail-container');
    record('Poster: Item without poster does not render thumbnail container', noPosterThumb === null);

    // 2.3b Poster privacy gate: page-controlled hostile posters must never load.
    const hostileImg = await page.$('.media-card[data-item-id="item-hostile-poster"] img.media-thumbnail');
    const hostileFallback = await page.$('.media-card[data-item-id="item-hostile-poster"] .media-thumbnail-fallback');
    record(
      'Poster privacy: loopback/cross-origin poster is not loaded',
      hostileImg === null && !!hostileFallback,
      `img=${!!hostileImg} fallback=${!!hostileFallback}`,
    );

    const dataImg = await page.$('.media-card[data-item-id="item-data-poster"] img.media-thumbnail');
    const dataFallback = await page.$('.media-card[data-item-id="item-data-poster"] .media-thumbnail-fallback');
    record(
      'Poster privacy: data: poster is not loaded',
      dataImg === null && !!dataFallback,
      `img=${!!dataImg} fallback=${!!dataFallback}`,
    );

    record(
      'Poster Fallback: Zero JavaScript console errors encountered',
      pageConsoleErrors.length === 0,
      pageConsoleErrors.length ? pageConsoleErrors.join('; ') : 'clean',
    );

    await page.close();
  }

  // 2.4 Dashboard Poster & Fallback
  {
    const page = await context.newPage();
    await page.addInitScript(chromeMockInit);
    await page.addInitScript(`
      window.chromeMockState.tasks = [
        {
          id: 'task-poster-valid',
          title: 'Task With Valid Thumbnail',
          state: 'downloading',
          pageUrl: 'https://example.com/page',
          sourceUrl: 'https://example.com/task-valid.mp4',
          thumbnail: 'https://example.com/poster.png',
          progress: { percent: 50, bytesDownloaded: 1048576 },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        {
          id: 'task-poster-broken',
          title: 'Task With Broken 404 Thumbnail',
          state: 'downloading',
          pageUrl: 'https://example.com/page',
          sourceUrl: 'https://example.com/task-broken.mp4',
          thumbnail: 'https://example.com/missing.jpg',
          progress: { percent: 50, bytesDownloaded: 1048576 },
          createdAt: Date.now() - 5000,
          updatedAt: Date.now() - 5000,
        },
        {
          id: 'task-poster-hostile',
          title: 'Task With Hostile Loopback Thumbnail',
          state: 'downloading',
          pageUrl: 'https://example.com/page',
          sourceUrl: 'https://example.com/task-hostile.mp4',
          thumbnail: 'http://127.0.0.1:9999/tracker.jpg',
          progress: { percent: 50, bytesDownloaded: 1048576 },
          createdAt: Date.now() - 9000,
          updatedAt: Date.now() - 9000,
        },
      ];
    `);

    const dashboardPosterPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    await page.route('https://example.com/**', (route) => {
      if (route.request().url().endsWith('/poster.png')) {
        return route.fulfill({ status: 200, contentType: 'image/png', body: dashboardPosterPng });
      }
      return route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
    });

    await page.goto(`${baseUrl}/dashboard/index.html`);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);

    const taskCards = await page.$$('.task-card');
    record('Dashboard Poster: Task cards rendered', taskCards.length === 3, `count=${taskCards.length}`);

    // Card 0: valid first-party https poster
    const validCard = taskCards[0];
    const validTaskImg = await validCard?.$('img.task-thumbnail');
    record('Dashboard Poster: Valid task thumbnail renders <img>', !!validTaskImg);

    // Card 1: broken poster fallback
    const brokenCard = taskCards[1];
    await page.evaluate(() => {
      const cards = document.querySelectorAll('.task-card');
      const brokenImg = cards[1]?.querySelector('img.task-thumbnail');
      if (brokenImg && typeof brokenImg.onerror === 'function') {
        brokenImg.onerror(new Event('error'));
      }
    });
    await page.waitForTimeout(100);

    const dashboardFallback = await brokenCard?.$('.task-thumbnail-fallback svg');
    record('Dashboard Poster Fallback: Broken thumbnail falls back to inline SVG', !!dashboardFallback);

    // Card 2: hostile loopback poster must never be loaded (privacy gate)
    const hostileCard = taskCards[2];
    const hostileTaskImg = await hostileCard?.$('img.task-thumbnail');
    const hostileTaskFallback = await hostileCard?.$('.task-thumbnail-fallback svg');
    record(
      'Dashboard Poster privacy: loopback/cross-origin thumbnail is not loaded',
      !hostileTaskImg && !!hostileTaskFallback,
      `img=${!!hostileTaskImg} fallback=${!!hostileTaskFallback}`,
    );

    await page.close();
  }

  // =========================================================================
  // SECTION 3: ARIA Attributes & Live Region Announcements
  // =========================================================================
  console.log('\n--- SECTION 3: ARIA Attributes & Live Regions ---');

  // 3.1 Popup ARIA attributes & dynamic updates
  {
    const page = await context.newPage();
    await page.addInitScript(chromeMockInit);
    await page.goto(`${baseUrl}/popup/index.html`);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);

    // 3.1.1 #media-count live region
    const mediaCountEl = await page.$('#media-count');
    const ariaLive = await mediaCountEl?.getAttribute('aria-live');
    const role = await mediaCountEl?.getAttribute('role');
    record('ARIA: #media-count has aria-live="polite"', ariaLive === 'polite', `actual: ${ariaLive}`);
    record('ARIA: #media-count has role="status"', role === 'status', `actual: ${role}`);

    const initialCount = await mediaCountEl?.textContent();
    record('ARIA Live: Initial media count is "0"', initialCount?.trim() === '0', `count: ${initialCount}`);

    // Dynamic count update via refresh
    await page.evaluate(() => {
      window.chromeMockState.items = [
        {
          id: 'dynamic-1',
          url: 'https://example.com/v1.mp4',
          pageUrl: 'https://example.com',
          tabId: 101,
          title: 'Video 1',
          kind: 'direct',
          source: 'dom',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
        {
          id: 'dynamic-2',
          url: 'https://example.com/v2.mp4',
          pageUrl: 'https://example.com',
          tabId: 101,
          title: 'Video 2',
          kind: 'direct',
          source: 'dom',
          hasVideo: true,
          hasAudio: true,
          qualities: [],
          audioTracks: [],
          subtitles: [],
          detectedAt: Date.now(),
        },
      ];
      const rescanBtn = document.getElementById('btn-refresh-media');
      rescanBtn?.click();
    });
    await page.waitForTimeout(600);

    const updatedCount = await mediaCountEl?.textContent();
    record(
      'ARIA Live: Dynamic items addition updates #media-count to "2"',
      updatedCount?.trim() === '2',
      `count: ${updatedCount}`,
    );

    // 3.1.2 Progress bar in popup dock
    await page.evaluate(() => {
      const activeTask = {
        id: 'task-progress-1',
        title: 'Progressing Download',
        state: 'downloading',
        progress: { percent: 25, bytesDownloaded: 250000, bytesPerSec: 50000 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      window.chromeMockState.tasks = [activeTask];
      window.__uiPortListener?.({ type: 'snapshot', tasks: [activeTask] });
    });
    await page.waitForTimeout(300);

    const dockTrack = await page.$('.tasks-summary-dock .progress-track');
    record(
      'ARIA Progressbar: Dock progress element has role="progressbar"',
      (await dockTrack?.getAttribute('role')) === 'progressbar',
    );
    record('ARIA Progressbar: Dock has aria-valuemin="0"', (await dockTrack?.getAttribute('aria-valuemin')) === '0');
    record(
      'ARIA Progressbar: Dock has aria-valuemax="100"',
      (await dockTrack?.getAttribute('aria-valuemax')) === '100',
    );
    record(
      'ARIA Progressbar: Dock dynamic aria-valuenow reflects 25%',
      (await dockTrack?.getAttribute('aria-valuenow')) === '25',
      `valuenow: ${await dockTrack?.getAttribute('aria-valuenow')}`,
    );

    // Dynamic progress update to 75%
    await page.evaluate(() => {
      const updated = {
        id: 'task-progress-1',
        title: 'Progressing Download',
        state: 'downloading',
        progress: { percent: 75, bytesDownloaded: 750000, bytesPerSec: 50000 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      window.__uiPortListener?.({ type: 'task.update', task: updated });
    });
    await page.waitForTimeout(200);

    const updatedVal = await dockTrack?.getAttribute('aria-valuenow');
    record(
      'ARIA Progressbar: Dynamic update changes aria-valuenow to "75"',
      updatedVal === '75',
      `actual: ${updatedVal}`,
    );

    // Dynamic update to failed state
    await page.evaluate(() => {
      const failed = {
        id: 'task-progress-1',
        title: 'Progressing Download',
        state: 'failed',
        progress: { percent: 75, bytesDownloaded: 750000, bytesPerSec: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      window.__uiPortListener?.({ type: 'task.update', task: failed });
    });
    await page.waitForTimeout(200);

    const failedVal = await dockTrack?.getAttribute('aria-valuenow');
    const failedWidth = await page.$eval('#dock-progress-fill', (el) => el.style.width);
    const failedValueText = await dockTrack?.getAttribute('aria-valuetext');
    record(
      'ARIA Progressbar: Failed task keeps its real aria-valuenow of "75"',
      failedVal === '75',
      `actual: ${failedVal}`,
    );
    record(
      'ARIA Progressbar: Failed task does not falsely report 100% width',
      failedWidth === '75%',
      `actual: ${failedWidth}`,
    );
    record(
      'ARIA Progressbar: Failed task exposes "Failed at 75%" aria-valuetext',
      failedValueText === 'Failed at 75%',
      `actual: ${failedValueText}`,
    );

    await page.close();
  }

  // 3.2 Dashboard Task Card Progress Bar ARIA attributes
  {
    const page = await context.newPage();
    await page.addInitScript(chromeMockInit);
    await page.addInitScript(`
      window.chromeMockState.tasks = [
        {
          id: 'dashboard-task-aria',
          title: 'Lecture Video 101',
          state: 'downloading',
          progress: { percent: 63, bytesDownloaded: 6300000, bytesPerSec: 100000 },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];
    `);

    await page.goto(`${baseUrl}/dashboard/index.html`);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);

    const taskCards = await page.$$('.task-card');
    record('Dashboard ARIA: Task card rendered', taskCards.length === 1, `count=${taskCards.length}`);

    const taskTrack = await taskCards[0]?.$('.progress-track');
    record(
      'ARIA Dashboard: Task track has role="progressbar"',
      (await taskTrack?.getAttribute('role')) === 'progressbar',
    );
    record(
      'ARIA Dashboard: Task track has aria-valuemin="0"',
      (await taskTrack?.getAttribute('aria-valuemin')) === '0',
    );
    record(
      'ARIA Dashboard: Task track has aria-valuemax="100"',
      (await taskTrack?.getAttribute('aria-valuemax')) === '100',
    );
    record(
      'ARIA Dashboard: Task track has aria-valuenow="63"',
      (await taskTrack?.getAttribute('aria-valuenow')) === '63',
      `valuenow: ${await taskTrack?.getAttribute('aria-valuenow')}`,
    );
    const ariaLabel = await taskTrack?.getAttribute('aria-label');
    record(
      'ARIA Dashboard: Task track has descriptive aria-label',
      ariaLabel === 'Download progress for Lecture Video 101',
      `label: ${ariaLabel}`,
    );

    await page.close();
  }

  await browser.close();
  server.close();

  // =========================================================================
  // SUMMARY REPORT
  // =========================================================================
  const failed = results.filter((r) => !r.pass);
  console.log(`\n========================================`);
  console.log(`Total Empirical Checks: ${results.length}`);
  console.log(`Passed: ${results.length - failed.length}`);
  console.log(`Failed: ${failed.length}`);
  console.log(`========================================`);

  if (failed.length > 0) {
    console.error('\nFAILURES DETECTED:');
    for (const f of failed) {
      console.error(`- ${f.name}: ${f.details}`);
    }
    process.exit(1);
  } else {
    console.log('\nALL EMPIRICAL M2 STRESS TESTS PASSED CLEANLY IN CHROMIUM!');
    process.exit(0);
  }
}

run().catch((err) => {
  console.error('Unexpected runner error:', err);
  process.exit(1);
});
