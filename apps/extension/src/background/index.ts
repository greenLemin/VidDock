import type {
  BgRequest,
  BgResponse,
  ContentReport,
  MediaItem,
  PopupState,
  Quality,
  Settings,
  StartDownloadParams,
} from '@viddock/shared';
import { dedupeKey, deriveHlsFromSmooth, isHttpUrl } from '@viddock/shared';
import { CONTEXT_MENU_MEDIA_ID, CONTEXT_MENU_PAGE_ID, lifecycle } from './lifecycle.ts';
import { mediaStore } from './media_store.ts';
import { nativeClient } from './native_client.ts';
import { IS_SMOOTH, sniffer } from './sniffer.ts';
import { HostNotInstalledError, taskCoordinator } from './task_coordinator.ts';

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

  if (chrome.contextMenus?.onClicked) {
    chrome.contextMenus.onClicked.addListener((info, tab) => {
      void handleContextMenuClick(info, tab);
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

function selectPreferredQualityForSettings(
  qualities: readonly Quality[],
  preferred: Settings['preferredQuality'],
): Quality | undefined {
  if (qualities.length === 0) return undefined;
  if (preferred === 'best') return qualities[0];

  const exact = qualities.find((q) => q.height === preferred);
  if (exact) return exact;

  const lower = qualities
    .filter((q) => typeof q.height === 'number' && q.height <= preferred)
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0];

  return lower ?? qualities[0];
}

function buildContextMenuDownloadParams(item: MediaItem, settings: Settings): StartDownloadParams {
  const preferredQuality = selectPreferredQualityForSettings(item.qualities ?? [], settings.preferredQuality);
  const params: StartDownloadParams = {
    itemId: item.id,
    qualityId: preferredQuality?.id ?? item.qualities?.[0]?.id,
    container: settings.container,
  };
  if (item.groupId) {
    params.layout = settings.dualStreamLayout || item.layout || 'side-by-side';
  }
  if (settings.subtitleMode === 'none') {
    params.subtitleIds = [];
  }
  if (item.isLive) {
    params.liveMode = 'dvr';
  }
  return params;
}

async function notifyContextMenuStatus(title: string, message: string): Promise<void> {
  try {
    if (typeof chrome === 'undefined' || !chrome.notifications?.create) return;
    await chrome.notifications.create(`viddock_ctx_${Date.now()}`, {
      type: 'basic',
      iconUrl: 'icons/icon-128.png',
      title,
      message,
    });
  } catch {}
}

async function startContextMenuDownload(item: MediaItem): Promise<void> {
  if (item.unsupportedReason) {
    await notifyContextMenuStatus('VidDock Cannot Download Stream', item.unsupportedReason);
    return;
  }
  if (!isHttpUrl(item.url)) {
    await notifyContextMenuStatus(
      'VidDock Cannot Download Media',
      'Only HTTP(S) media URLs can be downloaded from the context menu.',
    );
    return;
  }

  try {
    const settings = await taskCoordinator.getSettings();
    const params = buildContextMenuDownloadParams(item, settings);
    await taskCoordinator.startDownload(params);
  } catch (err: unknown) {
    if (err instanceof HostNotInstalledError) {
      await notifyContextMenuStatus('VidDock Companion Required', err.message);
      await handleNotificationClick();
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    await notifyContextMenuStatus('VidDock Download Failed', message || 'Failed to start download.');
  }
}

function findMatchingTabMedia(tabItems: readonly MediaItem[], rawUrl: string): MediaItem | undefined {
  const targetKey = dedupeKey(rawUrl);
  const derivedKey = IS_SMOOTH.test(rawUrl) ? dedupeKey(deriveHlsFromSmooth(rawUrl)) : undefined;
  return tabItems.find((item) => {
    const itemKey = dedupeKey(item.url);
    return itemKey === targetKey || (derivedKey !== undefined && itemKey === derivedKey);
  });
}

function pickSinglePageTarget(downloadable: readonly MediaItem[]): { target?: MediaItem; distinctCount: number } {
  if (downloadable.length === 0) return { distinctCount: 0 };
  if (downloadable.length === 1) return { target: downloadable[0], distinctCount: 1 };

  const groupIds = new Set<string>();
  let ungroupedCount = 0;
  for (const item of downloadable) {
    if (item.groupId) {
      groupIds.add(item.groupId);
    } else {
      ungroupedCount++;
    }
  }

  const distinctCount = groupIds.size + ungroupedCount;
  if (distinctCount === 1 && groupIds.size === 1) {
    const primary = downloadable.find((item) => item.hasVideo) ?? downloadable[0];
    return { target: primary, distinctCount: 1 };
  }

  return { distinctCount };
}

/** Handle right-click context menu clicks for direct media/link or page-level downloads. */
export async function handleContextMenuClick(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab,
): Promise<void> {
  if (info.menuItemId !== CONTEXT_MENU_MEDIA_ID && info.menuItemId !== CONTEXT_MENU_PAGE_ID) {
    return;
  }

  let tabId = tab?.id ?? -1;
  if (tabId <= 0 && typeof chrome !== 'undefined' && chrome.tabs?.query) {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = activeTab?.id ?? -1;
    } catch {}
  }
  if (tabId <= 0) {
    await notifyContextMenuStatus('VidDock', 'No active tab available for download.');
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_MEDIA_ID) {
    const rawUrl = info.srcUrl || info.linkUrl;
    if (!rawUrl || !isHttpUrl(rawUrl)) {
      await notifyContextMenuStatus(
        'VidDock Cannot Download Link',
        'Only HTTP(S) media URLs can be downloaded directly.',
      );
      return;
    }

    const tabItems = await mediaStore.getTabMedia(tabId);
    const matched = findMatchingTabMedia(tabItems, rawUrl);
    if (matched) {
      await startContextMenuDownload(matched);
      return;
    }

    const ingested = await sniffer.ingestMediaUrl(tabId, rawUrl);
    if (!ingested) {
      await notifyContextMenuStatus('VidDock', 'No downloadable media found at the selected URL.');
      return;
    }

    await startContextMenuDownload(ingested);
    return;
  }

  // Page-level capture (`viddock-download-page`)
  const tabItems = await mediaStore.getTabMedia(tabId);
  const downloadable = tabItems.filter((item) => !item.unsupportedReason && isHttpUrl(item.url));

  if (downloadable.length === 0) {
    const unsupported = tabItems.find((item) => Boolean(item.unsupportedReason));
    if (unsupported?.unsupportedReason) {
      await notifyContextMenuStatus('VidDock Cannot Download Stream', unsupported.unsupportedReason);
    } else {
      await notifyContextMenuStatus('VidDock', 'No downloadable streams detected on this page yet.');
    }
    return;
  }

  const { target, distinctCount } = pickSinglePageTarget(downloadable);
  if (target) {
    await startContextMenuDownload(target);
    return;
  }

  await notifyContextMenuStatus(
    'Multiple Streams Detected',
    `${distinctCount} streams detected on this page. Open VidDock to choose which stream to download.`,
  );
  await handleNotificationClick();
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
