/**
 * MV3 Offscreen Document entry point for browser-only VOD HLS downloads.
 *
 * Keeps long-running segment downloads alive across MV3 service worker idle cycles,
 * assembles decrypted segments into OPFS, hands off a `blob:` URL to `chrome.downloads`,
 * and revokes the URL + deletes the OPFS scratch file upon completion, cancellation, or error.
 */
import type { OffscreenCommand, OffscreenEvent, OffscreenHlsStartCommand } from '@viddock/shared';
import { BrowserHlsError, downloadBrowserHls } from './hls_fetcher.ts';
import { createBrowserOpfsStore, DiskSpaceError } from './opfs.ts';

interface ActiveJob {
  taskId: string;
  runId: string;
  controller: AbortController;
  scratchName?: string;
  blobUrl?: string;
}

const activeJobs = new Map<string, ActiveJob>();
const store = createBrowserOpfsStore();

function sendEvent(event: OffscreenEvent): void {
  try {
    void chrome.runtime.sendMessage(event).catch(() => {});
  } catch {}
}

async function cleanupJob(taskId: string, runId?: string): Promise<void> {
  const job = activeJobs.get(taskId);
  if (!job) return;
  if (runId !== undefined && job.runId !== runId) return;

  activeJobs.delete(taskId);
  if (job.blobUrl) {
    try {
      URL.revokeObjectURL(job.blobUrl);
    } catch {}
    job.blobUrl = undefined;
  }
  if (job.scratchName) {
    const name = job.scratchName;
    job.scratchName = undefined;
    await store.removeScratchFile(name).catch(() => {});
  }
}

async function runJob(cmd: OffscreenHlsStartCommand): Promise<void> {
  // Abort any superseded run for the same taskId.
  const previous = activeJobs.get(cmd.taskId);
  if (previous) {
    previous.controller.abort();
    await cleanupJob(cmd.taskId, previous.runId);
  }

  const controller = new AbortController();
  const job: ActiveJob = {
    taskId: cmd.taskId,
    runId: cmd.runId,
    controller,
  };
  activeJobs.set(cmd.taskId, job);

  try {
    const result = await downloadBrowserHls(
      {
        taskId: cmd.taskId,
        runId: cmd.runId,
        url: cmd.url,
        variantUrl: cmd.variantUrl,
        audioUrl: cmd.audioUrl,
        audioOnly: cmd.audioOnly,
        options: cmd.options,
      },
      controller.signal,
      {
        onProgress: (state, progress) => {
          if (activeJobs.get(cmd.taskId) !== job || controller.signal.aborted) return;
          sendEvent({
            target: 'background',
            type: 'offscreen.hls.progress',
            taskId: cmd.taskId,
            runId: cmd.runId,
            state,
            progress,
          });
        },
      },
      { store },
    );

    if (activeJobs.get(cmd.taskId) !== job || controller.signal.aborted) {
      await store.removeScratchFile(result.scratchName).catch(() => {});
      return;
    }

    job.scratchName = result.scratchName;
    const fileBlob = await result.scratchFile.getFile();
    if (activeJobs.get(cmd.taskId) !== job || controller.signal.aborted) {
      await cleanupJob(cmd.taskId, cmd.runId);
      return;
    }

    const blobUrl = URL.createObjectURL(fileBlob);
    job.blobUrl = blobUrl;

    sendEvent({
      target: 'background',
      type: 'offscreen.hls.ready',
      taskId: cmd.taskId,
      runId: cmd.runId,
      blobUrl,
      ext: result.ext,
      outputBytes: result.outputBytes,
      segmentsTotal: result.segmentsTotal,
    });
  } catch (err) {
    const isAborted = controller.signal.aborted || (err instanceof Error && err.name === 'AbortError');
    await cleanupJob(cmd.taskId, cmd.runId);

    if (isAborted) {
      sendEvent({
        target: 'background',
        type: 'offscreen.hls.cancelled',
        taskId: cmd.taskId,
        runId: cmd.runId,
      });
      return;
    }

    const errorCode = err instanceof BrowserHlsError || err instanceof DiskSpaceError ? err.code : 'DOWNLOAD_FAILED';
    const error = err instanceof Error && err.message ? err.message : 'Browser HLS download failed.';
    sendEvent({
      target: 'background',
      type: 'offscreen.hls.failed',
      taskId: cmd.taskId,
      runId: cmd.runId,
      error,
      errorCode,
    });
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener(
    (
      message: unknown,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ): boolean | undefined => {
      if (!message || typeof message !== 'object') return undefined;
      const cmd = message as Partial<OffscreenCommand>;
      if (cmd.target !== 'offscreen') return undefined;

      if (cmd.type === 'offscreen.hls.start') {
        void runJob(cmd as OffscreenHlsStartCommand);
        sendResponse({ ok: true });
        return false;
      }

      if (cmd.type === 'offscreen.hls.cancel') {
        const job = activeJobs.get(cmd.taskId!);
        if (job && (cmd.runId === undefined || job.runId === cmd.runId)) {
          job.controller.abort();
          void cleanupJob(cmd.taskId!, cmd.runId).then(() => sendResponse({ ok: true }));
          return true;
        }
        sendResponse({ ok: true });
        return false;
      }

      if (cmd.type === 'offscreen.hls.cleanup') {
        void cleanupJob(cmd.taskId!, cmd.runId).then(() => sendResponse({ ok: true }));
        return true;
      }

      if (cmd.type === 'offscreen.hls.listActive') {
        const active = Array.from(activeJobs.values()).map((j) => ({
          taskId: j.taskId,
          runId: j.runId,
          hasBlob: Boolean(j.blobUrl),
          scratchName: j.scratchName,
        }));
        sendResponse({ ok: true, active });
        return false;
      }

      return undefined;
    },
  );
}
