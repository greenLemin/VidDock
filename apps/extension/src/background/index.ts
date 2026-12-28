import type {
  BgRequest,
  BgResponse,
  CompanionDiagnosticSnapshot,
  ContentReport,
  DiagnosticReport,
  ExtensionTaskSummaryCounts,
  HostDiagnosticsData,
  PopupState,
} from '@viddock/shared';
import {
  DIAGNOSTIC_PRIVACY_NOTICE,
  isActive,
  redactHomePaths,
  sanitizeDiagnosticText,
  sanitizeHostDiagnostics,
  sanitizeTaskForDiagnostics,
} from '@viddock/shared';
import { lifecycle } from './lifecycle.ts';
import { mediaStore } from './media_store.ts';
import { nativeClient } from './native_client.ts';
import { sniffer } from './sniffer.ts';
import { sanitizeTerminalTaskForStorage, taskCoordinator } from './task_coordinator.ts';

// 0. Resource gating: re-evaluate the watchdog alarm whenever persisted native work changes.
// (The host port state is intentionally not a gate: NativeClient connects on every SW wake.)
taskCoordinator.onWorkStateChange(() => {
  void lifecycle.updateWatchdogAlarm();
});

// 1. Initialize subsystems
taskCoordinator.init().catch(() => {});

let chromeListenersRegistered = false;
let webRequestListenersRegistered = false;

/** Privileged request types may only come from VidDock's own extension pages, never content scripts. */
const PRIVILEGED_REQUEST_TYPES: ReadonlySet<BgRequest['type']> = new Set<BgRequest['type']>([
  'getState',
  'refresh',
  'startDownload',
  'taskAction',
  'redownload',
  'clearCompleted',
  'clearFinished',
  'getSettings',
  'setSettings',
  'nativeStatus',
  'diagnostics',
  'getDiagnosticReport',
  'cacheInfo',
  'cacheClear',
]);

/**
 * Accept privileged RPC only from this extension's own pages. `sender.tab` is not sufficient
 * because the dashboard lives in a tab; the sender URL must be an extension-page URL.
 */
export function isTrustedExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  try {
    if (typeof chrome === 'undefined' || !chrome.runtime?.id || typeof chrome.runtime.getURL !== 'function') {
      return false;
    }
    if (!sender || sender.id !== chrome.runtime.id) return false;
    if (typeof sender.url !== 'string') return false;
    return sender.url.startsWith(chrome.runtime.getURL(''));
  } catch {
    return false;
  }
}

export function isPrivilegedRequestType(type: unknown): boolean {
  return typeof type === 'string' && PRIVILEGED_REQUEST_TYPES.has(type as BgRequest['type']);
}

/** Register Chrome APIs synchronously at module load (MV3 requirement). */
export function registerChromeListeners(): void {
  if (chromeListenersRegistered) return;
  if (typeof chrome === 'undefined' || !chrome.downloads?.onChanged) return;

  chrome.downloads.onChanged.addListener((delta) => {
    taskCoordinator.handleChromeDownloadDelta(delta);
  });
  chromeListenersRegistered = true;
}

/** WebRequest listeners use request metadata to detect page media and safe Mediasite GET endpoints. */
export function registerWebRequestListeners(): void {
  if (webRequestListenersRegistered) return;
  if (typeof chrome === 'undefined' || !chrome.webRequest) return;

  if (chrome.webRequest.onBeforeRequest) {
    chrome.webRequest.onBeforeRequest.addListener(
      sniffer.onBeforeRequest,
      { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media'] },
      ['requestBody'],
    );
  }

  if (chrome.webRequest.onHeadersReceived) {
    chrome.webRequest.onHeadersReceived.addListener(
      (details) => {
        void sniffer.onHeadersReceived(details);
      },
      { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media'] },
      ['responseHeaders'],
    );
  }

  webRequestListenersRegistered = true;
}

// 2. Synchronous Top-Level Event Listeners (Manifest V3 Compliance)
if (typeof chrome !== 'undefined') {
  if (chrome.downloads?.onChanged) {
    registerChromeListeners();
  }
  if (chrome.runtime?.onInstalled) chrome.runtime.onInstalled.addListener(lifecycle.onInstalled);
  if (chrome.runtime?.onStartup) chrome.runtime.onStartup.addListener(lifecycle.onStartup);
  if (chrome.alarms?.onAlarm) chrome.alarms.onAlarm.addListener(lifecycle.onAlarm);

  if (chrome.tabs?.onUpdated) chrome.tabs.onUpdated.addListener(sniffer.onTabUpdated);
  if (chrome.tabs?.onRemoved) chrome.tabs.onRemoved.addListener(sniffer.onTabRemoved);
  if (chrome.tabs?.onActivated) chrome.tabs.onActivated.addListener(sniffer.onTabActivated);

  if (chrome.webRequest) {
    registerWebRequestListeners();
  }

  if (chrome.notifications?.onClicked) {
    chrome.notifications.onClicked.addListener(handleNotificationClick);
  }

  if (chrome.notifications?.onButtonClicked) {
    chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
      void handleNotificationButtonClick(notificationId, buttonIndex);
    });
  }

  if (chrome.runtime?.onConnect) {
    chrome.runtime.onConnect.addListener(handleUiPortConnection);
  }

  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener(handleRuntimeMessage);
  }
}

