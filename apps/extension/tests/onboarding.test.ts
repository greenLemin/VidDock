import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeStatus, PopupState } from '@viddock/shared';
import { lifecycle } from '../src/background/lifecycle.ts';
import { PopupController } from '../src/popup/index.ts';
import { setupChromeMock } from './mocks/chrome.ts';

interface MockElement {
  id?: string;
  tagName: string;
  className: string;
  textContent: string;
  attributes: Map<string, string>;
  listeners: Map<string, ((e?: unknown) => void)[]>;
  classList: {
    add: (...tokens: string[]) => void;
    remove: (...tokens: string[]) => void;
    toggle: (token: string, force?: boolean) => boolean;
    contains: (token: string) => boolean;
  };
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  addEventListener: (event: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (event: { type: string; preventDefault?: () => void }) => void;
}

function createMockElement(id = '', tagName = 'div'): MockElement {
  let classes = new Set<string>();
  const attributes = new Map<string, string>();
  const listeners = new Map<string, ((e?: unknown) => void)[]>();

  const el: MockElement = {
    id,
    tagName,
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val: string) {
      classes = new Set(val.split(/\s+/).filter(Boolean));
    },
    textContent: '',
    attributes,
    listeners,
    classList: {
      add: (...tokens: string[]) => tokens.forEach((t) => classes.add(t)),
      remove: (...tokens: string[]) => tokens.forEach((t) => classes.delete(t)),
      toggle: (token: string, force?: boolean) => {
        if (force === true) {
          classes.add(token);
          return true;
        }
        if (force === false) {
          classes.delete(token);
          return false;
        }
        if (classes.has(token)) {
          classes.delete(token);
          return false;
        }
        classes.add(token);
        return true;
      },
      contains: (token: string) => classes.has(token),
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    addEventListener: (event: string, fn: (e?: unknown) => void) => {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    dispatchEvent: (event: { type: string; preventDefault?: () => void }) => {
      const list = listeners.get(event.type) || [];
      for (const fn of list) fn(event);
    },
  };

  return el;
}

describe('First-Run Onboarding Modal Workflow', () => {
  const elements = new Map<string, MockElement>();

  beforeEach(() => {
    elements.clear();
    setupChromeMock();

    const ids = [
      'onboarding-modal',
      'btn-onboarding-dismiss',
      'btn-open-dashboard',
      'btn-open-settings',
      'btn-refresh-media',
      'btn-empty-rescan',
      'dock-view-all',
      'media-count',
      'media-list',
      'empty-state',
      'tasks-summary-dock',
      'dock-task-count',
      'dock-task-speed',
      'dock-progress-fill',
    ];

    for (const id of ids) {
      const el = createMockElement(id);
      if (id === 'onboarding-modal') {
        el.classList.add('hidden');
      }
      elements.set(id, el);
    }

    const mockDocument = {
      getElementById: (id: string) => elements.get(id) || null,
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => createMockElement('', tag),
      addEventListener: () => {},
    };

    (globalThis as unknown as { document: unknown }).document = mockDocument;
  });

  it('initializes hasSeenOnboarding: false on first install', async () => {
    await lifecycle.onInstalled({
      reason: 'install',
    } as chrome.runtime.InstalledDetails);

    const stored = await chrome.storage.local.get('hasSeenOnboarding');
    expect(stored.hasSeenOnboarding).toBe(false);
  });

  it('renders onboarding modal on first install and dismisses on Get Started', async () => {
    await chrome.storage.local.set({ hasSeenOnboarding: false });

    const controller = new PopupController();
    await controller.checkOnboarding();

    const modal = elements.get('onboarding-modal')!;
    const dismissBtn = elements.get('btn-onboarding-dismiss')!;

    // Modal should be visible
    expect(modal.classList.contains('hidden')).toBe(false);

    // User clicks "Get Started"
    dismissBtn.dispatchEvent({ type: 'click' });
    await Promise.resolve();

    // Modal should now be hidden
    expect(modal.classList.contains('hidden')).toBe(true);

    // Storage flag should be updated to true
    const stored = await chrome.storage.local.get('hasSeenOnboarding');
    expect(stored.hasSeenOnboarding).toBe(true);
  });

  it('suppresses onboarding modal on subsequent opens when already seen', async () => {
    await chrome.storage.local.set({ hasSeenOnboarding: true });

    const controller = new PopupController();
    await controller.checkOnboarding();

    const modal = elements.get('onboarding-modal')!;
    expect(modal.classList.contains('hidden')).toBe(true);
  });

  it('displays Host Offline, Extension ID, copyable installer command, and Test Connection / Skip for Now when companion is offline', async () => {
    await chrome.storage.local.set({ hasSeenOnboarding: false });
    const extId = 'pknljchblnkgfmfcfdfkddedjofmjbkj';
    (chrome.runtime as unknown as { id: string }).id = extId;

    const extraIds = [
      'onboarding-status-host',
      'onboarding-status-ffmpeg',
      'onboarding-status-ffprobe',
      'onboarding-offline-setup',
      'onboarding-ffmpeg-warning',
      'onboarding-test-feedback',
      'onboarding-extension-id',
      'onboarding-install-cmd',
      'btn-onboarding-copy-id',
      'btn-onboarding-copy-cmd',
      'btn-onboarding-test',
      'btn-onboarding-skip',
      'link-onboarding-setup-ffmpeg',
      'companion-offline-banner',
      'host-status-pill',
      'host-status-text',
    ];
    for (const id of extraIds) {
      elements.set(id, createMockElement(id));
    }

    const offlineState: PopupState = {
      tabId: 1,
      tabTitle: 'Test',
      tabUrl: 'https://example.com',
      items: [],
      tasks: [],
      settings: {} as PopupState['settings'],
      native: { connected: false, error: 'Specified native messaging host not found.' },
      scanning: false,
    };

    const sendSpy = vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({
      ok: true,
      data: offlineState,
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    const controller = new PopupController();
    await controller.checkOnboarding();

    expect(sendSpy).toHaveBeenCalledWith({ type: 'getState' });
    expect(elements.get('onboarding-status-host')!.textContent).toBe('Host Offline');
    expect(elements.get('onboarding-extension-id')!.textContent).toBe(extId);
    expect(elements.get('onboarding-install-cmd')!.textContent).toBe(`./scripts/install-macos.sh ${extId}`);
    expect(elements.get('onboarding-offline-setup')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('btn-onboarding-test')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('btn-onboarding-skip')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('btn-onboarding-dismiss')!.classList.contains('hidden')).toBe(true);

    // Copy ID and Copy command buttons
    elements.get('btn-onboarding-copy-id')!.dispatchEvent({ type: 'click' });
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith(extId);

    elements.get('btn-onboarding-copy-cmd')!.dispatchEvent({ type: 'click' });
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith(`./scripts/install-macos.sh ${extId}`);

    // Clicking Test Connection calls diagnostics and nativeStatus and transitions to ready
    const readyStatus: NativeStatus = {
      connected: true,
      version: '1.1.0',
      ffmpeg: '/opt/homebrew/bin/ffmpeg',
      ffprobe: '/opt/homebrew/bin/ffprobe',
      platform: 'darwin',
    };
    sendSpy
      .mockResolvedValueOnce({ ok: true, data: { ok: true } })
      .mockResolvedValueOnce({ ok: true, data: readyStatus });

    elements.get('btn-onboarding-test')!.dispatchEvent({ type: 'click' });
    await vi.waitFor(() => {
      expect(elements.get('onboarding-status-host')!.textContent).toBe('Connected');
    });

    expect(sendSpy).toHaveBeenCalledWith({ type: 'diagnostics' });
    expect(sendSpy).toHaveBeenCalledWith({ type: 'nativeStatus' });
    expect(elements.get('onboarding-status-ffmpeg')!.textContent).toBe('Ready');
    expect(elements.get('onboarding-status-ffprobe')!.textContent).toBe('Ready');
    expect(elements.get('onboarding-offline-setup')!.classList.contains('hidden')).toBe(true);
    expect(elements.get('btn-onboarding-dismiss')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('btn-onboarding-test')!.classList.contains('hidden')).toBe(true);
    expect(elements.get('btn-onboarding-skip')!.classList.contains('hidden')).toBe(true);

    controller.dispose();
  });

  it('shows FFmpeg warning inside onboarding when connected without FFmpeg and persists Skip for Now while keeping offline banner', async () => {
    await chrome.storage.local.set({ hasSeenOnboarding: false });
    const extraIds = [
      'onboarding-status-host',
      'onboarding-status-ffmpeg',
      'onboarding-status-ffprobe',
      'onboarding-offline-setup',
      'onboarding-ffmpeg-warning',
      'onboarding-test-feedback',
      'onboarding-extension-id',
      'onboarding-install-cmd',
      'btn-onboarding-test',
      'btn-onboarding-skip',
      'link-onboarding-setup-ffmpeg',
      'companion-offline-banner',
      'host-status-pill',
      'host-status-text',
    ];
    for (const id of extraIds) {
      elements.set(id, createMockElement(id));
    }

    const missingFfmpegState: PopupState = {
      tabId: 1,
      tabTitle: 'Test',
      tabUrl: 'https://example.com',
      items: [],
      tasks: [],
      settings: {} as PopupState['settings'],
      native: { connected: true, version: '1.1.0', ffmpeg: undefined, ffprobe: undefined },
      scanning: false,
    };

    vi.spyOn(chrome.runtime, 'sendMessage').mockResolvedValueOnce({
      ok: true,
      data: missingFfmpegState,
    });
    const tabSpy = vi.spyOn(chrome.tabs, 'create');

    const controller = new PopupController();
    await controller.checkOnboarding();

    expect(elements.get('onboarding-status-host')!.textContent).toBe('Connected');
    expect(elements.get('onboarding-status-ffmpeg')!.textContent).toBe('Not found');
    expect(elements.get('onboarding-status-ffprobe')!.textContent).toBe('Not found');
    expect(elements.get('onboarding-ffmpeg-warning')!.classList.contains('hidden')).toBe(false);
    expect(elements.get('onboarding-offline-setup')!.classList.contains('hidden')).toBe(true);

    elements.get('link-onboarding-setup-ffmpeg')!.dispatchEvent({ type: 'click', preventDefault: () => {} });
    expect(tabSpy).toHaveBeenCalledWith({
      url: expect.stringContaining('settings/index.html#companion'),
    });

    // Simulate offline banner visible, then Skip for Now
    controller.renderHostStatus({ connected: false, error: 'Host offline' });
    expect(elements.get('companion-offline-banner')!.classList.contains('hidden')).toBe(false);

    elements.get('btn-onboarding-skip')!.dispatchEvent({ type: 'click' });
    await vi.waitFor(async () => {
      const stored = await chrome.storage.local.get('hasSeenOnboarding');
      expect(stored.hasSeenOnboarding).toBe(true);
    });
    expect(elements.get('onboarding-modal')!.classList.contains('hidden')).toBe(true);
    expect(elements.get('companion-offline-banner')!.classList.contains('hidden')).toBe(false);

    controller.dispose();
  });
});
