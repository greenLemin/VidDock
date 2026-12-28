import { DEFAULT_SETTINGS, isActive } from '@viddock/shared';
import { nativeClient } from './native_client.ts';
import { isWatchdogRelevantTask, taskCoordinator } from './task_coordinator.ts';

export const WATCHDOG_ALARM = 'viddock-watchdog';
export const CONTEXT_MENU_MEDIA_ID = 'viddock-download-media';
export const CONTEXT_MENU_PAGE_ID = 'viddock-download-page';

/**
 * Idempotently register VidDock's right-click context menu items. Clears any existing items first
 * so repeated install/update/startup calls never fail with duplicate-ID errors.
 */
export async function registerContextMenus(): Promise<void> {
  try {
    if (typeof chrome === 'undefined' || !chrome.contextMenus) return;

    if (typeof chrome.contextMenus.removeAll === 'function') {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        try {
          const maybePromise = chrome.contextMenus.removeAll(finish) as unknown;
          if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
            (maybePromise as Promise<unknown>).then(finish, finish);
          } else if (chrome.contextMenus.removeAll.length === 0) {
            finish();
          }
        } catch {
          finish();
        }
      });
    }

    if (typeof chrome.contextMenus.create !== 'function') return;

    const ignoreLastError = () => {
      void chrome.runtime?.lastError;
    };

    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_MEDIA_ID,
        title: 'Download with VidDock',
        contexts: ['video', 'audio', 'link'],
      },
      ignoreLastError,
    );

    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_PAGE_ID,
        title: 'Download video from this page',
        contexts: ['page'],
      },
      ignoreLastError,
    );
  } catch {}
}

/**
 * Persisted native work that justifies the periodic watchdog (queued/paused included as recovery
 * candidates). The host port state is deliberately NOT part of this predicate: NativeClient
 * connects on every service-worker wake, so including it would keep the 60 s alarm armed forever.
 */
function hasWatchdogWork(): boolean {
  try {
    return taskCoordinator.getTasks().some(isWatchdogRelevantTask);
  } catch {
    return false;
  }
}

/**
 * Keep the 60 s watchdog armed only while native work exists; an idle extension (even with a
 * connected companion host) must not wake the service worker forever. Called on install/startup,
 * on every task lifecycle change (via background/index.ts wiring) and at the end of each alarm.
 */
export async function updateWatchdogAlarm(): Promise<void> {
  try {
    if (typeof chrome === 'undefined' || !chrome.alarms) return;
    if (hasWatchdogWork()) {
      await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
    } else {
      await chrome.alarms.clear(WATCHDOG_ALARM);
    }
  } catch {}
}

/**
 * Remove `chrome.storage.session` tab entries whose tab no longer exists. Runs on install/startup
 * only: session storage is per browser session and tab removal already clears entries, so this is
 * a startup repair and must not be pinned to the download watchdog alarm.
 */
export async function pruneOrphanedSessionMedia(): Promise<void> {
  try {
    const allSession = await chrome.storage.session.get(null);
    const openTabs = await chrome.tabs.query({});
    const openTabIds = new Set(openTabs.map((tab) => tab.id).filter((id): id is number => id !== undefined));

    const keysToRemove: string[] = [];
    for (const key of Object.keys(allSession)) {
      if (key.startsWith('media_tab_')) {
        const tabId = parseInt(key.replace('media_tab_', ''), 10);
        if (!openTabIds.has(tabId)) {
          keysToRemove.push(key);
        }
      }
    }
    if (keysToRemove.length > 0) {
      await chrome.storage.session.remove(keysToRemove);
    }
  } catch {}
}

export const lifecycle = {
  registerContextMenus,
  updateWatchdogAlarm,
  pruneOrphanedSessionMedia,
  onInstalled: async (details: chrome.runtime.InstalledDetails): Promise<void> => {
    try {
      const stored = await chrome.storage.local.get(['settings', 'hasSeenOnboarding']);
      if (!stored.settings) {
        await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
      }
      if (details?.reason === 'install') {
        await chrome.storage.local.set({ hasSeenOnboarding: false });
        if (typeof chrome.runtime.openOptionsPage === 'function') {
          await chrome.runtime.openOptionsPage();
        }
      }
    } catch {}

    await registerContextMenus();
    // Do not create the watchdog unconditionally: arm it only if work already exists.
    await pruneOrphanedSessionMedia();
    await updateWatchdogAlarm();
  },

  onStartup: async (): Promise<void> => {
    nativeClient.connect();
    await taskCoordinator.init();
    await registerContextMenus();
    await pruneOrphanedSessionMedia();
    await updateWatchdogAlarm();
  },

  onAlarm: async (alarm: chrome.alarms.Alarm): Promise<void> => {
    if (alarm.name !== WATCHDOG_ALARM) return;

    await taskCoordinator.init();
    const needsConnection = taskCoordinator
      .getTasks()
      .some((t) => t.engine === 'native' && (isActive(t.state) || (t.state === 'queued' && t.interrupted)));

    const status = nativeClient.getStatus();
    if (!status.connected) {
      // Retry without waiting for a browser restart. reconnectNow() clears a protocol-mismatch
      // latch, so a host updated in place is picked up on the next watchdog tick.
      nativeClient.reconnectNow();
    } else if (needsConnection) {
      await taskCoordinator.resumeQueuedTasks();
    }

    // Idle extensions must not keep a perpetual 60 s wakeup.
    await updateWatchdogAlarm();
  },
};
