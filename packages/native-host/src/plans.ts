import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { areCodecsCompatible, isAudioUrlOrMime, parseHls, parseMpd, pickQuality, sortQualities } from '@viddock/shared';
import type {
  DashPeriod,
  DashRepresentation,
  HlsKey,
  HlsMaster,
  HlsMedia,
  HlsVariant,
  NativeTrack,
} from '@viddock/shared';
import { HttpClient, HttpError } from './http.ts';
import type { RangeSpec } from './http.ts';

export class UserFacingError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export interface Part {
  url: string;
  range?: RangeSpec;
  dest: string;
  key?: { url: string; iv?: Buffer; seq: number };
  /** Large single-file part: resume with Range after interruption. */
  resume?: boolean;
  isInit?: boolean;
}

export interface StreamPlan {
  id: string;
  kind: 'video' | 'audio' | 'muxed';
  /** Final assembled file for this stream. */
  file: string;
  parts: Part[];
  /** When true, parts[0].dest is already the assembled file. */
  direct?: boolean;
  durationSec?: number;
  label?: string;
  isLive?: boolean;
  pollUrl?: string;
  targetDuration?: number;
  type?: 'hls' | 'dash';
  dashRepId?: string;
  /** Last HLS `EXT-X-MAP` identity seen while planning; lets the live poller detect map rotation. */
  lastMapKey?: string;
}

export interface TrackPlan {
  label?: string;
  streams: StreamPlan[];
  durationSec?: number;
  /** True for a plain-file track whose original container can be kept as-is. */
  originalExt?: string;
}

export interface PlanContext {
  client: HttpClient;
  workDir: string;
  signal: AbortSignal;
  trackIndex: number;
  /** When true, fall back to a muxed rendition for audio-only extraction if no separate audio track exists. */
  extractAudio?: boolean;
}

export const pad = (n: number) => String(n).padStart(6, '0');

export function hexIv(iv: string | undefined): Buffer | undefined {
  if (!iv) return undefined;
  const hex = iv.replace(/^0x/i, '').padStart(32, '0');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new UserFacingError('Invalid HLS key IV', 'BAD_PLAYLIST');
  return Buffer.from(hex, 'hex');
}

export function defaultIv(seq: number): Buffer {
  const b = Buffer.alloc(16);
  b.writeUInt32BE(Math.floor(seq / 2 ** 32) >>> 0, 8);
  b.writeUInt32BE(seq >>> 0, 12);
  return b;
}

function mediaTypeExt(url: string, fallback: string): string {
  const m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(new URL(url).pathname + '?');
  return m ? (m[1] as string).toLowerCase() : fallback;
}

/**
 * Build the decryption context for an encrypted HLS `EXT-X-MAP` initialization section.
 *
 * RFC 8216 §4.3.2.4: when the Media Initialization Section is encrypted with AES-128, the
 * EXT-X-KEY tag that applies MUST carry an explicit `IV` attribute (there is no media sequence
 * number to derive a default IV from for a standalone init section). Guessing one would decrypt to
 * garbage, so fail with a clear playlist error instead of silently corrupting the output.
 */
export function initPartKey(initKey: (HlsKey & { url?: string }) | undefined, seq: number): Part['key'] | undefined {
  if (!initKey || initKey.method !== 'AES-128' || !initKey.url) return undefined;
  if (!initKey.iv) {
    throw new UserFacingError(
      'AES-128 encrypted HLS initialization section (#EXT-X-MAP) requires an explicit EXT-X-KEY IV attribute',
      'BAD_PLAYLIST',
    );
  }
  return { url: initKey.url, iv: hexIv(initKey.iv), seq };
}

