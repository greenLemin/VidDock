import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Agent } from 'undici';
import { backoffDelay, isHttpUrl, isPrivateOrLocalHostname, isRetryableStatus, parseRetryAfter } from '@viddock/shared';
import type { DownloadOptions, RequestHeaders } from '@viddock/shared';

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly code: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export class AbortedError extends Error {
  constructor(readonly reason: string) {
    super(`Aborted: ${reason}`);
  }
}

export interface RangeSpec {
  offset: number;
  length: number;
}

export interface FetchTarget {
  url: string;
  range?: RangeSpec;
}

export type DnsLookupFn = (hostname: string, options: { all: true; verbatim: true }) => Promise<dns.LookupAddress[]>;

export interface HttpClientOptions {
  /** Origin that may receive the deprecated `headers.cookie` value (normally the primary track). */
  legacyCookieOrigin?: string;
  /**
   * The job's primary manifest URL. Its origin decides whether private/loopback targets are allowed:
   * self-hosted media (primary URL already local) keeps working, while a public manifest cannot make
   * the host fetch a private child or redirect into the LAN (`PRIVATE_ADDRESS_BLOCKED`).
   * When omitted, private targets are allowed for backwards compatibility with direct client use.
   */
  primaryUrl?: string;
  /** Per-attempt timeout for manifests, keys and buffers. A hung socket must not wedge a job. */
  requestTimeoutMs?: number;
  /** Idle threshold for streaming media downloads: a download is only aborted when no bytes arrive for this long. */
  downloadTimeoutMs?: number;
  /** Optional DNS lookup implementation used by the DNS-pinning dispatcher (defaults to `node:dns`). */
  dnsLookup?: DnsLookupFn;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** Large direct downloads may legitimately take hours; only a stalled connection is aborted. */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;

export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new AbortedError(String(signal.reason ?? 'aborted')));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortedError(String(signal.reason ?? 'aborted')));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

function normalizeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function safeHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function defaultDnsLookup(hostname: string, options: { all: true; verbatim: true }): Promise<dns.LookupAddress[]> {
  return dns.promises.lookup(hostname, options);
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

/**
 * Custom `connect.lookup` hook for `undici.Agent` that resolves all A/AAAA records once, rejects
 * any private/reserved address with non-retryable `PRIVATE_ADDRESS_BLOCKED`, and returns the
 * validated IP directly to the socket to prevent DNS rebinding between check and connect.
 */
export function createPinnedLookup(
  dnsLookup: DnsLookupFn = defaultDnsLookup,
  isBlocked: (host: string) => boolean = isPrivateOrLocalHostname,
) {
  return (hostname: string, options: dns.LookupOptions | number | LookupCallback, callback?: LookupCallback): void => {
    let opts: dns.LookupOptions;
    let cb: LookupCallback;
    if (typeof options === 'function') {
      opts = {};
      cb = options;
    } else if (typeof options === 'number') {
      opts = { family: options };
      cb = callback!;
    } else {
      opts = options ?? {};
      cb = callback!;
    }

    if (isBlocked(hostname)) {
      cb(
        new HttpError(
          `Blocked request to a private/loopback address (${hostname}); the manifest origin is public`,
          undefined,
          'PRIVATE_ADDRESS_BLOCKED',
          false,
        ) as NodeJS.ErrnoException,
        opts.all ? [] : '',
      );
      return;
    }

    dnsLookup(hostname, { all: true, verbatim: true })
      .then((records) => {
        if (!Array.isArray(records) || records.length === 0) {
          const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as NodeJS.ErrnoException;
          err.code = 'ENOTFOUND';
          cb(err, opts.all ? [] : '');
          return;
        }
        for (const record of records) {
          if (isBlocked(record.address)) {
            cb(
              new HttpError(
                `Blocked request to a private/loopback address (${hostname} -> ${record.address}); the manifest origin is public`,
                undefined,
                'PRIVATE_ADDRESS_BLOCKED',
                false,
              ) as NodeJS.ErrnoException,
              opts.all ? [] : '',
            );
            return;
          }
        }
        const family = opts.family === 4 || opts.family === 6 ? opts.family : undefined;
        const filtered = family ? records.filter((r) => r.family === family) : records;
        if (filtered.length === 0) {
          const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as NodeJS.ErrnoException;
          err.code = 'ENOTFOUND';
          cb(err, opts.all ? [] : '');
          return;
        }
        if (opts.all) {
          cb(null, filtered);
        } else {
          cb(null, filtered[0]!.address, filtered[0]!.family);
        }
      })
      .catch((err: unknown) => {
        cb(err as NodeJS.ErrnoException, opts.all ? [] : '');
      });
  };
}

/**
 * Apply `strict-origin-when-cross-origin` to a `Referer` header value:
 * - same-origin: full URL with credentials and fragment stripped
 * - cross-origin HTTPS -> HTTP downgrade: omitted (`undefined`)
 * - other cross-origin: origin only (`https://example.com/`)
 */
export function formatReferer(rawReferer: string | undefined, targetUrl: string): string | undefined {
  if (!rawReferer) return undefined;
  let ref: URL;
  let target: URL;
  try {
    ref = new URL(rawReferer);
    target = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (ref.protocol !== 'http:' && ref.protocol !== 'https:') return undefined;
  ref.username = '';
  ref.password = '';
  ref.hash = '';
  if (ref.origin.toLowerCase() === target.origin.toLowerCase()) {
    return ref.toString();
  }
  if (ref.protocol === 'https:' && target.protocol !== 'https:') {
    return undefined;
  }
  return `${ref.origin}/`;
}

function findHttpError(e: unknown): HttpError | undefined {
  let cur: unknown = e;
  for (let depth = 0; depth < 6 && cur != null; depth++) {
    if (cur instanceof HttpError) return cur;
    cur = typeof cur === 'object' ? (cur as { cause?: unknown }).cause : undefined;
  }
  return undefined;
}

interface RequestContext {
  signal: AbortSignal;
  jobSignal: AbortSignal;
  timedOut: () => boolean;
  timeoutMs: number;
  /** True when `timeoutMs` is an inactivity threshold rather than an absolute deadline. */
  idle: boolean;
  /** Reset the inactivity timer (no-op for absolute request deadlines). */
  touch: () => void;
  /** Remove timers/listeners once the attempt finishes, however it finishes. */
  dispose: () => void;
}

interface FileMeta {
  /** Final size of a completed file. */
  size?: number;
  /** Original request URL, so a stale cache entry cannot be reused for different media. */
  url?: string;
  /** Total size of the full resource for a resumable partial file. */
  totalBytes?: number;
  /** Partial-file size when the sidecar was written. */
  sizeAtStart?: number;
  transform?: boolean;
  etag?: string;
  lastModified?: string;
}

export interface ContentRange {
  start: number;
  end: number;
  total?: number;
}

export function parseContentRange(value: string | null | undefined): ContentRange | undefined {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((value ?? '').trim());
  if (!m) return undefined;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === '*' ? undefined : Number(m[3]),
  };
}

async function readMeta(file: string): Promise<FileMeta | undefined> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8')) as FileMeta;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function writeMeta(file: string, meta: FileMeta): Promise<void> {
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify(meta), { mode: 0o600 });
  } catch {
    /* best-effort integrity sidecar; cache entries without one are re-downloaded */
  }
}

