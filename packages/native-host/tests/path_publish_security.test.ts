import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  appHome,
  PathError,
  resolveOutputDir,
  validateExistingFile,
  validateOutputDirForPublish,
} from '../src/framing.ts';
import { DownloadJob, moveFile, publishReservedOutput } from '../src/job.ts';

const canSymlink = (() => {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-symlink-probe-'));
  try {
    const target = path.join(probeDir, 'target');
    const link = path.join(probeDir, 'link');
    fs.writeFileSync(target, 'ok');
    fs.symlinkSync(target, link);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
})();

describe('native-host security: sensitive home path deny-list & dangling symlinks', () => {
  const homeDir = os.homedir();
  const suffix = `${process.pid}_${Date.now()}`;
  const homeTestRoot = path.join(homeDir, `VidDock_PathTest_${suffix}`);
  const hiddenBlockedDir = path.join(homeDir, `.viddock_blocked_${suffix}`);
  let externalTmpRoot: string;
  let prevAllowedRoot: string | undefined;
  let prevViddockHome: string | undefined;

  beforeAll(() => {
    prevAllowedRoot = process.env.VIDDOCK_ALLOWED_ROOT;
    prevViddockHome = process.env.VIDDOCK_HOME;
    fs.mkdirSync(homeTestRoot, { recursive: true });
    fs.mkdirSync(hiddenBlockedDir, { recursive: true });
    externalTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-ext-root-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevAllowedRoot === undefined) delete process.env.VIDDOCK_ALLOWED_ROOT;
    else process.env.VIDDOCK_ALLOWED_ROOT = prevAllowedRoot;
    if (prevViddockHome === undefined) delete process.env.VIDDOCK_HOME;
    else process.env.VIDDOCK_HOME = prevViddockHome;
  });

  afterAll(() => {
    fs.rmSync(homeTestRoot, { recursive: true, force: true });
    fs.rmSync(hiddenBlockedDir, { recursive: true, force: true });
    fs.rmSync(externalTmpRoot, { recursive: true, force: true });
  });

  it('rejects sensitive home directories and appHome() with PathError', () => {
    delete process.env.VIDDOCK_ALLOWED_ROOT;

    const blockedCandidates = [
      path.join(homeDir, '.ssh'),
      path.join(homeDir, '.ssh', 'keys'),
      path.join(homeDir, '.gnupg'),
      path.join(homeDir, '.aws'),
      path.join(homeDir, '.config'),
      path.join(homeDir, '.config', 'autostart'),
      path.join(homeDir, '.local'),
      path.join(homeDir, '.kube'),
      path.join(homeDir, '.docker'),
      path.join(homeDir, 'Library'),
      path.join(homeDir, 'Library', 'LaunchAgents'),
      path.join(homeDir, 'Library', 'Application Support'),
      path.join(homeDir, 'AppData'),
      path.join(homeDir, 'AppData', 'Roaming'),
      path.join(homeDir, 'Start Menu'),
      '~/.ssh',
      '~/.gnupg',
      '~/.config',
      '~/Library/LaunchAgents',
      '~/AppData',
      appHome(),
      path.join(appHome(), 'work-v2'),
    ];

    for (const candidate of blockedCandidates) {
      let caught: unknown;
      try {
        resolveOutputDir(candidate);
      } catch (e) {
        caught = e;
      }
      expect(caught, `expected PathError for ${candidate}`).toBeInstanceOf(PathError);
      expect((caught as Error).message).not.toContain(homeDir);
    }

    // Custom VIDDOCK_HOME is also blocked even if inside an allowed root.
    const customAppHome = path.join(homeTestRoot, 'CustomAppHome');
    process.env.VIDDOCK_HOME = customAppHome;
    expect(() => resolveOutputDir(customAppHome)).toThrow(PathError);
    expect(() => resolveOutputDir(path.join(customAppHome, 'nested'))).toThrow(PathError);
  });

  it('continues to allow custom non-hidden folders inside os.homedir()', () => {
    delete process.env.VIDDOCK_ALLOWED_ROOT;
    const customLectures = path.join(homeTestRoot, 'Lectures', 'Week1');
    const resolved = resolveOutputDir(customLectures);
    expect(resolved).toBe(fs.realpathSync(customLectures));
    expect(fs.existsSync(resolved)).toBe(true);
  });

  it.skipIf(!canSymlink)('rejects symlinks pointing into sensitive home directories', () => {
    delete process.env.VIDDOCK_ALLOWED_ROOT;

    // Symlink to a real hidden directory inside home (~/.viddock_blocked_...)
    const linkToHidden = path.join(homeTestRoot, 'link_to_hidden');
    fs.symlinkSync(hiddenBlockedDir, linkToHidden, 'dir');
    expect(() => resolveOutputDir(linkToHidden)).toThrow(PathError);
    expect(() => resolveOutputDir(path.join(linkToHidden, 'sub'))).toThrow(PathError);
    expect(fs.existsSync(path.join(hiddenBlockedDir, 'sub'))).toBe(false);

    // Symlink to a real ~/Library/LaunchAgents-like directory if created temporarily
    const appDataDir = path.join(homeDir, 'AppData');
    const createdAppData = !fs.existsSync(appDataDir);
    if (createdAppData) fs.mkdirSync(appDataDir, { recursive: true });
    try {
      const linkToAppData = path.join(homeTestRoot, 'link_to_appdata');
      fs.symlinkSync(appDataDir, linkToAppData, 'dir');
      expect(() => resolveOutputDir(linkToAppData)).toThrow(PathError);
      expect(() => resolveOutputDir(path.join(linkToAppData, 'should_not_create'))).toThrow(PathError);
      expect(fs.existsSync(path.join(appDataDir, 'should_not_create'))).toBe(false);
    } finally {
      if (createdAppData) fs.rmSync(appDataDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!canSymlink)(
    'rejects dangling symlinks pointing outside os.homedir() or into blocked directories without creating folders',
    () => {
      delete process.env.VIDDOCK_ALLOWED_ROOT;

      // Dangling symlink pointing outside os.homedir()
      const outsideTarget = path.join(externalTmpRoot, 'escaped_target_dir');
      const danglingOutside = path.join(homeTestRoot, 'dangling_outside');
      fs.symlinkSync(outsideTarget, danglingOutside, 'dir');

      expect(() => resolveOutputDir(danglingOutside)).toThrow(PathError);
      expect(() => resolveOutputDir(path.join(danglingOutside, 'nested', 'leaf'))).toThrow(PathError);
      expect(fs.existsSync(outsideTarget)).toBe(false);
      expect(fs.existsSync(path.join(outsideTarget, 'nested'))).toBe(false);

      // Dangling symlink pointing into a blocked home directory
      const blockedTarget = path.join(hiddenBlockedDir, 'nonexistent_child');
      const danglingBlocked = path.join(homeTestRoot, 'dangling_blocked');
      fs.symlinkSync(blockedTarget, danglingBlocked, 'dir');

      expect(() => resolveOutputDir(danglingBlocked)).toThrow(PathError);
      expect(() => resolveOutputDir(path.join(danglingBlocked, 'nested'))).toThrow(PathError);
      expect(fs.existsSync(blockedTarget)).toBe(false);
    },
  );

  it('validateExistingFile enforces the same sensitive-path deny-list and rejects dangling symlinks', () => {
    delete process.env.VIDDOCK_ALLOWED_ROOT;

    const secretFile = path.join(hiddenBlockedDir, 'id_rsa.mp4');
    fs.writeFileSync(secretFile, 'secret');
    expect(() => validateExistingFile(secretFile)).toThrow(PathError);

    const appHomeFile = path.join(homeTestRoot, 'AppHomeFile', 'video.mp4');
    fs.mkdirSync(path.dirname(appHomeFile), { recursive: true });
    fs.writeFileSync(appHomeFile, 'internal');
    process.env.VIDDOCK_HOME = path.dirname(appHomeFile);
    expect(() => validateExistingFile(appHomeFile)).toThrow(PathError);
    delete process.env.VIDDOCK_HOME;

    // Regular file inside non-hidden home dir is allowed
    const allowedFile = path.join(homeTestRoot, 'ok.mp4');
    fs.writeFileSync(allowedFile, 'media');
    expect(validateExistingFile(allowedFile)).toBe(fs.realpathSync(allowedFile));

    if (canSymlink) {
      // Symlink to blocked file is rejected
      const linkToSecret = path.join(homeTestRoot, 'link_secret.mp4');
      fs.symlinkSync(secretFile, linkToSecret);
      expect(() => validateExistingFile(linkToSecret)).toThrow(PathError);

      // Dangling symlink is rejected
      const danglingFile = path.join(homeTestRoot, 'dangling_file.mp4');
      fs.symlinkSync(path.join(externalTmpRoot, 'missing.mp4'), danglingFile);
      expect(() => validateExistingFile(danglingFile)).toThrow(PathError);
    }
  });

  it('validateOutputDirForPublish rejects deleted, symlinked-to-blocked, or external directories', () => {
    delete process.env.VIDDOCK_ALLOWED_ROOT;
    const goodDir = path.join(homeTestRoot, 'publish_ok');
    fs.mkdirSync(goodDir, { recursive: true });
    expect(validateOutputDirForPublish(goodDir)).toBe(fs.realpathSync(goodDir));

    const missingDir = path.join(homeTestRoot, 'does_not_exist');
    expect(() => validateOutputDirForPublish(missingDir)).toThrow(PathError);

    if (canSymlink) {
      const swapped = path.join(homeTestRoot, 'swapped_dir');
      fs.symlinkSync(hiddenBlockedDir, swapped, 'dir');
      expect(() => validateOutputDirForPublish(swapped)).toThrow(PathError);

      const swappedExternal = path.join(homeTestRoot, 'swapped_external');
      fs.symlinkSync(externalTmpRoot, swappedExternal, 'dir');
      expect(() => validateOutputDirForPublish(swappedExternal)).toThrow(PathError);
    }
  });
});

describe('native-host security: DownloadJob publish-time outDir re-validation', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpRoot: string;
  let outsideDir: string;
  let prevAllowedRoot: string | undefined;

  beforeAll(async () => {
    prevAllowedRoot = process.env.VIDDOCK_ALLOWED_ROOT;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-toctou-allowed-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-toctou-outside-'));
    server = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0];
      if (p === '/video.mp4') {
        const body = Buffer.from('fake-mp4-payload');
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(body.length) });
        res.end(body);
      } else if (p === '/sub.vtt') {
        const body = Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n');
        res.writeHead(200, { 'content-type': 'text/vtt', 'content-length': String(body.length) });
        res.end(body);
      } else {
        res.writeHead(404).end('not found');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    if (prevAllowedRoot === undefined) delete process.env.VIDDOCK_ALLOWED_ROOT;
    else process.env.VIDDOCK_ALLOWED_ROOT = prevAllowedRoot;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it.skipIf(!canSymlink)(
    'fails with PATH_ERROR and writes nothing when outDir is swapped to an external symlink before publish',
    async () => {
      process.env.VIDDOCK_ALLOWED_ROOT = tmpRoot;
      const outDir = path.join(tmpRoot, 'swappable_out');
      fs.mkdirSync(outDir, { recursive: true });
      const workRoot = path.join(tmpRoot, 'work');

      const job = new DownloadJob(
        {
          taskId: 'toctou_ext',
          title: 'TOCTOU External',
          fileName: 'toctou_ext',
          container: 'auto',
          outputDir: outDir,
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          tracks: [{ type: 'direct', url: `${baseUrl}/video.mp4` }],
          options: { maxRetries: 0, retryBaseMs: 0, segmentConcurrency: 1 },
        },
        {
          workRoot,
          ffmpeg: '',
          ffprobe: '',
          assemble: async (stream) => {
            // Simulate a local process replacing outDir with a symlink to an external directory
            // after resolveOutputDir succeeded at job start and before publish runs.
            fs.rmSync(outDir, { recursive: true, force: true });
            fs.symlinkSync(outsideDir, outDir, 'dir');
            fs.copyFileSync(stream.parts[0]!.dest, stream.file);
            return { totalParts: 1, assembledParts: 1, skippedParts: 0 };
          },
          onUpdate: () => {},
        },
      );

      await job.run();
      expect(job.info.state).toBe('failed');
      expect(job.info.errorCode).toBe('PATH_ERROR');
      expect(fs.readdirSync(outsideDir)).toHaveLength(0);
    },
  );

  it.skipIf(!canSymlink)(
    're-validates outDir before each separate subtitle publish and fails with PATH_ERROR if swapped',
    async () => {
      process.env.VIDDOCK_ALLOWED_ROOT = tmpRoot;
      const outDir = path.join(tmpRoot, 'swappable_sub_out');
      fs.mkdirSync(outDir, { recursive: true });
      const workRoot = path.join(tmpRoot, 'work_sub');

      const realRename = fs.promises.rename.bind(fs.promises);
      let mediaPublished = false;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        await realRename(from, to);
        if (!mediaPublished && String(to).endsWith('.mp4')) {
          mediaPublished = true;
          // Swap outDir to an external symlink right after the media file is published,
          // before the separate subtitle publish runs.
          fs.rmSync(outDir, { recursive: true, force: true });
          fs.symlinkSync(outsideDir, outDir, 'dir');
        }
      });

      const job = new DownloadJob(
        {
          taskId: 'toctou_sub',
          title: 'TOCTOU Subtitle',
          fileName: 'toctou_sub',
          container: 'auto',
          outputDir: outDir,
          subtitles: [{ url: `${baseUrl}/sub.vtt`, language: 'en', label: 'English' }],
          subtitleMode: 'separate',
          headers: {},
          tracks: [{ type: 'direct', url: `${baseUrl}/video.mp4` }],
          options: { maxRetries: 0, retryBaseMs: 0, segmentConcurrency: 1 },
        },
        {
          workRoot,
          ffmpeg: '',
          ffprobe: '',
          onUpdate: () => {},
        },
      );

      try {
        await job.run();
        expect(mediaPublished).toBe(true);
        expect(job.info.state).toBe('failed');
        expect(job.info.errorCode).toBe('PATH_ERROR');
        expect(fs.readdirSync(outsideDir)).toHaveLength(0);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it.skipIf(!canSymlink)(
    'fails with PATH_ERROR and writes nothing when outDir is swapped to a blocked home directory before publish',
    async () => {
      const blockedDir = path.join(os.homedir(), `.viddock_toctou_blocked_${process.pid}_${Date.now()}`);
      fs.mkdirSync(blockedDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpRoot;
      const outDir = path.join(tmpRoot, 'swappable_blocked_out');
      fs.mkdirSync(outDir, { recursive: true });
      const workRoot = path.join(tmpRoot, 'work_blocked');

      try {
        const job = new DownloadJob(
          {
            taskId: 'toctou_blocked',
            title: 'TOCTOU Blocked',
            fileName: 'toctou_blocked',
            container: 'auto',
            outputDir: outDir,
            subtitles: [],
            subtitleMode: 'none',
            headers: {},
            tracks: [{ type: 'direct', url: `${baseUrl}/video.mp4` }],
            options: { maxRetries: 0, retryBaseMs: 0, segmentConcurrency: 1 },
          },
          {
            workRoot,
            ffmpeg: '',
            ffprobe: '',
            assemble: async (stream) => {
              fs.rmSync(outDir, { recursive: true, force: true });
              fs.symlinkSync(blockedDir, outDir, 'dir');
              fs.copyFileSync(stream.parts[0]!.dest, stream.file);
              return { totalParts: 1, assembledParts: 1, skippedParts: 0 };
            },
            onUpdate: () => {},
          },
        );

        await job.run();
        expect(job.info.state).toBe('failed');
        expect(job.info.errorCode).toBe('PATH_ERROR');
        expect(fs.readdirSync(blockedDir)).toHaveLength(0);
      } finally {
        fs.rmSync(blockedDir, { recursive: true, force: true });
      }
    },
  );
});

describe('native-host security: atomic EXDEV moveFile and lstatSync reservation cleanup', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-exdev-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.skipIf(!canSymlink)(
    'on simulated EXDEV, copies via exclusive sibling temp file and atomically renames over dest without following a symlink',
    async () => {
      const workDir = path.join(tmpDir, 'work_symlink');
      const outDir = path.join(tmpDir, 'out_symlink');
      const victimDir = path.join(tmpDir, 'victim_dir');
      fs.mkdirSync(workDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      fs.mkdirSync(victimDir, { recursive: true });

      const src = path.join(workDir, 'finished.mp4');
      fs.writeFileSync(src, 'new-video-bytes');

      const victim = path.join(victimDir, 'authorized_keys');
      fs.writeFileSync(victim, 'original-victim-content');

      const dest = path.join(outDir, 'lecture.mp4');
      fs.symlinkSync(victim, dest);

      const realRename = fs.promises.rename.bind(fs.promises);
      const realCopy = fs.promises.copyFile.bind(fs.promises);
      let renameCalls = 0;
      const copyCalls: { src: fs.PathLike; dest: fs.PathLike; mode: number | undefined }[] = [];

      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        renameCalls++;
        if (renameCalls === 1) {
          const err = Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
          throw err;
        }
        return realRename(from, to);
      });
      vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
        copyCalls.push({ src: from, dest: to, mode });
        return realCopy(from, to, mode);
      });

      await moveFile(src, dest);

      // Copy went to a sibling temp file inside outDir with COPYFILE_EXCL
      expect(copyCalls).toHaveLength(1);
      expect(path.dirname(String(copyCalls[0]!.dest))).toBe(outDir);
      expect(String(copyCalls[0]!.dest)).not.toBe(dest);
      expect(copyCalls[0]!.mode).toBe(fs.constants.COPYFILE_EXCL);

      // Second rename atomically replaced dest
      expect(renameCalls).toBe(2);

      // Victim file was NEVER overwritten through the symlink
      expect(fs.readFileSync(victim, 'utf8')).toBe('original-victim-content');

      // dest is now a regular file with the new content, and src + temp files are gone
      expect(fs.lstatSync(dest).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(dest).isFile()).toBe(true);
      expect(fs.readFileSync(dest, 'utf8')).toBe('new-video-bytes');
      expect(fs.existsSync(src)).toBe(false);
      expect(fs.readdirSync(outDir)).toEqual(['lecture.mp4']);
    },
  );

  it('on simulated EXDEV copy failure, leaves no orphan temp file behind', async () => {
    const workDir = path.join(tmpDir, 'work_fail');
    const outDir = path.join(tmpDir, 'out_fail');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const src = path.join(workDir, 'finished.mp4');
    fs.writeFileSync(src, 'video-bytes');
    const dest = path.join(outDir, 'lecture.mp4');

    vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
      throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
    });
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (_from, to) => {
      // Simulate a partial write before failing with ENOSPC
      fs.writeFileSync(String(to), 'partial');
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });

    await expect(moveFile(src, dest)).rejects.toThrow(/ENOSPC/);
    expect(fs.readdirSync(outDir)).toHaveLength(0);
    expect(fs.existsSync(src)).toBe(true);
  });

  it.skipIf(!canSymlink)(
    'failed publish cleanup does not remove a symlink swapped into the reserved path',
    async () => {
      const outDir = path.join(tmpDir, 'out_cleanup_guard');
      const victimDir = path.join(tmpDir, 'victim_cleanup_dir');
      fs.mkdirSync(outDir, { recursive: true });
      fs.mkdirSync(victimDir, { recursive: true });

      const victim = path.join(victimDir, 'keep.txt');
      fs.writeFileSync(victim, 'important');
      const missingSrc = path.join(tmpDir, 'missing.mp4');

      const realRename = fs.promises.rename.bind(fs.promises);
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        // Swap the reserved file with a symlink right before rename fails
        fs.unlinkSync(String(to));
        fs.symlinkSync(victim, String(to));
        return realRename(from, to);
      });

      await expect(publishReservedOutput(missingSrc, outDir, 'Lecture', 'mp4')).rejects.toThrow();
      const target = path.join(outDir, 'Lecture.mp4');
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('important');
    },
  );
});