async function planHlsMedia(url: string, kind: StreamPlan['kind'], id: string, ctx: PlanContext): Promise<StreamPlan> {
  const { text, finalUrl } = await ctx.client.getText(url, ctx.signal);
  const pl = parseHls(text, finalUrl);
  if (pl.type !== 'media')
    throw new UserFacingError('Expected a media playlist but found a master playlist', 'BAD_PLAYLIST');
  assertDownloadableHls(pl);
  const dir = path.join(ctx.workDir, `t${ctx.trackIndex}`, id);
  await fs.promises.mkdir(dir, { recursive: true });
  const parts: Part[] = [];
  let lastMap = '';
  let idx = 0;
  let hasMap = false;
  for (const seg of pl.segments) {
    if (seg.map) {
      hasMap = true;
      const mk = `${seg.map.url}|${seg.map.byteRange?.offset ?? ''}`;
      if (mk !== lastMap) {
        lastMap = mk;
        // RFC 8216 §4.3.2.4: an EXT-X-KEY applies to an EXT-X-MAP initialization section only when
        // the key was active when the MAP was declared. Do NOT fall back to a later segment key: a
        // MAP that appears before the first EXT-X-KEY is unencrypted, and decrypting it would corrupt
        // the output.
        const initKey = seg.map.key;
        parts.push({
          url: seg.map.url,
          range: seg.map.byteRange,
          dest: path.join(dir, `${pad(idx++)}.seg`),
          isInit: true,
          key: initPartKey(initKey, seg.seq),
        });
      }
    }
    const encrypted = seg.key && seg.key.method === 'AES-128' && seg.key.url;
    parts.push({
      url: seg.url,
      range: seg.byteRange,
      dest: path.join(dir, `${pad(idx++)}.seg`),
      key: encrypted ? { url: seg.key?.url as string, iv: hexIv(seg.key?.iv), seq: seg.seq } : undefined,
    });
  }
  const firstUrl = pl.segments[0]?.url ?? '';
  const ext = hasMap ? 'mp4' : /\.(aac|mp3|m4a|ac3|eac3)(\?|$)/i.test(firstUrl) ? mediaTypeExt(firstUrl, 'aac') : 'ts';
  return {
    id,
    kind,
    file: path.join(dir, `stream.${ext}`),
    parts,
    durationSec: pl.totalDuration,
    isLive: pl.isLive,
    pollUrl: url,
    targetDuration: pl.targetDuration || 2,
    type: 'hls',
    lastMapKey: lastMap || undefined,
  };
}

export function assertDownloadableHls(pl: HlsMedia): void {
  if (pl.drm) throw new UserFacingError(`${pl.drm}. VidDock does not bypass DRM.`, 'DRM');
  if (pl.segments.length === 0) throw new UserFacingError('Playlist contains no segments', 'BAD_PLAYLIST');
}

function pickAudioRendition(pl: HlsMaster, variant?: HlsVariant): string | undefined {
  const withUri = pl.audio.filter((a) => a.uri);
  if (variant?.audioGroup) {
    const group = withUri.filter((a) => a.groupId === variant.audioGroup);
    const preferred = group.find((a) => a.isDefault) ?? group.find((a) => a.autoselect) ?? group[0];
    if (preferred?.uri) return preferred.uri;
  }
  return (withUri.find((a) => a.isDefault) ?? withUri.find((a) => a.autoselect) ?? withUri[0])?.uri;
}

/** Same URL means "auto-select"; only a genuinely different URL identifies a literal variant. */
function distinctUrl(candidate: string | undefined, base: string): string | undefined {
  return candidate && candidate !== base ? candidate : undefined;
}