async function removeFiles(...files: string[]): Promise<void> {
  for (const file of files) {
    try {
      await fs.promises.rm(file, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Return the size of a completed cached download only when its sidecar proves the file is intact
 * for this URL. Anything unverifiable is removed so callers re-download instead of trusting it.
 */
export async function verifiedDownloadedSize(dest: string, url: string): Promise<number | undefined> {
  let size: number;
  try {
    size = (await fs.promises.stat(dest)).size;
  } catch {
    return undefined;
  }
  const meta = await readMeta(`${dest}.meta`);
  if (size <= 0 || !meta || meta.size !== size || meta.url !== url) {
    await removeFiles(dest, `${dest}.meta`);
    return undefined;
  }
  return size;
}

async function resumablePart(
  part: string,
  metaFile: string,
  url: string,
): Promise<{ offset: number; meta?: FileMeta }> {
  let size: number;
  try {
    size = (await fs.promises.stat(part)).size;
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') {
      await removeFiles(metaFile);
    } else {
      await removeFiles(part, metaFile);
    }
    return { offset: 0 };
  }
  const meta = await readMeta(metaFile);
  const valid =
    size > 0 &&
    !!meta &&
    meta.url === url &&
    meta.transform !== true &&
    (meta.totalBytes === undefined || (Number.isFinite(meta.totalBytes) && size <= meta.totalBytes)) &&
    (meta.sizeAtStart === undefined || size >= meta.sizeAtStart);
  if (!valid) {
    await removeFiles(part, metaFile);
    return { offset: 0 };
  }
  return { offset: size, meta };
}

/**
 * HTTP client that applies the request context (cookies, referer, user agent) safely:
 * a Cookie header is only ever sent to an exact origin the extension explicitly supplied, and is
 * re-evaluated on every redirect hop.
 */
export class HttpClient {
  private readonly cookiesByOrigin = new Map<string, string>();
  private readonly requestTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly privateAddressesAllowed: boolean;
  private readonly dnsLookup: DnsLookupFn;
  private dispatcher?: Agent;

  constructor(
    private readonly headers: RequestHeaders,
    readonly options: DownloadOptions,
    clientOptions: HttpClientOptions = {},
  ) {
    this.requestTimeoutMs = Math.max(1, Math.floor(clientOptions.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    this.downloadTimeoutMs = Math.max(1, Math.floor(clientOptions.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS));
    this.dnsLookup = clientOptions.dnsLookup ?? defaultDnsLookup;
    const primaryHost = clientOptions.primaryUrl ? safeHostname(clientOptions.primaryUrl) : undefined;
    // No primary URL supplied -> legacy/direct client behavior (private targets allowed). The job
    // pipeline always supplies one, which is where the SSRF/CSRF-safety property matters.
    this.privateAddressesAllowed =
      clientOptions.primaryUrl === undefined
        ? true
        : primaryHost !== undefined && isPrivateOrLocalHostname(primaryHost);
    // Legacy single-cookie requests are scoped to the primary track origin only.
    if (headers.cookie && clientOptions.legacyCookieOrigin) {
      const origin = normalizeOrigin(clientOptions.legacyCookieOrigin);
      if (origin) this.cookiesByOrigin.set(origin, headers.cookie);
    }
    // Explicit per-origin cookies win over the legacy value.
    for (const [origin, cookie] of Object.entries(headers.cookies ?? {})) {
      const key = normalizeOrigin(origin);
      if (key && cookie) this.cookiesByOrigin.set(key, cookie);
    }
  }

  private getDispatcher(): Agent | undefined {
    if (this.privateAddressesAllowed) return undefined;
    if (!this.dispatcher) {
      this.dispatcher = new Agent({
        connect: {
          lookup: createPinnedLookup(this.dnsLookup) as never,
        },
      });
    }
    return this.dispatcher;
  }

  /** Close the DNS-pinning `undici` Agent so idle sockets do not keep the process alive. */
  async close(): Promise<void> {
    const dispatcher = this.dispatcher;
    this.dispatcher = undefined;
    if (dispatcher) {
      await dispatcher.close();
    }
  }

  private assertHttpUrl(url: string): void {
    if (!isHttpUrl(url)) {
      throw new HttpError('Only http and https URLs are supported', undefined, 'BAD_URL', false);
    }
  }

  /** SEC-D2: a public-manifest job must not be turned into a LAN/loopback request engine. */
  private assertAddressAllowed(url: string): void {
    if (this.privateAddressesAllowed) return;
    const host = safeHostname(url);
    if (host && isPrivateOrLocalHostname(host)) {
      throw new HttpError(
        `Blocked request to a private/loopback address (${host}); the manifest origin is public`,
        undefined,
        'PRIVATE_ADDRESS_BLOCKED',
        false,
      );
    }
  }

  private buildHeaders(url: string, range?: RangeSpec, rangeFrom?: number, ifRange?: string): Record<string, string> {
    const h: Record<string, string> = { accept: '*/*', 'accept-encoding': 'identity' };
    if (this.headers.userAgent) h['user-agent'] = this.headers.userAgent;
    const referer = formatReferer(this.headers.referer, url);
    if (referer) h.referer = referer;
    const origin = normalizeOrigin(url);
    const cookie = origin ? this.cookiesByOrigin.get(origin) : undefined;
    if (cookie) h.cookie = cookie;
    if (range) h.range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    else if (rangeFrom && rangeFrom > 0) h.range = `bytes=${rangeFrom}-`;
    if (ifRange && rangeFrom && rangeFrom > 0) h['if-range'] = ifRange;
    return h;
  }

  private requestContext(jobSignal: AbortSignal, timeoutMs = this.requestTimeoutMs): RequestContext {
    const timeout = AbortSignal.timeout(timeoutMs);
    return {
      signal: AbortSignal.any([jobSignal, timeout]),
      jobSignal,
      timedOut: () => timeout.aborted && !jobSignal.aborted,
      timeoutMs,
      idle: false,
      touch: () => {},
      dispose: () => {},
    };
  }

  /**
   * Streaming context: `downloadTimeoutMs` is an inactivity threshold, reset on every received
   * chunk, so a slow-but-progressing multi-hour download is never killed by an absolute deadline.
   */
  private downloadContext(jobSignal: AbortSignal): RequestContext {
    const controller = new AbortController();
    let idleTimedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const onJobAbort = () => {
      if (!controller.signal.aborted) controller.abort(jobSignal.reason ?? 'aborted');
    };
    if (jobSignal.aborted) onJobAbort();
    else jobSignal.addEventListener('abort', onJobAbort, { once: true });

    const clear = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const arm = () => {
      clear();
      if (jobSignal.aborted || controller.signal.aborted) return;
      timer = setTimeout(() => {
        idleTimedOut = true;
        controller.abort('idle timeout');
      }, this.downloadTimeoutMs);
      timer.unref?.();
    };
    const touch = () => {
      if (!idleTimedOut && !controller.signal.aborted) arm();
    };
    const dispose = () => {
      clear();
      jobSignal.removeEventListener('abort', onJobAbort);
    };
    arm();

    return {
      signal: controller.signal,
      jobSignal,
      timedOut: () => idleTimedOut && !jobSignal.aborted,
      timeoutMs: this.downloadTimeoutMs,
      idle: true,
      touch,
      dispose,
    };
  }

  private transferFailure(e: unknown, ctx: RequestContext): Error {
    if (ctx.jobSignal.aborted) return new AbortedError(String(ctx.jobSignal.reason ?? 'aborted'));
    const httpErr = findHttpError(e);
    if (httpErr) return httpErr;
    if (e instanceof AbortedError) return e;
    if (ctx.timedOut())
      return new HttpError(
        `${ctx.idle ? 'Network idle timeout' : 'Network timeout'} after ${ctx.timeoutMs}ms`,
        undefined,
        'NETWORK',
        true,
      );
    const code = (e as { code?: string }).code;
    if (code === 'ENOSPC') return new HttpError('Disk is full', undefined, 'DISK_FULL', false);
    const cause = (e as { cause?: { code?: string } }).cause;
    return new HttpError(`Network error: ${code ?? cause?.code ?? (e as Error).message}`, undefined, 'NETWORK', true);
  }

  /** One request with manual, credential-safe redirect handling. */
  private async request(
    target: FetchTarget,
    ctx: RequestContext,
    rangeFrom?: number,
    ifRange?: string,
  ): Promise<{ res: Response; finalUrl: string }> {
    let url = target.url;
    for (let hop = 0; hop < 6; hop++) {
      // Checked for the initial request (hop 0) and for every redirect hop before any bytes are fetched.
      this.assertHttpUrl(url);
      this.assertAddressAllowed(url);
      let res: Response;
      try {
        const dispatcher = this.getDispatcher();
        const init: RequestInit & { dispatcher?: Agent } = {
          method: 'GET',
          headers: this.buildHeaders(url, target.range, rangeFrom, ifRange),
          redirect: 'manual',
          signal: ctx.signal,
        };
        if (dispatcher) init.dispatcher = dispatcher;
        res = await fetch(url, init);
      } catch (e) {
        if (ctx.jobSignal.aborted) throw new AbortedError(String(ctx.jobSignal.reason ?? 'aborted'));
        const httpErr = findHttpError(e);
        if (httpErr) throw httpErr;
        if (ctx.timedOut())
          throw new HttpError(
            `${ctx.idle ? 'Network idle timeout' : 'Network timeout'} after ${ctx.timeoutMs}ms`,
            undefined,
            'NETWORK',
            true,
          );
        const cause = (e as { cause?: { code?: string } }).cause;
        throw new HttpError(`Network error: ${cause?.code ?? (e as Error).message}`, undefined, 'NETWORK', true);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        const next = new URL(res.headers.get('location') as string, url).toString();
        if (!/^https?:/i.test(next))
          throw new HttpError('Redirect to non-http URL blocked', res.status, 'BAD_REDIRECT', false);
        await res.body?.cancel();
        url = next;
        continue;
      }
      return { res, finalUrl: url };
    }
    throw new HttpError('Too many redirects', undefined, 'REDIRECTS', false);
  }

  private async withRetry<T>(
    signal: AbortSignal,
    fn: (attempt: number) => Promise<T>,
    onRetry?: (attempt: number, err: HttpError, delay: number) => void,
  ): Promise<T> {
    const { maxRetries, retryBaseMs } = this.options;
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn(attempt);
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        const err =
          e instanceof HttpError
            ? e
            : new HttpError(
                (e as Error).message,
                undefined,
                classifyFsError(e),
                (e as { code?: string }).code === 'ECONNRESET',
              );
        if (!err.retryable || attempt >= maxRetries) throw err;
        const delay = err.retryAfterMs ?? backoffDelay(attempt, retryBaseMs);
        onRetry?.(attempt, err, delay);
        await sleep(delay, signal);
      }
    }
  }

  private statusError(res: Response, what: string): HttpError {
    const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
    return new HttpError(
      `${what}: HTTP ${res.status}`,
      res.status,
      `HTTP_${res.status}`,
      isRetryableStatus(res.status),
      retryAfter,
    );
  }

  /** Read a small response body without buffering past `maxBytes`. */
  private async readCapped(res: Response, ctx: RequestContext, maxBytes: number, what: string): Promise<Buffer> {
    if (!res.body) return Buffer.alloc(0);
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body.cancel().catch(() => {});
      throw new HttpError(`${what} too large`, undefined, 'TOO_LARGE', false);
    }
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new HttpError(`${what} too large`, undefined, 'TOO_LARGE', false);
        }
        chunks.push(Buffer.from(value));
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw this.transferFailure(e, ctx);
    }
    return Buffer.concat(chunks, total);
  }

  async getText(
    url: string,
    signal: AbortSignal,
    maxBytes = 20 * 1024 * 1024,
  ): Promise<{ text: string; finalUrl: string }> {
    return this.withRetry(signal, async () => {
      const ctx = this.requestContext(signal);
      const { res, finalUrl } = await this.request({ url }, ctx);
      if (!res.ok) {
        await res.body?.cancel();
        throw this.statusError(res, 'Manifest request failed');
      }
      const buf = await this.readCapped(res, ctx, maxBytes, 'Manifest');
      return { text: buf.toString('utf8'), finalUrl };
    });
  }

  async getBuffer(
    target: FetchTarget,
    signal: AbortSignal,
    onBytes?: (n: number) => void,
    maxBytes = 20 * 1024 * 1024,
  ): Promise<Buffer> {
    return this.withRetry(signal, async () => {
      const ctx = this.requestContext(signal);
      const { res } = await this.request(target, ctx);
      if (!res.ok) {
        await res.body?.cancel();
        throw this.statusError(res, 'Request failed');
      }
      const buf = await this.readCapped(res, ctx, maxBytes, 'Response');
      onBytes?.(buf.length);
      return buf;
    });
  }

  /**
   * Stream a resource into `dest` (atomically, via dest + ".part"). A pre-existing `.part` is only
   * resumed when its sidecar validates the URL and size; a corrupt/stale part is discarded.
   */
  async downloadToFile(
    target: FetchTarget,
    dest: string,
    signal: AbortSignal,
    opts: {
      resume?: boolean;
      onBytes?: (n: number) => void;
      onTotal?: (total: number) => void;
      transform?: (b: Buffer) => Buffer;
    } = {},
  ): Promise<number> {
    const cached = await verifiedDownloadedSize(dest, target.url);
    if (cached !== undefined) return cached;

    const part = `${dest}.part`;
    const partMeta = `${part}.meta`;
    const destMeta = `${dest}.meta`;
    let counted = 0;
    const add = (n: number) => {
      counted += n;
      opts.onBytes?.(n);
    };

    return this.withRetry(signal, async () => {
      if (counted !== 0) add(-counted); // roll back what the failed attempt reported
      // A changed remote object (ETag/total size) invalidates the partial file; retry from byte 0
      // within this attempt so correctness never depends on the caller's retry budget.
      for (let restart = 0; ; restart++) {
        let offset = 0;
        let resumeMeta: FileMeta | undefined;
        if (opts.resume && !target.range && !opts.transform) {
          const resumed = await resumablePart(part, partMeta, target.url);
          offset = resumed.offset;
          resumeMeta = resumed.meta;
        } else {
          await removeFiles(part, partMeta);
        }
        await removeFiles(dest, destMeta);

        const ctx = this.downloadContext(signal);
        try {
          const ifRange = offset > 0 ? (resumeMeta?.etag ?? resumeMeta?.lastModified) : undefined;
          const { res } = await this.request(target, ctx, offset, ifRange);
          if (!res.ok) {
            await res.body?.cancel();
            if (res.status === 416 && offset > 0) {
              // Range not satisfiable: the partial file is stale or already complete.
              await removeFiles(part, partMeta);
              if (restart < 2) continue;
              throw new HttpError('Resume rejected; restarting', 416, 'HTTP_416', true, 0);
            }
            if (res.status === 404) {
              const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
              throw new HttpError('Download failed: HTTP 404', 404, 'HTTP_404', true, retryAfter);
            }
            throw this.statusError(res, 'Download failed');
          }

          const contentRange = parseContentRange(res.headers.get('content-range'));
          const responseEtag = res.headers.get('etag') ?? undefined;
          const responseLastModified = res.headers.get('last-modified') ?? undefined;
          if (target.range) {
            if (res.status !== 206 || !contentRange) {
              await res.body?.cancel();
              throw new HttpError('Server did not honor the requested byte range', res.status, 'BAD_RANGE', false);
            }
            if (
              contentRange.start !== target.range.offset ||
              contentRange.end - contentRange.start + 1 !== target.range.length
            ) {
              await res.body?.cancel();
              throw new HttpError(
                `Server returned an unexpected byte range (${contentRange.start}-${contentRange.end})`,
                res.status,
                'BAD_RANGE',
                false,
              );
            }
          }

          let append = false;
          if (offset > 0) {
            if (res.status === 206) {
              if (!contentRange) {
                await res.body?.cancel();
                await removeFiles(part, partMeta);
                throw new HttpError('Resume response has no Content-Range', res.status, 'BAD_RANGE', false);
              }
              if (contentRange.start !== offset) {
                await res.body?.cancel();
                await removeFiles(part, partMeta);
                throw new HttpError(
                  `Resume range mismatch (server returned ${contentRange.start}, expected ${offset})`,
                  res.status,
                  'BAD_RANGE',
                  true,
                  0,
                );
              }
              const changedTotal = resumeMeta?.totalBytes !== undefined && contentRange.total !== resumeMeta.totalBytes;
              const changedEtag = !!resumeMeta?.etag && !!responseEtag && resumeMeta.etag !== responseEtag;
              const changedLastModified =
                !resumeMeta?.etag &&
                !!resumeMeta?.lastModified &&
                !!responseLastModified &&
                resumeMeta.lastModified !== responseLastModified;
              if (changedTotal || changedEtag || changedLastModified) {
                await res.body?.cancel();
                await removeFiles(part, partMeta);
                if (restart < 2) continue;
                throw new HttpError(
                  'Remote content changed while resuming; restarting',
                  res.status,
                  'CONTENT_CHANGED',
                  true,
                  0,
                );
              }
              append = true;
            } else if (res.status === 200) {
              offset = 0; // server ignored Range (or If-Range failed): rewrite from scratch
              resumeMeta = undefined;
              await removeFiles(partMeta);
            } else {
              await res.body?.cancel();
              await removeFiles(part, partMeta);
              throw new HttpError(`Unexpected resume status ${res.status}`, res.status, 'BAD_RANGE', true, 0);
            }
          } else if (res.status === 206) {
            if (!contentRange) {
              await res.body?.cancel();
              throw new HttpError('Partial response has no Content-Range', res.status, 'BAD_RANGE', false);
            }
            const complete =
              contentRange.start === 0 &&
              contentRange.total !== undefined &&
              contentRange.end + 1 === contentRange.total;
            if (!complete) {
              await res.body?.cancel();
              throw new HttpError(
                'Server returned a partial response for a full download',
                res.status,
                'BAD_RANGE',
                true,
              );
            }
          }

          const lenHeader = res.headers.get('content-length');
          const len = lenHeader === null ? NaN : Number(lenHeader);
          let expected: number | undefined;
          if (target.range && contentRange) {
            expected = contentRange.end - contentRange.start + 1;
          } else if (append) {
            expected = contentRange?.total ?? (Number.isFinite(len) ? len + offset : undefined);
          } else {
            expected = Number.isFinite(len) ? len : contentRange?.total;
          }
          if (expected !== undefined) opts.onTotal?.(expected);
          if (append) add(offset);
          if (!res.body) throw new HttpError('Empty response body', res.status, 'EMPTY', true);
          if (append && expected !== undefined && offset > expected) {
            await res.body.cancel();
            await removeFiles(part, partMeta);
            throw new HttpError('Resume offset exceeds the resource size', res.status, 'TRUNCATED', true, 0);
          }

          await writeMeta(partMeta, {
            url: target.url,
            transform: opts.transform !== undefined,
            sizeAtStart: offset,
            totalBytes:
              append || !target.range
                ? (contentRange?.total ?? (Number.isFinite(len) ? len + offset : undefined))
                : undefined,
            etag: responseEtag,
            lastModified: responseLastModified,
          });

          const counter = new Transform({
            transform(chunk: Buffer, _enc, cb) {
              ctx.touch();
              add(chunk.length);
              cb(null, chunk);
            },
          });
          const out = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
          try {
            await pipeline(Readable.fromWeb(res.body as never), counter, out, { signal: ctx.signal });
          } catch (e) {
            const failure = this.transferFailure(e, ctx);
            if (failure instanceof HttpError && failure.code === 'DISK_FULL') await removeFiles(part, partMeta);
            throw failure;
          }

          const size = (await fs.promises.stat(part)).size;
          if (expected !== undefined && size !== expected) {
            if (!append) await removeFiles(part, partMeta);
            throw new HttpError(`Incomplete response (${size}/${expected} bytes)`, undefined, 'TRUNCATED', true);
          }
          if (opts.transform) {
            const transformed = opts.transform(await fs.promises.readFile(part));
            await fs.promises.writeFile(part, transformed);
          }
          await removeFiles(partMeta);
          await fs.promises.rename(part, dest);
          const finalSize = (await fs.promises.stat(dest)).size;
          await writeMeta(destMeta, {
            size: finalSize,
            url: target.url,
            etag: responseEtag,
            lastModified: responseLastModified,
          });
          return finalSize;
        } finally {
          ctx.dispose();
        }
      }
    });
  }
}

function classifyFsError(e: unknown): string {
  const code = (e as { code?: string }).code;
  if (code === 'ENOSPC') return 'DISK_FULL';
  if (code === 'EACCES' || code === 'EPERM') return 'PATH_ERROR';
  return code ?? 'ERROR';
}
