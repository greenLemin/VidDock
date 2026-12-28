/** Origin Private File System (OPFS) scratch storage for browser-only HLS assembly. */

export const OPFS_SCRATCH_DIR = 'viddock-hls-scratch';
/** Require at least 16 MiB of estimated quota headroom before starting an OPFS write. */
export const MIN_OPFS_HEADROOM_BYTES = 16 * 1024 * 1024;

export class DiskSpaceError extends Error {
  readonly code = 'DISK_FULL';

  constructor(message = 'Insufficient browser storage quota for this download. Free disk space and retry.') {
    super(message);
    this.name = 'DiskSpaceError';
  }
}

export interface OpfsWritableLike {
  write(data: Uint8Array | ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface OpfsScratchFile {
  readonly name: string;
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
  getFile(): Promise<Blob>;
}

export interface OpfsScratchStore {
  checkQuota(requiredBytes?: number): Promise<void>;
  createScratchFile(name: string, mimeType: string): Promise<OpfsScratchFile>;
  removeScratchFile(name: string): Promise<void>;
}

interface IterableDirectoryHandle extends FileSystemDirectoryHandle {
  keys?: () => AsyncIterable<string>;
  entries?: () => AsyncIterable<[string, FileSystemHandle]>;
}

export interface StorageManagerLike {
  getDirectory?: () => Promise<FileSystemDirectoryHandle>;
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; message?: string };
  if (e.name === 'QuotaExceededError') return true;
  if (e.code === 22 || e.code === 1014) return true;
  if (typeof e.message === 'string' && /quota|disk full|no space left/i.test(e.message)) return true;
  return false;
}

export function sanitizeScratchFileName(taskId: string, runId: string, ext: string): string {
  const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'task';
  const safeRun = runId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'run';
  const safeExt =
    ext
      .replace(/[^a-zA-Z0-9]/g, '')
      .toLowerCase()
      .slice(0, 8) || 'ts';
  return `${safeTask}_${safeRun}.${safeExt}`;
}

export function createBrowserOpfsStore(
  storage: StorageManagerLike | undefined = typeof navigator !== 'undefined' ? navigator.storage : undefined,
  minHeadroomBytes = MIN_OPFS_HEADROOM_BYTES,
): OpfsScratchStore {
  async function getScratchDir(create: boolean): Promise<FileSystemDirectoryHandle> {
    if (!storage || typeof storage.getDirectory !== 'function') {
      throw new Error('Origin Private File System (OPFS) is unavailable in this browser context.');
    }
    const root = await storage.getDirectory();
    return root.getDirectoryHandle(OPFS_SCRATCH_DIR, { create });
  }

  return {
    async checkQuota(requiredBytes = minHeadroomBytes): Promise<void> {
      if (!storage || typeof storage.estimate !== 'function') return;
      try {
        const estimate = await storage.estimate();
        if (
          typeof estimate.quota === 'number' &&
          Number.isFinite(estimate.quota) &&
          typeof estimate.usage === 'number' &&
          Number.isFinite(estimate.usage)
        ) {
          const available = Math.max(0, estimate.quota - estimate.usage);
          const threshold = Math.max(requiredBytes, minHeadroomBytes);
          if (available < threshold) {
            throw new DiskSpaceError();
          }
        }
      } catch (err) {
        if (err instanceof DiskSpaceError) throw err;
        // Ignore estimate() failures; actual OPFS writes still catch QuotaExceededError.
      }
    },

    async createScratchFile(name: string, mimeType: string): Promise<OpfsScratchFile> {
      const dir = await getScratchDir(true);
      const handle = await dir.getFileHandle(name, { create: true });
      const writable = (await handle.createWritable()) as unknown as OpfsWritableLike;
      let closed = false;

      return {
        name,
        async write(chunk: Uint8Array): Promise<void> {
          try {
            await writable.write(chunk);
          } catch (err) {
            if (isQuotaExceededError(err)) {
              throw new DiskSpaceError();
            }
            throw err;
          }
        },
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          try {
            await writable.close();
          } catch (err) {
            if (isQuotaExceededError(err)) {
              throw new DiskSpaceError();
            }
            throw err;
          }
        },
        async abort(): Promise<void> {
          if (closed) return;
          closed = true;
          try {
            if (typeof writable.abort === 'function') {
              await writable.abort();
            } else {
              await writable.close();
            }
          } catch {}
        },
        async getFile(): Promise<Blob> {
          const file = await handle.getFile();
          // Preserve the OPFS-backed File when its type already matches, or wrap as a typed slice
          // without copying bytes into JS heap memory.
          if (file.type === mimeType || !mimeType) return file;
          return file.slice(0, file.size, mimeType);
        },
      };
    },

    async removeScratchFile(name: string): Promise<void> {
      try {
        const dir = await getScratchDir(false);
        await dir.removeEntry(name);
      } catch {
        // Already deleted or directory does not exist.
      }
    },
  };
}

/**
 * Remove orphaned OPFS scratch files from `viddock-hls-scratch` (called during extension startup).
 * Entries whose names are in `activeFileNames` are preserved.
 */
export async function pruneOrphanedOpfsScratch(
  activeFileNames: ReadonlySet<string> = new Set(),
  storage: StorageManagerLike | undefined = typeof navigator !== 'undefined' ? navigator.storage : undefined,
): Promise<number> {
  if (!storage || typeof storage.getDirectory !== 'function') return 0;
  try {
    const root = await storage.getDirectory();
    let dir: IterableDirectoryHandle;
    try {
      dir = (await root.getDirectoryHandle(OPFS_SCRATCH_DIR, { create: false })) as IterableDirectoryHandle;
    } catch {
      return 0;
    }

    const names: string[] = [];
    if (typeof dir.keys === 'function') {
      for await (const key of dir.keys()) {
        names.push(key);
      }
    } else if (typeof dir.entries === 'function') {
      for await (const [key] of dir.entries()) {
        names.push(key);
      }
    }

    let removed = 0;
    for (const name of names) {
      if (activeFileNames.has(name)) continue;
      try {
        await dir.removeEntry(name, { recursive: true });
        removed += 1;
      } catch {}
    }
    return removed;
  } catch {
    return 0;
  }
}