async function planHls(track: Extract<NativeTrack, { type: 'hls' }>, ctx: PlanContext): Promise<TrackPlan> {
  const { text, finalUrl } = await ctx.client.getText(track.url, ctx.signal);
  const pl = parseHls(text, finalUrl);
  if (pl.type === 'media') {
    const isAudio =
      track.audioOnly === true || /audio|mic|sound/i.test(track.label || '') || isAudioUrlOrMime(undefined, track.url);
    const s = await planHlsMedia(track.url, isAudio ? 'audio' : 'muxed', isAudio ? 'audio' : 'main', ctx);
    s.label = track.label;
    return { label: track.label, streams: [s], durationSec: s.durationSec };
  }
  if (pl.drm) throw new UserFacingError(`${pl.drm}. VidDock does not bypass DRM.`, 'DRM');

  const variantUrl = distinctUrl(track.variantUrl, track.url);
  const audioUrl = distinctUrl(track.audioUrl, track.url);
  const requestedVariant = variantUrl ? pl.variants.find((v) => v.url === variantUrl) : undefined;

  if (track.audioOnly === true) {
    const renditionUrl = audioUrl ?? pickAudioRendition(pl, requestedVariant);
    if (renditionUrl) {
      const audioPlan = await planHlsMedia(renditionUrl, 'audio', 'audio', ctx);
      audioPlan.label = track.label || 'Audio';
      return { label: track.label, streams: [audioPlan], durationSec: audioPlan.durationSec };
    }
    // A master listing only audio renditions (no separate EXT-X-MEDIA audio) is still audio-only.
    const audioOnlyVariants = pl.variants.length > 0 && pl.variants.every((v) => !v.width && !v.height);
    if (audioOnlyVariants) {
      const variant =
        requestedVariant ??
        pickQuality(
          pl.variants.map((v) => ({ ...v })),
          'best',
        );
      if (!variant) throw new UserFacingError('Master playlist has no variants', 'BAD_PLAYLIST');
      const audioPlan = await planHlsMedia(variant.url, 'audio', 'audio', ctx);
      audioPlan.label = track.label || 'Audio';
      return { label: track.label, streams: [audioPlan], durationSec: audioPlan.durationSec };
    }
    if (ctx.extractAudio === true) {
      const variant =
        requestedVariant ??
        pickQuality(
          pl.variants.map((v) => ({ ...v })),
          'best',
        );
      if (!variant) throw new UserFacingError('Master playlist has no variants', 'BAD_PLAYLIST');
      const muxedPlan = await planHlsMedia(variant.url, 'muxed', 'main', ctx);
      muxedPlan.label = track.label || 'Audio';
      return { label: track.label, streams: [muxedPlan], durationSec: muxedPlan.durationSec };
    }
    throw new UserFacingError(
      'Audio-only download was requested, but this HLS master playlist has no separate audio rendition',
      'NO_AUDIO_RENDITION',
    );
  }

  let variant = requestedVariant;
  if (!variant) {
    if (variantUrl) {
      // Variant URL not listed (e.g. token changed): trust it but derive nothing.
      const s = await planHlsMedia(variantUrl, 'muxed', 'main', ctx);
      s.label = track.label;
      const streams = [s];
      const fallbackAudioUrl = audioUrl ?? pickAudioRendition(pl);
      if (fallbackAudioUrl) {
        const audioPlan = await planHlsMedia(fallbackAudioUrl, 'audio', 'audio', ctx);
        audioPlan.label = 'Audio';
        streams.push(audioPlan);
      }
      streams[0]!.kind = fallbackAudioUrl ? 'video' : 'muxed';
      return { label: track.label, streams, durationSec: s.durationSec };
    }
    variant = pickQuality(
      pl.variants.map((v) => ({ ...v })),
      'best',
    );
  }
  if (!variant) throw new UserFacingError('Master playlist has no variants', 'BAD_PLAYLIST');

  const selectedAudioUrl = audioUrl ?? pickAudioRendition(pl, variant);
  const video = await planHlsMedia(variant.url, selectedAudioUrl ? 'video' : 'muxed', 'main', ctx);
  video.label = track.label;
  const streams: StreamPlan[] = [video];
  if (selectedAudioUrl) {
    const audioPlan = await planHlsMedia(selectedAudioUrl, 'audio', 'audio', ctx);
    audioPlan.label = 'Audio';
    streams.push(audioPlan);
  }
  return { label: track.label, streams, durationSec: video.durationSec };
}

export function parseRange(r: string | undefined): RangeSpec | undefined {
  const m = /^(?:bytes=)?\s*(\d+)\s*-\s*(\d+)$/i.exec(r ?? '');
  if (!m) return undefined;
  const a = Number(m[1]);
  return { offset: a, length: Number(m[2]) - a + 1 };
}