export async function handleNotificationClick(): Promise<void> {
  const dashboardUrl =
    typeof chrome !== 'undefined' && chrome.runtime?.getURL
      ? chrome.runtime.getURL('dashboard/index.html')
      : 'dashboard/index.html';

  const openDashboard = async () => {
    try {
      if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
        await chrome.tabs.create({ url: dashboardUrl });
      }
    } catch {
      if (typeof chrome !== 'undefined' && chrome.windows?.create) {
        try {
          await chrome.windows.create({ url: dashboardUrl, focused: true });
        } catch {}
      }
    }
  };

  try {
    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      const tabs = await chrome.tabs.query({ url: dashboardUrl });
      if (tabs.length > 0 && tabs[0]?.id) {
        try {
          await chrome.tabs.update(tabs[0].id, { active: true });
          if (tabs[0].windowId && typeof chrome.windows !== 'undefined' && chrome.windows.update) {
            await chrome.windows.update(tabs[0].windowId, { focused: true });
          }
        } catch {
          await openDashboard();
        }
      } else {
        await openDashboard();
      }
    } else {
      await openDashboard();
    }
  } catch {
    await openDashboard();
  }
}

/**
 * Handle a completion/failure notification button click. Body clicks keep opening the dashboard.
 * `getNotificationButtonAction` maps notificationId + button index to the task action.
 */
export async function handleNotificationButtonClick(notificationId: string, buttonIndex: number): Promise<void> {
  let target: ReturnType<typeof taskCoordinator.getNotificationButtonAction> = null;
  try {
    target = taskCoordinator.getNotificationButtonAction(notificationId, buttonIndex);
  } catch {
    target = null;
  }
  if (!target || target.action === 'dashboard') {
    await handleNotificationClick();
    return;
  }
  try {
    await taskCoordinator.handleTaskAction(target.taskId, target.action);
  } catch {}
}

export function handleUiPortConnection(port: chrome.runtime.Port): void {
  if (port.name !== 'viddock-ui') return;

  // UI ports stream full task snapshots, so they are privileged too: content scripts (page URL
  // sender) must not be able to subscribe to them.
  const sender = port.sender as chrome.runtime.MessageSender | undefined;
  if (!sender || !isTrustedExtensionPageSender(sender)) {
    console.warn('[VidDock] Rejected viddock-ui port from an untrusted sender');
    try {
      port.disconnect();
    } catch {}
    return;
  }

  taskCoordinator.registerUiPort(port);
}

