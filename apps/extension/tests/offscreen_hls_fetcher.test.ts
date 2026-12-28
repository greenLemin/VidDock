import { describe, expect, it, vi } from 'vitest';
import type { TaskProgress } from '@viddock/shared';
import { BrowserHlsError, defaultSequenceIv, downloadBrowserHls, parseHexIv } from '../src/offscreen/hls_fetcher.ts';
import {
  DiskSpaceError,
  type OpfsScratchFile,
  type OpfsScratchStore,
  pruneOrphanedOpfsScratch,
} from '../src/offscreen/opfs.ts';

class MemoryOpfsStore implements OpfsScratchStore {
  public files = new Map<string, { chunks: Uint8Array[]; mimeType: string; closed: boolean; aborted: boolean }>();
  public removed: string[] = [];
  public quotaError = false;

  async checkQuota(): Promise<void> {
    if (this.quotaError) throw new DiskSpaceError();
  }

  async createScratchFile(name: string, mimeType: string): Promise<OpfsScratchFile> {
    const record = { chunks: [] as Uint8Array[], mimeType, closed: false, aborted: false };
    this.files.set(name, record);
    return {
      name,
      async write(chunk: Uint8Array): Promise<void> {
        record.chunks.push(new Uint8Array(chunk));
      },
      async close(): Promise<void> {
        record.closed = true;
      },
      async abort(): Promise<void> {
        record.aborted = true;
      },
      async getFile(): Promise<Blob> {
        return new Blob(record.chunks as BlobPart[], { type: mimeType });
      },
    };
  }

  async removeScratchFile(name: string): Promise<void> {
    this.removed.push(name);
    this.files.delete(name);
  }

  getBytes(name: string): Uint8Array {
    const rec = this.files.get(name);
    if (!rec) return new Uint8Array(0);
    const total = rec.chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of rec.chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
}

async function encryptAes128Cbc(plaintext: Uint8Array, rawKey: Uint8Array, iv: Uint8Array): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey('raw', rawKey as BufferSource, { name: 'AES-CBC' }, false, [
    'encrypt',
  ]);
  const cipher = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: iv as BufferSource },
    key,
    plaintext as BufferSource,
  );
  return new Uint8Array(cipher);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