const UNSUPPORTED_MULTIPERIOD = 'UNSUPPORTED_MULTIPERIOD';

function unsupportedMultiPeriod(message: string): never {
  throw new UserFacingError(message, UNSUPPORTED_MULTIPERIOD);
}

function initKey(rep: DashRepresentation): string | undefined {
  return rep.init ? `${rep.init}|${rep.initRange ?? ''}` : undefined;
}

function mimeFamily(mime: string | undefined): string | undefined {
  return mime?.split(';')[0]?.trim().toLowerCase();
}

/**
 * Raw concatenation of DASH periods is only safe when every period shares the same initialization
 * segment, codecs, container family and a contiguous presentation timeline. Anything else is
 * rejected instead of emitting a corrupt file.
 */
export function assertMultiPeriodJoinable(
  periods: DashPeriod[],
  reps: DashRepresentation[],
  kind: 'video' | 'audio',
): void {
  if (periods.length <= 1) return;
  if (reps.length !== periods.length) {
    unsupportedMultiPeriod(`Cannot join ${kind} periods: period coverage is incomplete`);
  }
  const firstInit = initKey(reps[0]!);
  if (!firstInit) {
    unsupportedMultiPeriod(`Multi-period ${kind} has no initialization segment; the periods cannot be joined safely`);
  }
  for (let i = 0; i < reps.length; i++) {
    const rep = reps[i]!;
    if (rep.singleFile) {
      unsupportedMultiPeriod(
        `Period ${i + 1} ${kind} is a separate whole-file representation; multi-period files cannot be joined safely`,
      );
    }
    if (initKey(rep) !== firstInit) {
      unsupportedMultiPeriod(
        `Period ${i + 1} ${kind} uses a different initialization segment than Period 1; joining would corrupt the output`,
      );
    }
  }
  for (let i = 1; i < reps.length; i++) {
    const prev = reps[i - 1]!;
    const cur = reps[i]!;
    if (!areCodecsCompatible(prev.codecs, cur.codecs)) {
      unsupportedMultiPeriod(
        `Period ${i + 1} ${kind} codec (${cur.codecs ?? 'unknown'}) is incompatible with Period ${i} (${prev.codecs ?? 'unknown'}); joining would corrupt the output`,
      );
    }
    const prevMime = mimeFamily(prev.mimeType);
    const curMime = mimeFamily(cur.mimeType);
    if (prevMime && curMime && prevMime !== curMime) {
      unsupportedMultiPeriod(
        `Period ${i + 1} ${kind} container (${curMime}) is incompatible with Period ${i} (${prevMime}); joining would corrupt the output`,
      );
    }

    const prevPeriod = periods[i - 1]!;
    const curPeriod = periods[i]!;
    const prevDuration = prevPeriod.durationSec || prev.timelineDurationSec || 0;
    const prevEnd = (prevPeriod.startSec ?? 0) + prevDuration;
    const curStart = curPeriod.startSec ?? prevEnd;
    const candidates =
      cur.timelineStartSec !== undefined ? [curStart + cur.timelineStartSec, cur.timelineStartSec] : [curStart];
    const tolerance = Math.max(0.5, Math.min(2, Math.max(prevDuration, 1) * 0.02));
    if (!candidates.some((c) => Number.isFinite(c) && Math.abs(c - prevEnd) <= tolerance)) {
      unsupportedMultiPeriod(
        `Period ${i + 1} ${kind} starts at ${candidates[0]!.toFixed(2)}s but Period ${i} ends at ${prevEnd.toFixed(2)}s; the timeline is not contiguous and cannot be joined safely`,
      );
    }
  }
}

