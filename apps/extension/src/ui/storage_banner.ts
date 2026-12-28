/** Shared plain-language storage health warning banner helper for dashboard and popup. */
import type { DownloadTask, StorageStatus } from '@viddock/shared';

export type StorageBannerSurface = 'dashboard' | 'popup';
export type StorageBannerAction = 'clear-completed' | 'open-dashboard' | null;

export interface StorageBannerViewModel {
  visible: boolean;
  message: string;
  action: StorageBannerAction;
  actionLabel: string | null;
}

export interface StorageBannerInput {
  surface: StorageBannerSurface;
  storage?: StorageStatus | null;
  tasks?: readonly DownloadTask[];
}

export interface StorageBannerElements {
  banner: HTMLElement | null;
  text: HTMLElement | null;
  actionButton: HTMLButtonElement | null;
}

function isQuotaWarning(warning?: string): boolean {
  return typeof warning === 'string' && /quota/i.test(warning);
}

/**
 * Build plain-language warning copy and recovery action metadata for the
 * storage health banner. Raw error stacks, paths, and internal details are
 * intentionally never interpolated into the UI text.
 */
export function buildStorageBannerViewModel({
  surface,
  storage,
  tasks = [],
}: StorageBannerInput): StorageBannerViewModel {
  if (!storage || storage.healthy) {
    return {
      visible: false,
      message: '',
      action: null,
      actionLabel: null,
    };
  }

  const hasCompleted = tasks.some((task) => task.state === 'completed');
  const quotaExceeded = isQuotaWarning(storage.warning);

  if (hasCompleted) {
    const message =
      surface === 'popup'
        ? quotaExceeded
          ? 'Extension storage is full. Recent queue changes may not save after a restart.'
          : 'Could not save download queue. Recent changes may not survive a restart.'
        : quotaExceeded
          ? 'Extension storage is full, so recent queue changes may not save across restarts. Clear completed downloads to free space.'
          : 'Could not save download queue changes. Recent updates may not survive a restart. Clear completed downloads to free space.';

    return {
      visible: true,
      message,
      action: 'clear-completed',
      actionLabel: 'Clear completed',
    };
  }

  if (surface === 'popup') {
    const message = quotaExceeded
      ? 'Extension storage is full. Recent queue changes may not save after a restart.'
      : 'Could not save download queue. Recent changes may not survive a restart.';

    return {
      visible: true,
      message,
      action: 'open-dashboard',
      actionLabel: 'Open Dashboard',
    };
  }

  const message = quotaExceeded
    ? 'Extension storage is full, so recent queue changes may not save across restarts. Free up space in your browser profile to restore saving.'
    : 'Could not save download queue changes. Recent updates may not survive a restart. Free up space in your browser profile to restore saving.';

  return {
    visible: true,
    message,
    action: null,
    actionLabel: null,
  };
}

/**
 * Apply a StorageBannerViewModel to existing static DOM nodes without replacing
 * elements or stealing keyboard focus from active controls.
 */
export function applyStorageBanner(elements: StorageBannerElements, model: StorageBannerViewModel): void {
  const { banner, text, actionButton } = elements;
  if (!banner) return;

  banner.classList.toggle('hidden', !model.visible);

  if (text && text.textContent !== model.message) {
    text.textContent = model.message;
  }

  if (actionButton) {
    const showAction = model.visible && model.action !== null && model.actionLabel !== null;
    actionButton.classList.toggle('hidden', !showAction);
    if (showAction && model.actionLabel && actionButton.textContent !== model.actionLabel) {
      actionButton.textContent = model.actionLabel;
    }
    if (showAction && model.action) {
      actionButton.setAttribute('data-storage-action', model.action);
    } else if (typeof actionButton.removeAttribute === 'function') {
      actionButton.removeAttribute('data-storage-action');
    }
  }
}
