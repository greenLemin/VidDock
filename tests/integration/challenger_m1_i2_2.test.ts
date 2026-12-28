import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DownloadTask } from '@viddock/shared';
import { emptyProgress } from '@viddock/shared';
import { TaskCoordinator } from '../../apps/extension/src/background/task_coordinator.ts';
import { setupChromeMock } from '../../apps/extension/tests/mocks/chrome.ts';
import { TestServer } from '../helpers/server.ts';

function fetchStatus(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on('error', reject);
  });
}

describe('Challenger M1 Iteration 2 Probe Harness', () => {
  describe('1. Chrome download progress from real browser sources', () => {
    let mockEnv: ReturnType<typeof setupChromeMock>;
    let coordinator: TaskCoordinator;

    beforeEach(async () => {
      mockEnv = setupChromeMock();
      coordinator = new TaskCoordinator();
      await coordinator.init();
    });

    function createMockTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
      return {
        id: 'task_probe_1',
        title: 'Probe Video',
        state: 'queued',
        engine: 'chrome',
        kind: 'direct',
        sourceUrl: 'https://example.com/video.mp4',
        pageUrl: 'https://example.com/page',
        chromeDownloadId: 101,
        progress: emptyProgress(),
        createdAt: Date.now() - 10000,
        updatedAt: Date.now() - 5000,
        ...overrides,
      };
    }

    function downloadItem(
      partial: Partial<chrome.downloads.DownloadItem> & { id: number },
    ): chrome.downloads.DownloadItem {
      return {
        bytesReceived: 0,
        totalBytes: 0,
        fileSize: 0,
        paused: false,
        state: 'in_progress',
        filename: 'C:\\Downloads\\video.mp4',
        ...partial,
      } as chrome.downloads.DownloadItem;
    }

    function mockSearch(item: chrome.downloads.DownloadItem | undefined): void {
      type DownloadsMock = typeof mockEnv.mockChrome.downloads & {
        search: (query: chrome.downloads.DownloadQuery) => Promise<chrome.downloads.DownloadItem[]>;
      };
      (mockEnv.mockChrome.downloads as DownloadsMock).search = async () => (item ? [item] : []);
    }

    it('ignores non-existent DownloadDelta byte fields and applies only real fields', () => {
      const task = createMockTask({ state: 'downloading' });
      (coordinator as unknown as { tasks: Map<string, DownloadTask> }).tasks.set(task.id, task);

      // DownloadDelta has no bytesReceived field. Injecting one must not affect progress.
      coordinator.handleChromeDownloadDelta({
        id: 101,
        bytesReceived: { current: 5000, previous: 0 },
      } as unknown as chrome.downloads.DownloadDelta);
      expect(task.progress.bytesDownloaded).toBe(0);
      expect(task.progress.percent).toBe(0);

      // totalBytes is a real DownloadDelta field and is applied.
      coordinator.handleChromeDownloadDelta({
        id: 101,
        totalBytes: { current: 1000, previous: 0 },
      });
      expect(task.progress.totalBytes).toBe(1000);

      // Invalid sentinels are ignored, preserving the last valid total.
      coordinator.handleChromeDownloadDelta({
        id: 101,
        totalBytes: { current: -1, previous: 1000 },
      });
      expect(task.progress.totalBytes).toBe(1000);
    });

    it('finalizes byte counts and clears speed/ETA when a Chrome download completes', () => {
      const task = createMockTask({
        state: 'downloading',
        progress: {
          ...emptyProgress(),
          bytesDownloaded: 750,
          totalBytes: 1000,
          bytesPerSec: 250,
          percent: 75,
          etaMs: 1000,
        },
      });
      (coordinator as unknown as { tasks: Map<string, DownloadTask> }).tasks.set(task.id, task);

      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'complete', previous: 'in_progress' },
      });

      expect(task.state).toBe('completed');
      expect(task.progress.bytesDownloaded).toBe(1000);
      expect(task.progress.percent).toBe(100);
      expect(task.progress.bytesPerSec).toBe(0);
      expect(task.progress.etaMs).toBeUndefined();
    });

    it('preserves progress on state-only deltas and transitions queued -> downloading', () => {
      const task = createMockTask({
        state: 'queued',
        progress: {
          ...emptyProgress(),
          bytesDownloaded: 5000,
          totalBytes: 10000,
          bytesPerSec: 1000,
          percent: 50,
          etaMs: 5000,
        },
      });
      (coordinator as unknown as { tasks: Map<string, DownloadTask> }).tasks.set(task.id, task);

      coordinator.handleChromeDownloadDelta({
        id: 101,
        state: { current: 'in_progress', previous: 'queued' },
      });

      expect(task.state).toBe('downloading');
      expect(task.progress.bytesDownloaded).toBe(5000);
      expect(task.progress.totalBytes).toBe(10000);
      expect(task.progress.percent).toBe(50);
      expect(task.progress.bytesPerSec).toBe(1000);
      expect(task.progress.etaMs).toBe(5000);
    });

    it('clamps percent and ETA from downloads.search when bytes exceed totalBytes', async () => {
      const task = createMockTask({
        state: 'downloading',
        progress: { ...emptyProgress(), totalBytes: 1000 },
      });
      (coordinator as unknown as { tasks: Map<string, DownloadTask> }).tasks.set(task.id, task);

      mockSearch(
        downloadItem({
          id: 101,
          bytesReceived: 1500,
          totalBytes: 1000,
          fileSize: 1000,
          state: 'in_progress',
        }),
      );

      await coordinator.refreshChromeProgress();

      expect(task.progress.bytesDownloaded).toBe(1500);
      expect(task.progress.percent).toBe(100); // Clamped at 100, not 150
      // No prior sample means speed is unknown on the first poll; ETA must stay undefined.
      expect(task.progress.bytesPerSec).toBe(0);
      expect(task.progress.etaMs).toBeUndefined();
    });

    it('ignores invalid totals reported by downloads.search without corrupting progress', async () => {
      const task = createMockTask({
        state: 'downloading',
        progress: {
          ...emptyProgress(),
          bytesDownloaded: 2000,
          bytesPerSec: 500,
          percent: 0,
        },
      });
      (coordinator as unknown as { tasks: Map<string, DownloadTask> }).tasks.set(task.id, task);

      mockSearch(
        downloadItem({
          id: 101,
          bytesReceived: 2000,
          totalBytes: -1,
          fileSize: 0,
          state: 'in_progress',
        }),
      );

      await coordinator.refreshChromeProgress();

      expect(task.progress.bytesDownloaded).toBe(2000);
      expect(task.progress.totalBytes).toBeUndefined();
      expect(task.progress.percent).toBe(0);
      expect(Number.isFinite(task.progress.percent)).toBe(true);
    });
  });

  describe('2. Path Containment against Sibling Prefixes in TestServer', () => {
    let tmpDir: string;
    let rootDir: string;
    let siblingDir: string;
    let underscoreSiblingDir: string;
    let server: TestServer;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock_containment_'));
      rootDir = path.join(tmpDir, 'media_root');
      siblingDir = path.join(tmpDir, 'media_root-sibling');
      underscoreSiblingDir = path.join(tmpDir, 'media_root_other');

      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(siblingDir, { recursive: true });
      fs.mkdirSync(underscoreSiblingDir, { recursive: true });

      fs.writeFileSync(path.join(rootDir, 'sample.mp4'), 'valid media content');
      fs.writeFileSync(path.join(siblingDir, 'secret_sibling.mp4'), 'leaked secret data');
      fs.writeFileSync(path.join(underscoreSiblingDir, 'secret_other.mp4'), 'leaked secret data 2');

      server = new TestServer(rootDir);
      await server.start();
    });

    afterEach(async () => {
      if (server) {
        await server.stop();
      }
      if (tmpDir && fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('serves valid files contained strictly within the designated root', async () => {
      const res = await fetchStatus(`${server.url}/sample.mp4`);
      expect(res.status).toBe(200);
      expect(res.body).toBe('valid media content');
    });

    it('rejects traversal attempts into sibling prefix directory (root + "-sibling")', async () => {
      // Direct relative traversal attempt to sibling prefix
      const res = await fetchStatus(`${server.url}/../media_root-sibling/secret_sibling.mp4`);
      expect(res.status).toBe(404);
      expect(res.body).toBe('not found');
    });

    it('rejects traversal attempts into sibling prefix directory (root + "_other")', async () => {
      const res = await fetchStatus(`${server.url}/../media_root_other/secret_other.mp4`);
      expect(res.status).toBe(404);
      expect(res.body).toBe('not found');
    });

    it('rejects URL-encoded traversal attempts targeting sibling prefix', async () => {
      const res = await fetchStatus(`${server.url}/..%2Fmedia_root-sibling%2Fsecret_sibling.mp4`);
      expect(res.status).toBe(404);
      expect(res.body).toBe('not found');
    });

    it('rejects multi-dot redundant traversal attempts', async () => {
      const res = await fetchStatus(`${server.url}/....//media_root-sibling/secret_sibling.mp4`);
      expect(res.status).toBe(404);
      expect(res.body).toBe('not found');
    });
  });
});