async function dashStream(
  reps: DashRepresentation[],
  kind: 'video' | 'audio',
  id: string,
  ctx: PlanContext,
  label?: string,
  liveOpts?: { isLive?: boolean; pollUrl?: string; targetDuration?: number },
): Promise<StreamPlan> {
  const dir = path.join(ctx.workDir, `t${ctx.trackIndex}`, id);
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'stream.mp4');
  if (reps.length === 1 && reps[0]!.singleFile) {
    return {
      id,
      kind,
      file,
      direct: true,
      label,
      parts: [{ url: reps[0]!.singleFile, dest: file, resume: true, isInit: true }],
      isLive: liveOpts?.isLive,
      pollUrl: liveOpts?.pollUrl,
      targetDuration: liveOpts?.targetDuration,
      type: 'dash',
      dashRepId: reps[0]!.id,
    };
  }
  const parts: Part[] = [];
  let idx = 0;
  let lastInitKey = '';

  for (const rep of reps) {
    if (rep.init) {
      const initKey = `${rep.init}|${rep.initRange ?? ''}`;
      if (initKey !== lastInitKey) {
        lastInitKey = initKey;
        parts.push({
          url: rep.init,
          range: parseRange(rep.initRange),
          dest: path.join(dir, `${pad(idx++)}.seg`),
          isInit: true,
        });
      }
    }
    for (const s of rep.segments) {
      parts.push({ url: s.url, range: parseRange(s.range), dest: path.join(dir, `${pad(idx++)}.seg`) });
    }
  }
  const totalSegments = reps.reduce((sum, r) => sum + r.segments.length, 0);
  if (totalSegments === 0 && !liveOpts?.isLive) {
    throw new UserFacingError(`Representation ${reps[0]?.id} has no segments`, 'BAD_MANIFEST');
  }
  const durationSec = reps.reduce((sum, r) => sum + r.segments.reduce((s, x) => s + x.duration, 0), 0);
  return {
    id,
    kind,
    file,
    label,
    parts,
    durationSec,
    isLive: liveOpts?.isLive,
    pollUrl: liveOpts?.pollUrl,
    targetDuration: liveOpts?.targetDuration,
    type: 'dash',
    dashRepId: reps[0]?.id,
  };
}