export function handleRuntimeMessage(
  message: BgRequest | ContentReport,
  sender: chrome.runtime.MessageSender,
  sendResponse: (res: BgResponse | { ok: true } | { ok: false; error: string }) => void,
): boolean {
  // 1. Content Script Reports (domMedia, mediasiteOptions, MEDIA_DETECTED)
  if (
    message &&
    typeof message === 'object' &&
    'type' in message &&
    (message.type === 'domMedia' || message.type === 'mediasiteOptions' || message.type === 'MEDIA_DETECTED')
  ) {
    const tabId = sender.tab?.id ?? -1;
    if (tabId <= 0) {
      sendResponse({ ok: false, error: 'Invalid tab ID' });
      return false;
    }
    sniffer
      .handleContentReport(tabId, message as ContentReport, sender)
      .then(() => {
        sendResponse({ ok: true });
      })
      .catch((err: unknown) => {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  // 2. Background Requests from Popup, Dashboard, Settings (privileged: extension pages only)
  const req = message as BgRequest;
  const requestType = req && typeof req === 'object' ? (req as { type?: unknown }).type : undefined;
  if (isPrivilegedRequestType(requestType) && !isTrustedExtensionPageSender(sender)) {
    sendResponse({ ok: false, error: 'Rejected privileged request from an untrusted sender' });
    return false;
  }
  (async () => {
    try {
      switch (req.type) {
        case 'getState': {
          await taskCoordinator.init();
          let tabId = req.tabId;
          let tabTitle = 'Current Page';
          let tabUrl = '';

          if (tabId === undefined) {
            if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
              const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
              if (tab) {
                tabId = tab.id ?? -1;
                tabTitle = tab.title ?? tabTitle;
                tabUrl = tab.url ?? tabUrl;
              } else {
                tabId = -1;
              }
            } else {
              tabId = -1;
            }
          } else {
            try {
              if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
                const tab = await chrome.tabs.get(tabId);
                tabTitle = tab.title ?? tabTitle;
                tabUrl = tab.url ?? tabUrl;
              }
            } catch {}
          }

          const items = tabId !== undefined && tabId >= 0 ? await mediaStore.getTabMedia(tabId) : [];
          await taskCoordinator.refreshChromeProgress();
          const tasks = taskCoordinator.getTasks();
          const settings = await taskCoordinator.getSettings();
          const native = nativeClient.getStatus();

          const state: PopupState = {
            tabId: tabId ?? -1,
            tabTitle,
            tabUrl,
            items,
            tasks,
            settings,
            native,
            scanning: false,
            storage: taskCoordinator.getStorageStatus(),
          };
          sendResponse({ ok: true, data: state });
          break;
        }

        case 'refresh': {
          if (!req.tabId || req.tabId <= 0) {
            sendResponse({ ok: false, error: 'Invalid tab ID' });
            break;
          }
          await mediaStore.clearTabMedia(req.tabId);
          try {
            if (typeof chrome !== 'undefined' && chrome.scripting?.executeScript) {
              await chrome.scripting.executeScript({
                target: { tabId: req.tabId, allFrames: true },
                files: ['content_video.js', 'content_mediasite.js'],
              });
            }
          } catch {}
          sendResponse({ ok: true, data: undefined });
          break;
        }

        case 'startDownload': {
          const result = await taskCoordinator.startDownload(req.params);
          sendResponse({ ok: true, data: result });
          break;
        }

        case 'taskAction': {
          await taskCoordinator.handleTaskAction(req.taskId, req.action);
          sendResponse({ ok: true, data: undefined });
          break;
        }

        case 'redownload': {
          const task = await taskCoordinator.redownload(req.taskId);
          sendResponse({ ok: true, data: task });
          break;
        }

        case 'clearCompleted': {
          await taskCoordinator.clearCompleted();
          sendResponse({ ok: true, data: undefined });
          break;
        }

        case 'clearFinished': {
          const result = await taskCoordinator.clearFinished(req.scopes);
          sendResponse({ ok: true, data: result });
          break;
        }

        case 'getSettings': {
          const settings = await taskCoordinator.getSettings();
          sendResponse({ ok: true, data: settings });
          break;
        }

        case 'setSettings': {
          const updated = await taskCoordinator.setSettings(req.settings);
          sendResponse({ ok: true, data: updated });
          break;
        }

        case 'nativeStatus': {
          const status = nativeClient.getStatus();
          sendResponse({ ok: true, data: status });
          break;
        }

        case 'diagnostics': {
          const diag = await nativeClient.sendRequest({ type: 'diagnostics' });
          sendResponse({ ok: true, data: diag });
          break;
        }

        case 'getDiagnosticReport': {
          const report = await buildDiagnosticReport(req.taskId);
          sendResponse({ ok: true, data: report });
          break;
        }

        case 'cacheInfo': {
          const info = await nativeClient.sendRequest({ type: 'cache.info' });
          sendResponse({ ok: true, data: info });
          break;
        }

        case 'cacheClear': {
          const res = await nativeClient.sendRequest({ type: 'cache.clear' });
          sendResponse({ ok: true, data: res });
          break;
        }

        default: {
          const fallbackReq = req as { type?: string };
          sendResponse({ ok: false, error: `Unhandled request type: ${fallbackReq.type ?? 'unknown'}` });
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      sendResponse({ ok: false, error: message || 'Operation failed' });
    }
  })();

  return true; // Keeps async response channel open
}

const MAX_RECENT_FAILURE_DIAGNOSTICS = 20;
const DIAGNOSTICS_HOST_TIMEOUT_MS = 5000;

async function detectBrowserPlatform(): Promise<string> {
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getPlatformInfo === 'function') {
      const info = await chrome.runtime.getPlatformInfo();
      if (info?.os) {
        return info.arch ? `${info.os}/${info.arch}` : info.os;
      }
    }
  } catch {}
  if (typeof navigator !== 'undefined' && typeof navigator.platform === 'string' && navigator.platform) {
    return navigator.platform;
  }
  return 'unknown';
}

/**
 * Assemble a sanitized, local-only diagnostic bundle merging extension metadata, storage health,
 * up to 20 recent failed/interrupted task summaries, and native companion diagnostics.
 * Degrades gracefully when the native companion is offline.
 */
export async function buildDiagnosticReport(taskId?: string): Promise<DiagnosticReport> {
  await taskCoordinator.init();

  const manifest =
    typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function'
      ? chrome.runtime.getManifest()
      : undefined;
  const extensionVersion = manifest?.version ?? 'unknown';
  const manifestVersion = manifest?.manifest_version ?? 3;
  const browserPlatform = await detectBrowserPlatform();

  const rawStorage = taskCoordinator.getStorageStatus();
  const storageWarning = rawStorage.warning ? sanitizeDiagnosticText(rawStorage.warning) : undefined;

  const allTasks = taskCoordinator.getTasks();
  const counts: ExtensionTaskSummaryCounts = {
    total: allTasks.length,
    active: 0,
    queued: 0,
    paused: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  };
  for (const task of allTasks) {
    if (isActive(task.state)) counts.active += 1;
    else if (task.state === 'queued') counts.queued += 1;
    else if (task.state === 'paused') counts.paused += 1;
    else if (task.state === 'completed') counts.completed += 1;
    else if (task.state === 'failed') counts.failed += 1;
    else if (task.state === 'cancelled') counts.cancelled += 1;
    if (task.interrupted) counts.interrupted += 1;
  }

  const recentFailures = allTasks
    .filter((task) => task.state === 'failed' || task.interrupted === true)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_RECENT_FAILURE_DIAGNOSTICS)
    .map((task) => sanitizeTaskForDiagnostics(sanitizeTerminalTaskForStorage(task)));

  const focusedRaw = taskId ? allTasks.find((task) => task.id === taskId) : undefined;
  const focusedTask = focusedRaw ? sanitizeTaskForDiagnostics(sanitizeTerminalTaskForStorage(focusedRaw)) : undefined;

  const nativeStatus = nativeClient.getStatus();
  let companion: CompanionDiagnosticSnapshot;
  if (!nativeStatus.connected) {
    companion = {
      connected: false,
      error: sanitizeDiagnosticText(nativeStatus.error || 'Native companion is disconnected'),
      ...(typeof nativeStatus.protocol === 'number' ? { protocol: nativeStatus.protocol } : {}),
      ...(nativeStatus.version ? { version: nativeStatus.version } : {}),
      ...(nativeStatus.platform ? { platform: nativeStatus.platform } : {}),
      ...(nativeStatus.ffmpeg ? { ffmpeg: redactHomePaths(nativeStatus.ffmpeg) } : {}),
      ...(nativeStatus.ffprobe ? { ffprobe: redactHomePaths(nativeStatus.ffprobe) } : {}),
      ...(nativeStatus.defaultOutputDir ? { defaultOutputDir: redactHomePaths(nativeStatus.defaultOutputDir) } : {}),
      logs: [],
    };
  } else {
    try {
      const hostDiag = await nativeClient.sendRequest<HostDiagnosticsData>(
        { type: 'diagnostics' },
        DIAGNOSTICS_HOST_TIMEOUT_MS,
      );
      companion = sanitizeHostDiagnostics(hostDiag ?? {});
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      companion = {
        connected: false,
        error: sanitizeDiagnosticText(errMsg || nativeStatus.error || 'Failed to query native companion diagnostics'),
        ...(typeof nativeStatus.protocol === 'number' ? { protocol: nativeStatus.protocol } : {}),
        ...(nativeStatus.version ? { version: nativeStatus.version } : {}),
        ...(nativeStatus.platform ? { platform: nativeStatus.platform } : {}),
        ...(nativeStatus.ffmpeg ? { ffmpeg: redactHomePaths(nativeStatus.ffmpeg) } : {}),
        ...(nativeStatus.ffprobe ? { ffprobe: redactHomePaths(nativeStatus.ffprobe) } : {}),
        ...(nativeStatus.defaultOutputDir ? { defaultOutputDir: redactHomePaths(nativeStatus.defaultOutputDir) } : {}),
        logs: [],
      };
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    privacyNotice: DIAGNOSTIC_PRIVACY_NOTICE,
    extension: {
      version: extensionVersion,
      manifestVersion,
      platform: browserPlatform,
    },
    storage: {
      healthy: rawStorage.healthy,
      ...(storageWarning ? { warning: storageWarning } : {}),
    },
    companion,
    tasks: {
      counts,
      ...(focusedTask ? { focusedTask } : {}),
      recentFailures,
    },
  };
}
