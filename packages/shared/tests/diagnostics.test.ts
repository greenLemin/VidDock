import { describe, expect, it } from 'vitest';
import {
  DIAGNOSTIC_PRIVACY_NOTICE,
  formatDiagnosticReportJson,
  redactHomePaths,
  sanitizeDiagnosticText,
  sanitizeHostDiagnostics,
  sanitizeTaskForDiagnostics,
} from '../src/diagnostics.ts';
import type { DiagnosticReport, DownloadTask } from '../src/index.ts';

describe('packages/shared: diagnostics.ts sanitizer', () => {
  it('redacts macOS, Linux, Windows, and explicit home directory paths with ~', () => {
    expect(redactHomePaths('/Users/alice.smith/Downloads/VidDock/file.mp4')).toBe('~/Downloads/VidDock/file.mp4');
    expect(redactHomePaths('/home/bob_dev/.local/share/VidDock/work-v2')).toBe('~/.local/share/VidDock/work-v2');
    expect(redactHomePaths('C:\\Users\\charlie\\Downloads\\lecture.mp4')).toBe('~\\Downloads\\lecture.mp4');
    expect(redactHomePaths('C:/Users/charlie/Downloads/lecture.mp4')).toBe('~/Downloads/lecture.mp4');
    expect(redactHomePaths('/custom/home/dana/output', '/custom/home/dana/')).toBe('~/output');
  });

  it('strips cookies, authorization headers, bearer tokens, signed query params, URLs, and titles from text', () => {
    const synthetic = [
      'Failed fetching https://portal.university.edu/courses/secret-cs401/master.m3u8?token=TOK_SECRET_123&X-Amz-Signature=SIG_999&Policy=POL_888',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.SECRET_JWT',
      'Cookie: sessionid=COOKIE_SECRET_XYZ; csrftoken=CSRF_ABC',
      'Set-Cookie: sid=SET_COOKIE_SECRET',
      'x-amz-credential=AKIA_SECRET_KEY&sig=SIGNED_PARAM_42',
      'at /Users/janedoe/Downloads/Private Lecture 07 - Confidential.mp4',
    ].join('\n');

    const cleaned = sanitizeDiagnosticText(synthetic, {
      homeDir: '/Users/janedoe',
      redactStrings: ['Private Lecture 07 - Confidential'],
    });

    expect(cleaned).toBeDefined();
    expect(cleaned).toContain('[redacted-url]');
    expect(cleaned).toContain('[redacted]');
    expect(cleaned).toContain('[redacted-title]');
    expect(cleaned).toContain('~/Downloads/');

    for (const forbidden of [
      'portal.university.edu',
      'secret-cs401',
      'TOK_SECRET_123',
      'SIG_999',
      'POL_888',
      'SECRET_JWT',
      'COOKIE_SECRET_XYZ',
      'CSRF_ABC',
      'SET_COOKIE_SECRET',
      'AKIA_SECRET_KEY',
      'SIGNED_PARAM_42',
      'janedoe',
      'Private Lecture 07 - Confidential',
    ]) {
      expect(cleaned).not.toContain(forbidden);
    }
  });

  it('handles undefined, empty, and oversized strings cleanly', () => {
    expect(sanitizeDiagnosticText(undefined)).toBeUndefined();
    expect(sanitizeDiagnosticText('')).toBe('');
    const longText = 'error '.repeat(200);
    const truncated = sanitizeDiagnosticText(longText, { maxLength: 64 });
    expect(truncated).toBeDefined();
    expect(truncated!.length).toBeLessThanOrEqual(64);
    expect(truncated!.endsWith('...')).toBe(true);
  });

  it('projects DownloadTask to non-identifying metadata and strips all PII and credentials', () => {
    const task: DownloadTask = {
      id: 'task_1730000000_abc',
      title: 'BIO302 Private Medical Lecture - Patient Case Study',
      state: 'failed',
      engine: 'native',
      kind: 'hls',
      interrupted: true,
      isLive: false,
      sourceUrl: 'https://cdn.private-lms.edu/hls/123/master.m3u8?token=MEDIA_TOKEN_777&expires=99999999',
      pageUrl: 'https://lms.private-lms.edu/course/bio302/watch?auth=PAGE_AUTH_555',
      outputPath: '/Users/student_alice/Downloads/BIO302 Private Medical Lecture.mp4',
      thumbnail: 'https://lms.private-lms.edu/thumbs/123.jpg',
      errorCode: 'HTTP_403',
      error:
        'HTTP 403 fetching https://cdn.private-lms.edu/hls/123/seg01.ts?sig=SEG_SIG_111 with Authorization: Bearer BEARER_999 for BIO302 Private Medical Lecture - Patient Case Study in /Users/student_alice/Downloads',
      warnings: ['Skipped segment at https://cdn.private-lms.edu/seg02.ts?token=WARN_TOK'],
      progress: {
        bytesDownloaded: 102400,
        totalBytes: 204800,
        bytesPerSec: 0,
        segmentsDone: 5,
        segmentsTotal: 10,
        percent: 50,
        stage: 'downloading https://cdn.private-lms.edu/seg06.ts?key=STAGE_KEY',
        elapsedMs: 12000,
      },
      request: {
        taskId: 'task_1730000000_abc',
        title: 'BIO302 Private Medical Lecture - Patient Case Study',
        fileName: 'BIO302 Private Medical Lecture',
        outputDir: '/Users/student_alice/Downloads',
        container: 'mp4',
        layout: 'side-by-side',
        tracks: [{ type: 'hls', url: 'https://cdn.private-lms.edu/hls/123/master.m3u8?token=TRACK_TOK' }],
        subtitles: [{ url: 'https://cdn.private-lms.edu/subs/en.vtt?sig=SUB_SIG', language: 'en' }],
        subtitleMode: 'separate',
        headers: {
          cookie: 'session=LEGACY_COOKIE_SECRET',
          cookies: { 'https://cdn.private-lms.edu': 'auth=ORIGIN_COOKIE_SECRET' },
          referer: 'https://lms.private-lms.edu/course/bio302',
        },
        options: { segmentConcurrency: 6, maxRetries: 5, retryBaseMs: 1000 },
      },
      createdAt: 1730000000000,
      updatedAt: 1730000060000,
    };

    const sanitized = sanitizeTaskForDiagnostics(task, { homeDir: '/Users/student_alice' });
    const serialized = JSON.stringify(sanitized);

    expect(sanitized.engine).toBe('native');
    expect(sanitized.kind).toBe('hls');
    expect(sanitized.state).toBe('failed');
    expect(sanitized.interrupted).toBe(true);
    expect(sanitized.errorCode).toBe('HTTP_403');
    expect(sanitized.container).toBe('mp4');
    expect(sanitized.layout).toBe('side-by-side');
    expect(sanitized.trackCount).toBe(1);
    expect(sanitized.subtitleCount).toBe(1);
    expect(sanitized.progress.percent).toBe(50);
    expect(sanitized.progress.segmentsDone).toBe(5);
    expect(sanitized.progress.segmentsTotal).toBe(10);

    for (const forbidden of [
      'BIO302',
      'Patient Case Study',
      'private-lms.edu',
      'MEDIA_TOKEN_777',
      'PAGE_AUTH_555',
      'SEG_SIG_111',
      'BEARER_999',
      'WARN_TOK',
      'STAGE_KEY',
      'TRACK_TOK',
      'SUB_SIG',
      'LEGACY_COOKIE_SECRET',
      'ORIGIN_COOKIE_SECRET',
      'student_alice',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('sanitizes host diagnostics and formats report JSON cleanly', () => {
    const companion = sanitizeHostDiagnostics(
      {
        protocol: 3,
        version: '1.0.0',
        platform: 'darwin',
        node: 'v22.18.0',
        ffmpeg: '/Users/alex/bin/ffmpeg (8.0)',
        ffprobe: '/Users/alex/bin/ffprobe (8.0)',
        defaultOutputDir: '/Users/alex/Downloads/VidDock',
        tasks: 2,
        taskCounts: { total: 2, active: 1, queued: 0, paused: 0, completed: 0, failed: 1, cancelled: 0 },
        cache: { bytes: 4096, dirCount: 1 },
        logs: [
          {
            timestamp: '2026-12-27T00:00:00.000Z',
            level: 'error',
            code: 'HTTP_401',
            message: 'Denied https://secret.edu/video.m3u8?token=HOST_TOK Cookie: sid=HOST_COOKIE in /Users/alex/work',
          },
        ],
        logBuffer: { maxEntries: 100, maxBytes: 32768, dropped: 0 },
      },
      { homeDir: '/Users/alex' },
    );

    const report: DiagnosticReport = {
      schemaVersion: 1,
      generatedAt: '2026-12-27T00:00:00.000Z',
      privacyNotice: DIAGNOSTIC_PRIVACY_NOTICE,
      extension: { version: '1.1.0', manifestVersion: 3, platform: 'mac/arm64' },
      storage: { healthy: true },
      companion,
      tasks: {
        counts: { total: 1, active: 0, queued: 0, paused: 0, completed: 0, failed: 1, cancelled: 0, interrupted: 0 },
        recentFailures: [],
      },
    };

    const json = formatDiagnosticReportJson(report);
    expect(companion.defaultOutputDir).toBe('~/Downloads/VidDock');
    expect(companion.ffmpeg).toBe('~/bin/ffmpeg (8.0)');
    expect(companion.ffprobe).toBe('~/bin/ffprobe (8.0)');
    expect(json).not.toContain('alex');
    expect(json).not.toContain('HOST_TOK');
    expect(json).not.toContain('HOST_COOKIE');
    expect(json).not.toContain('secret.edu');
    expect(() => JSON.parse(json)).not.toThrow();
  });
});