async function planDash(track: Extract<NativeTrack, { type: 'dash' }>, ctx: PlanContext): Promise<TrackPlan> {
  const { text, finalUrl } = await ctx.client.getText(track.url, ctx.signal);
  let mpd;
  try {
    mpd = parseMpd(text, finalUrl);
  } catch (e) {
    throw new UserFacingError((e as Error).message, 'BAD_MANIFEST');
  }
  if (mpd.drm) throw new UserFacingError(`${mpd.drm}. VidDock does not bypass DRM.`, 'DRM');
  if (mpd.periods.length === 0) throw new UserFacingError('Manifest contains no periods', 'BAD_MANIFEST');

  const p0Adaptations = mpd.periods[0]?.adaptations ?? [];
  const p0VideoReps = p0Adaptations.filter((a) => a.contentType === 'video').flatMap((a) => a.representations);
  const p0AudioReps = p0Adaptations.filter((a) => a.contentType === 'audio').flatMap((a) => a.representations);

  let p0Audio: DashRepresentation | undefined;
  if (track.audioRepId) {
    p0Audio = p0AudioReps.find((r) => r.id === track.audioRepId);
    if (!p0Audio)
      throw new UserFacingError(`Audio representation "${track.audioRepId}" not found in manifest`, 'BAD_MANIFEST');
  } else if (p0AudioReps.length > 0) {
    p0Audio = [...p0AudioReps].sort((a, b) => b.bandwidth - a.bandwidth)[0];
  }

  let p0Video: DashRepresentation | undefined;
  const needMuxedFallbackForAudio = track.audioOnly === true && !p0Audio && ctx.extractAudio === true;
  if ((!track.audioOnly || needMuxedFallbackForAudio) && p0VideoReps.length > 0) {
    if (track.videoRepId) {
      p0Video = p0VideoReps.find((r) => r.id === track.videoRepId);
      if (!p0Video)
        throw new UserFacingError(`Video representation "${track.videoRepId}" not found in manifest`, 'BAD_MANIFEST');
    } else {
      p0Video = sortQualities(p0VideoReps)[0];
    }
  }

  if (!p0Video && !p0Audio) throw new UserFacingError('Manifest has no downloadable representations', 'BAD_MANIFEST');

  const videoRepsToChain: DashRepresentation[] = [];
  if (p0Video) {
    videoRepsToChain.push(p0Video);
    for (let i = 1; i < mpd.periods.length; i++) {
      const pi = mpd.periods[i]!;
      const piVideoReps = pi.adaptations.filter((a) => a.contentType === 'video').flatMap((a) => a.representations);
      if (piVideoReps.length === 0) {
        throw new UserFacingError(`Period ${i + 1} has no video adaptation sets`, 'BAD_MANIFEST');
      }
      let matched = piVideoReps.find((r) => r.id === p0Video!.id);
      if (!matched) {
        const compatible = piVideoReps.filter((r) => areCodecsCompatible(p0Video!.codecs, r.codecs));
        const candidates = compatible.length > 0 ? compatible : piVideoReps;
        matched = candidates.slice().sort((a, b) => {
          const diffA =
            Math.abs((a.height ?? 0) - (p0Video!.height ?? 0)) || Math.abs(a.bandwidth - p0Video!.bandwidth);
          const diffB =
            Math.abs((b.height ?? 0) - (p0Video!.height ?? 0)) || Math.abs(b.bandwidth - p0Video!.bandwidth);
          return diffA - diffB;
        })[0];
      }
      if (!matched) throw new UserFacingError(`Period ${i + 1} has no compatible video representation`, 'BAD_MANIFEST');
      if (!areCodecsCompatible(p0Video.codecs, matched.codecs)) {
        unsupportedMultiPeriod(
          `Period ${i + 1} video codec (${matched.codecs ?? 'unknown'}) is incompatible with Period 1 (${p0Video.codecs ?? 'unknown'}); joining would corrupt the output`,
        );
      }
      videoRepsToChain.push(matched);
    }
  }

  const audioRepsToChain: DashRepresentation[] = [];
  if (p0Audio) {
    audioRepsToChain.push(p0Audio);
    for (let i = 1; i < mpd.periods.length; i++) {
      const pi = mpd.periods[i]!;
      const piAudioReps = pi.adaptations.filter((a) => a.contentType === 'audio').flatMap((a) => a.representations);
      if (piAudioReps.length === 0) {
        throw new UserFacingError(`Period ${i + 1} has no audio adaptation sets`, 'BAD_MANIFEST');
      }
      let matched = piAudioReps.find((r) => r.id === p0Audio!.id);
      if (!matched) {
        const compatible = piAudioReps.filter((r) => areCodecsCompatible(p0Audio!.codecs, r.codecs));
        const candidates = compatible.length > 0 ? compatible : piAudioReps;
        matched = candidates
          .slice()
          .sort((a, b) => Math.abs(a.bandwidth - p0Audio!.bandwidth) - Math.abs(b.bandwidth - p0Audio!.bandwidth))[0];
      }
      if (!matched) throw new UserFacingError(`Period ${i + 1} has no compatible audio representation`, 'BAD_MANIFEST');
      if (!areCodecsCompatible(p0Audio.codecs, matched.codecs)) {
        unsupportedMultiPeriod(
          `Period ${i + 1} audio codec (${matched.codecs ?? 'unknown'}) is incompatible with Period 1 (${p0Audio.codecs ?? 'unknown'}); joining would corrupt the output`,
        );
      }
      audioRepsToChain.push(matched);
    }
  }

  if (mpd.periods.length > 1) {
    if (videoRepsToChain.length > 0) assertMultiPeriodJoinable(mpd.periods, videoRepsToChain, 'video');
    if (audioRepsToChain.length > 0) assertMultiPeriodJoinable(mpd.periods, audioRepsToChain, 'audio');
  }

  const liveOpts = { isLive: mpd.isLive, pollUrl: track.url, targetDuration: 2 };
  const streams: StreamPlan[] = [];
  if (videoRepsToChain.length > 0)
    streams.push(await dashStream(videoRepsToChain, 'video', 'video', ctx, track.label, liveOpts));
  if (audioRepsToChain.length > 0)
    streams.push(await dashStream(audioRepsToChain, 'audio', 'audio', ctx, track.label || 'Audio', liveOpts));

  const durationSec = mpd.durationSec || streams[0]?.durationSec;
  return { label: track.label, streams, durationSec };
}

