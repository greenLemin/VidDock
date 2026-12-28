/**
 * Manages the MV3 offscreen document (`offscreen/index.html`) used for browser-only VOD HLS downloads.
 *
 * - Single-flight document creation prevents concurrent `chrome.offscreen.createDocument` races.
 * - Tracks active browser HLS tasks (both fetching and blob-URL handoff) and automatically closes
 *   the offscreen document once zero tasks remain active.
 */
import type { OffscreenCommand, OffscreenHlsStartCommand } from '@viddock/shared';

export const OFFSCREEN_DOCUMENT_PATH = 'offscreen/index.html';

export interface ActiveOffscreenJobInfo {
  taskId: string;
  runId: string;
  hasBlob: boolean;
  scratchName?: string;
}

export interface OffscreenHlsBridge {
  isAvailable(): boolean;
  startJob(command: OffscreenHlsStartCommand): Promise<void>;
  cancelJob(taskId: string, runId?: string): Promise<void>;
  cleanupJob(taskId: string, runId?: string): Promise<void>;
  markTaskInactive(taskId: string): Promise<void>;
  listActiveTasks(): Promise<ActiveOffscreenJobInfo[]>;
}

export class OffscreenManager implements OffscreenHlsBridge {
  private creating: Promise<void> | null = null;
  private activeTaskIds = new Set<string>();

  isAvailable(): boolean {
    try {
      return (
        typeof chrome !== 'undefined' &&
        typeof chrome.offscreen?.createDocument === 'function' &&
        typeof chrome.downloads?.download === 'function'
      );
    } catch {
      return false;
    }
  }

  async hasDocument(): Promise<boolean> {
    if (typeof chrome === 'undefined') return false;
    try {
      if (typeof chrome.runtime?.getContexts === 'function') {
        const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
        const contexts = await chrome.runtime.getContexts({
          contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
          documentUrls: [offscreenUrl],
        });
        return contexts.length > 0;
      }
    } catch {
      // Fallback below
    }
    return false;
  }

  async ensureDocument(): Promise<void> {
    if (!this.isAvailable()) {
      throw new Error('Chrome offscreen API is unavailable in this browser.');
    }
    if (await this.hasDocument()) return;
    if (this.creating) {
      await this.creating;
      return;
    }

    this.creating = (async () => {
      try {
        await chrome.offscreen.createDocument({
          url: OFFSCREEN_DOCUMENT_PATH,
          reasons: ['BLOBS' as chrome.offscreen.Reason],
          justification: 'Assemble VOD HLS media segments locally in OPFS and hand off a blob URL to chrome.downloads.',
        });
      } catch (err) {
        // Ignore benign race if another wake already created the offscreen document.
        const msg = err instanceof Error ? err.message : String(err);
        if (!/single offscreen document/i.test(msg)) {
          throw err;
        }
      }
    })();

    try {
      await this.creating;
    } finally {
      this.creating = null;
    }
  }

  private async sendCommand<T = { ok?: boolean }>(command: OffscreenCommand): Promise<T | undefined> {
    if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
      return undefined;
    }
    return (await chrome.runtime.sendMessage(command)) as T | undefined;
  }

  async startJob(command: OffscreenHlsStartCommand): Promise<void> {
    this.activeTaskIds.add(command.taskId);
    try {
      await this.ensureDocument();
      await this.sendCommand(command);
    } catch (err) {
      this.activeTaskIds.delete(command.taskId);
      await this.closeIfIdle();
      throw err;
    }
  }

  async cancelJob(taskId: string, runId?: string): Promise<void> {
    this.activeTaskIds.delete(taskId);
    try {
      if (await this.hasDocument()) {
        await this.sendCommand({
          target: 'offscreen',
          type: 'offscreen.hls.cancel',
          taskId,
          runId,
        });
      }
    } catch {
      // Best effort: document may already be closed.
    }
    await this.closeIfIdle();
  }

  async cleanupJob(taskId: string, runId?: string): Promise<void> {
    this.activeTaskIds.delete(taskId);
    try {
      if (await this.hasDocument()) {
        await this.sendCommand({
          target: 'offscreen',
          type: 'offscreen.hls.cleanup',
          taskId,
          runId,
        });
      }
    } catch {
      // Best effort: document may already be closed.
    }
    await this.closeIfIdle();
  }

  async markTaskInactive(taskId: string): Promise<void> {
    this.activeTaskIds.delete(taskId);
    await this.closeIfIdle();
  }

  async listActiveTasks(): Promise<ActiveOffscreenJobInfo[]> {
    try {
      if (!(await this.hasDocument())) {
        this.activeTaskIds.clear();
        return [];
      }
      const res = await this.sendCommand<{ ok?: boolean; active?: ActiveOffscreenJobInfo[] }>({
        target: 'offscreen',
        type: 'offscreen.hls.listActive',
      });
      const active = Array.isArray(res?.active) ? res.active : [];
      this.activeTaskIds = new Set(active.map((j) => j.taskId));
      return active;
    } catch {
      return [];
    }
  }

  async closeIfIdle(): Promise<void> {
    if (this.activeTaskIds.size > 0 || this.creating) return;
    if (typeof chrome === 'undefined' || typeof chrome.offscreen?.closeDocument !== 'function') return;
    try {
      if (!(await this.hasDocument())) return;
      // Verify the offscreen document itself has no active jobs (handles SW restart).
      const active = await this.listActiveTasks();
      if (active.length > 0 || this.activeTaskIds.size > 0) return;
      await chrome.offscreen.closeDocument();
    } catch {
      // Ignore if already closed.
    }
  }
}

export const offscreenManager = new OffscreenManager();