describe('offscreen/hls_fetcher.ts', () => {
  it('downloads unencrypted MPEG-TS VOD HLS from master playlist with credentials: include', async () => {
    const seg0 = new Uint8Array([0x47, 0x01, 0x02, 0x03]);
    const seg1 = new Uint8Array([0x47, 0x04, 0x05, 0x06, 0x07]);
    const fetchCalls: { url: string; credentials?: RequestCredentials }[] = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, credentials: init?.credentials });
      if (url === 'https://cdn.example.com/master.m3u8') {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360',
            'low.m3u8',
            '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
            'high.m3u8',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url === 'https://cdn.example.com/high.m3u8') {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:4',
            '#EXT-X-PLAYLIST-TYPE:VOD',
            '#EXTINF:4.0,',
            'seg0.ts',
            '#EXTINF:4.0,',
            'seg1.ts',
            '#EXT-X-ENDLIST',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url === 'https://cdn.example.com/seg0.ts') return new Response(seg0, { status: 200 });
      if (url === 'https://cdn.example.com/seg1.ts') return new Response(seg1, { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const store = new MemoryOpfsStore();
    const progressEvents: TaskProgress[] = [];
    const controller = new AbortController();

    const result = await downloadBrowserHls(
      {
        taskId: 'task_ts_1',
        runId: 'run_1',
        url: 'https://cdn.example.com/master.m3u8',
        variantUrl: 'https://cdn.example.com/high.m3u8',
        options: { segmentConcurrency: 2, maxRetries: 1, retryBaseMs: 10 },
      },
      controller.signal,
      { onProgress: (_state, p) => progressEvents.push(p) },
      { fetchFn: mockFetch, store },
    );

    expect(result.ext).toBe('ts');
    expect(result.mimeType).toBe('video/mp2t');
    expect(result.outputBytes).toBe(seg0.byteLength + seg1.byteLength);
    expect(result.segmentsTotal).toBe(2);
    expect(store.getBytes(result.scratchName)).toEqual(concatBytes(seg0, seg1));
    expect(fetchCalls.every((c) => c.credentials === 'include')).toBe(true);
    expect(progressEvents.some((p) => p.segmentsDone === 2 && p.segmentsTotal === 2)).toBe(true);
  });

  it('downloads fMP4 HLS with EXT-X-MAP (deduplicated) and selects .mp4 extension', async () => {
    const initBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const seg0 = new Uint8Array([0x6d, 0x6f, 0x6f, 0x66, 0x01]);
    const seg1 = new Uint8Array([0x6d, 0x6f, 0x6f, 0x66, 0x02]);
    let initFetches = 0;

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://cdn.example.com/fmp4.m3u8') {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-VERSION:7',
            '#EXT-X-TARGETDURATION:4',
            '#EXT-X-MAP:URI="init.mp4"',
            '#EXTINF:4.0,',
            'seg0.m4s',
            '#EXTINF:4.0,',
            'seg1.m4s',
            '#EXT-X-ENDLIST',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url === 'https://cdn.example.com/init.mp4') {
        initFetches += 1;
        return new Response(initBytes, { status: 200 });
      }
      if (url === 'https://cdn.example.com/seg0.m4s') return new Response(seg0, { status: 200 });
      if (url === 'https://cdn.example.com/seg1.m4s') return new Response(seg1, { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const store = new MemoryOpfsStore();
    const result = await downloadBrowserHls(
      {
        taskId: 'task_fmp4_1',
        runId: 'run_1',
        url: 'https://cdn.example.com/fmp4.m3u8',
        options: { segmentConcurrency: 2, maxRetries: 1, retryBaseMs: 10 },
      },
      new AbortController().signal,
      {},
      { fetchFn: mockFetch, store },
    );

    expect(initFetches).toBe(1);
    expect(result.ext).toBe('mp4');
    expect(result.mimeType).toBe('video/mp4');
    expect(store.getBytes(result.scratchName)).toEqual(concatBytes(initBytes, seg0, seg1));
  });

  it('downloads byte-range HLS using Range headers', async () => {
    const fullFile = new Uint8Array([10, 11, 12, 13, 20, 21, 22, 23, 24, 30, 31]);
    const rangesSeen: string[] = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://cdn.example.com/range.m3u8') {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-VERSION:4',
            '#EXT-X-TARGETDURATION:4',
            '#EXTINF:4.0,',
            '#EXT-X-BYTERANGE:4@0',
            'media.ts',
            '#EXTINF:4.0,',
            '#EXT-X-BYTERANGE:5',
            'media.ts',
            '#EXT-X-ENDLIST',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url === 'https://cdn.example.com/media.ts') {
        const range = (init?.headers as Record<string, string> | undefined)?.Range ?? '';
        rangesSeen.push(range);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) return new Response('bad range', { status: 400 });
        const start = Number(match[1]);
        const end = Number(match[2]);
        return new Response(fullFile.slice(start, end + 1), { status: 206 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const store = new MemoryOpfsStore();
    const result = await downloadBrowserHls(
      {
        taskId: 'task_range_1',
        runId: 'run_1',
        url: 'https://cdn.example.com/range.m3u8',
        options: { segmentConcurrency: 2, maxRetries: 1, retryBaseMs: 10 },
      },
      new AbortController().signal,
      {},
      { fetchFn: mockFetch, store },
    );

    expect(rangesSeen).toEqual(['bytes=0-3', 'bytes=4-8']);
    expect(store.getBytes(result.scratchName)).toEqual(new Uint8Array([10, 11, 12, 13, 20, 21, 22, 23, 24]));
  });

  it('decrypts AES-128 encrypted VOD HLS with explicit IV and default media sequence IV using Web Crypto', async () => {
    const rawKey = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const explicitIvHex = '0x000000000000000000000000000000aa';
    const explicitIv = parseHexIv(explicitIvHex);
    const plain0 = new TextEncoder().encode('segment-zero-explicit-iv-payload');
    const plain1 = new TextEncoder().encode('segment-one-sequence-iv-payload');
    const cipher0 = await encryptAes128Cbc(plain0, rawKey, explicitIv);
    const cipher1 = await encryptAes128Cbc(plain1, rawKey, defaultSequenceIv(43));

    let keyFetches = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://cdn.example.com/aes.m3u8') {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:4',
            '#EXT-X-MEDIA-SEQUENCE:42',
            `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=${explicitIvHex}`,
            '#EXTINF:4.0,',
            'seg0.ts',
            '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
            '#EXTINF:4.0,',
            'seg1.ts',
            '#EXT-X-ENDLIST',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url === 'https://cdn.example.com/key.bin') {
        keyFetches += 1;
        return new Response(rawKey, { status: 200 });
      }
      if (url === 'https://cdn.example.com/seg0.ts') return new Response(new Uint8Array(cipher0), { status: 200 });
      if (url === 'https://cdn.example.com/seg1.ts') return new Response(new Uint8Array(cipher1), { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const store = new MemoryOpfsStore();
    const result = await downloadBrowserHls(
      {
        taskId: 'task_aes_1',
        runId: 'run_1',
        url: 'https://cdn.example.com/aes.m3u8',
        options: { segmentConcurrency: 2, maxRetries: 1, retryBaseMs: 10 },
      },
      new AbortController().signal,
      {},
      { fetchFn: mockFetch, store },
    );

    expect(keyFetches).toBe(1);
    expect(store.getBytes(result.scratchName)).toEqual(concatBytes(plain0, plain1));
  });

  it('rejects AES-128 encrypted EXT-X-MAP without explicit IV per RFC 8216 §4.3.2.4', async () => {
    const mockFetch = (async () =>
      new Response(
        [
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:4',
          '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
          '#EXT-X-MAP:URI="init.mp4"',
          '#EXTINF:4.0,',
          'seg0.m4s',
          '#EXT-X-ENDLIST',
        ].join('\n'),
        { status: 200 },
      )) as typeof fetch;

    const store = new MemoryOpfsStore();
    await expect(
      downloadBrowserHls(
        {
          taskId: 'task_bad_map',
          runId: 'run_1',
          url: 'https://cdn.example.com/bad-map.m3u8',
          options: { segmentConcurrency: 2, maxRetries: 0, retryBaseMs: 10 },
        },
        new AbortController().signal,
        {},
        { fetchFn: mockFetch, store },
      ),
    ).rejects.toMatchObject({ code: 'BAD_PLAYLIST' });
  });

  it('rejects DRM (SAMPLE-AES), split-audio master, and live playlists with clear codes', async () => {
    const store = new MemoryOpfsStore();

    const drmFetch = (async () =>
      new Response(
        ['#EXTM3U', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"', '#EXTINF:4.0,', 'seg0.ts', '#EXT-X-ENDLIST'].join(
          '\n',
        ),
        { status: 200 },
      )) as typeof fetch;

    await expect(
      downloadBrowserHls(
        {
          taskId: 't_drm',
          runId: 'r1',
          url: 'https://cdn.example.com/drm.m3u8',
          options: { segmentConcurrency: 2, maxRetries: 0, retryBaseMs: 10 },
        },
        new AbortController().signal,
        {},
        { fetchFn: drmFetch, store },
      ),
    ).rejects.toMatchObject({ code: 'DRM' });

    const splitFetch = (async () =>
      new Response(
        [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="aud"',
          'video.m3u8',
        ].join('\n'),
        { status: 200 },
      )) as typeof fetch;

    await expect(
      downloadBrowserHls(
        {
          taskId: 't_split',
          runId: 'r1',
          url: 'https://cdn.example.com/split.m3u8',
          options: { segmentConcurrency: 2, maxRetries: 0, retryBaseMs: 10 },
        },
        new AbortController().signal,
        {},
        { fetchFn: splitFetch, store },
      ),
    ).rejects.toMatchObject({ code: 'SPLIT_AUDIO_REQUIRES_COMPANION' });

    const liveFetch = (async () =>
      new Response(['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXTINF:4.0,', 'seg0.ts'].join('\n'), {
        status: 200,
      })) as typeof fetch;

    await expect(
      downloadBrowserHls(
        {
          taskId: 't_live',
          runId: 'r1',
          url: 'https://cdn.example.com/live.m3u8',
          options: { segmentConcurrency: 2, maxRetries: 0, retryBaseMs: 10 },
        },
        new AbortController().signal,
        {},
        { fetchFn: liveFetch, store },
      ),
    ).rejects.toMatchObject({ code: 'LIVE_REQUIRES_COMPANION' });
  });

  it('enforces bounded manifest size and storage quota checks', async () => {
    const store = new MemoryOpfsStore();
    store.quotaError = true;

    await expect(
      downloadBrowserHls(
        {
          taskId: 't_quota',
          runId: 'r1',
          url: 'https://cdn.example.com/vod.m3u8',
          options: { segmentConcurrency: 2, maxRetries: 0, retryBaseMs: 10 },
        },
        new AbortController().signal,
        {},
        { fetchFn: vi.fn() as unknown as typeof fetch, store },
      ),
    ).rejects.toBeInstanceOf(DiskSpaceError);

    store.quotaError = false;
    const oversizedFetch = (async () =>
      new Response('#EXTM3U\n' + 'x'.repeat(2048), {
        status: 200,
        headers: { 'content-length': '2056' },
      })) as typeof fetch;

    await expect(
      downloadBrowserHls(
        {
          taskId: 't_big',
          runId: 'r1',
          url: 'https://cdn.example.com/big.m3u8',
          options: { segmentConcurrency: 2, maxRetries: 0, retryBaseMs: 10 },
        },
        new AbortController().signal,
        {},
        { fetchFn: oversizedFetch, store, maxManifestBytes: 256 },
      ),
    ).rejects.toMatchObject({ code: 'BAD_PLAYLIST' });
  });

  it('aborts in-flight fetches and removes OPFS scratch file on cancellation', async () => {
    const controller = new AbortController();
    const store = new MemoryOpfsStore();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('.m3u8')) {
        return new Response(
          ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXTINF:4.0,', 'seg0.ts', '#EXT-X-ENDLIST'].join('\n'),
          { status: 200 },
        );
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        controller.abort();
      });
    }) as typeof fetch;

    await expect(
      downloadBrowserHls(
        {
          taskId: 't_cancel',
          runId: 'r_cancel',
          url: 'https://cdn.example.com/vod.m3u8',
          options: { segmentConcurrency: 1, maxRetries: 0, retryBaseMs: 10 },
        },
        controller.signal,
        {},
        { fetchFn: mockFetch, store },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(store.files.size).toBe(0);
    expect(store.removed).toContain('t_cancel_r_cancel.ts');
  });

  it('sanitizes signed query parameters out of low-level network error messages', async () => {
    const store = new MemoryOpfsStore();
    const mockFetch = (async () => {
      throw new Error('Failed to fetch https://cdn.example.com/seg0.ts?token=supersecret&sig=12345');
    }) as typeof fetch;

    let caught: unknown;
    try {
      await downloadBrowserHls(
        {
          taskId: 't_redact',
          runId: 'r1',
          url: 'https://cdn.example.com/vod.m3u8?token=supersecret',
          options: { segmentConcurrency: 1, maxRetries: 0, retryBaseMs: 10 },
        },
        new AbortController().signal,
        {},
        { fetchFn: mockFetch, store },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BrowserHlsError);
    expect((caught as Error).message).not.toContain('supersecret');
    expect((caught as Error).message).not.toContain('sig=12345');
  });

  it('prunes orphaned OPFS scratch files while preserving active ones', async () => {
    const removedEntries: string[] = [];
    const fakeDir = {
      async *keys() {
        yield 'orphan_1.ts';
        yield 'active_1.mp4';
        yield 'orphan_2.ts';
      },
      async removeEntry(name: string) {
        removedEntries.push(name);
      },
    };
    const fakeRoot = {
      async getDirectoryHandle() {
        return fakeDir;
      },
    };

    const count = await pruneOrphanedOpfsScratch(new Set(['active_1.mp4']), {
      getDirectory: async () => fakeRoot as unknown as FileSystemDirectoryHandle,
    });

    expect(count).toBe(2);
    expect(removedEntries).toEqual(['orphan_1.ts', 'orphan_2.ts']);
  });
});