async function planDirect(track: Extract<NativeTrack, { type: 'direct' }>, ctx: PlanContext): Promise<TrackPlan> {
  const ext = mediaTypeExt(track.url, 'mp4');
  const safeExt = /^(mp4|m4v|mov|webm|mkv|ogv|mp3|m4a|aac|ogg|oga|opus|flac|wav)$/.test(ext) ? ext : 'mp4';
  const isAudioExt = /^(mp3|m4a|aac|ogg|oga|opus|flac|wav)$/.test(safeExt);
  const isAudio =
    isAudioExt ||
    (track.audioOnly === true && !ctx.extractAudio) ||
    (!ctx.extractAudio && /audio|mic|sound/i.test(track.label || ''));
  const dir = path.join(ctx.workDir, `t${ctx.trackIndex}`);
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, `direct.${safeExt}`);
  return {
    label: track.label,
    originalExt: safeExt,
    streams: [
      {
        id: 'main',
        kind: isAudio ? 'audio' : 'muxed',
        file,
        direct: true,
        label: track.label,
        parts: [{ url: track.url, dest: file, resume: true, isInit: true }],
      },
    ],
  };
}

export async function planTrack(track: NativeTrack, ctx: PlanContext): Promise<TrackPlan> {
  switch (track.type) {
    case 'hls':
      return planHls(track, ctx);
    case 'dash':
      return planDash(track, ctx);
    case 'direct':
      return planDirect(track, ctx);
  }
}

/** Decrypt an AES-128-CBC HLS segment. */
export function decryptSegment(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  try {
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
    return Buffer.concat([d.update(data), d.final()]);
  } catch (e) {
    throw new HttpError(`Segment decryption failed: ${(e as Error).message}`, undefined, 'DECRYPT', false);
  }
}

export interface AssembleResult {
  totalParts: number;
  assembledParts: number;
  skippedParts: number;
}

/** Concatenate downloaded parts into the stream file. */
export async function assembleStream(stream: StreamPlan): Promise<AssembleResult> {
  if (stream.direct) return { totalParts: stream.parts.length, assembledParts: stream.parts.length, skippedParts: 0 };
  const tmp = `${stream.file}.assembling`;
  let outHandle: fs.promises.FileHandle | undefined;
  let assembledParts = 0;
  let skippedParts = 0;
  try {
    outHandle = await fs.promises.open(tmp, 'w');
    for (const part of stream.parts) {
      let partSize = 0;
      try {
        partSize = (await fs.promises.stat(part.dest)).size;
      } catch {
        skippedParts++;
        continue;
      }
      if (partSize === 0) {
        skippedParts++;
        continue;
      }
      for await (const chunk of fs.createReadStream(part.dest)) {
        await outHandle.write(chunk);
      }
      assembledParts++;
    }
    await outHandle.close();
    outHandle = undefined;
  } catch (e) {
    if (outHandle) {
      try {
        await outHandle.close();
      } catch {
        // ignore
      }
    }
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    if ((e as { code?: string }).code === 'ENOSPC')
      throw new UserFacingError('Disk is full while assembling the download', 'DISK_FULL');
    throw e;
  }
  if (assembledParts === 0) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw new UserFacingError('No stream segments could be assembled', 'BAD_MEDIA');
  }
  await fs.promises.rename(tmp, stream.file);
  return { totalParts: stream.parts.length, assembledParts, skippedParts };
}
