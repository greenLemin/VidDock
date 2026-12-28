/**
 * Mediasite presentation metadata.
 *
 * The Mediasite player calls `PlayerService.svc/json/GetPlayerOptions`; the JSON reply carries
 * `Presentation.Title`, `Presentation.Duration` (ms) and `Presentation.Streams[].VideoUrls[]`
 * (`Location` + `MimeType`). Field names vary slightly between releases, so parsing is tolerant.
 * Smooth-Streaming locations (`.ism/manifest`) cannot be downloaded directly; we derive an HLS URL
 * (`(format=m3u8-aapl)`) which the extension verifies by fetching before offering it.
 */
import type {
  DualStreamLayout,
  MediaKind,
  MediasiteCaption,
  MediasiteMediaUrl,
  MediasitePresentation,
  MediasiteSlide,
  MediasiteStream,
  StreamRole,
} from './types.ts';
import { parseUrl } from './url.ts';

export type {
  DualStreamLayout,
  MediasiteCaption,
  MediasiteMediaUrl,
  MediasitePresentation,
  MediasiteSlide,
  MediasiteStream,
  StreamRole,
};

/* eslint-disable @typescript-eslint/no-explicit-any */
export function isMediasiteUrl(url: string): boolean {
  const u = parseUrl(url);
  return !!u && /\/mediasite\//i.test(u.pathname);
}

export function mediasitePresentationId(url: string): string | undefined {
  const u = parseUrl(url);
  if (!u) return undefined;
  const m = /\/Play\/([0-9a-f]{32}[0-9a-f]*)/i.exec(u.pathname);
  return m?.[1];
}

export const AUDIO_EXT = /\.(m4a|aac|mp3|ogg|oga|wav|flac|opus|weba)(\?|$)/i;

export function isAudioUrlOrMime(mime?: string, url?: string): boolean {
  if (mime && mime.toLowerCase().startsWith('audio/')) return true;
  if (url && AUDIO_EXT.test(url)) return true;
  return false;
}

export function kindFromMime(mime: string, url: string): MediaKind | 'smooth' | undefined {
  const m = mime.toLowerCase();
  if (/mpegurl/.test(m) || /\.m3u8(\?|$)/i.test(url)) return 'hls';
  if (m === 'application/dash+xml' || /\.mpd(\?|$)/i.test(url)) return 'dash';
  if (/ms-sstr/.test(m) || /\.ism\/manifest/i.test(url)) return 'smooth';
  if (
    m.startsWith('video/') ||
    m.startsWith('audio/') ||
    /\.(mp4|m4v|webm|mov)(\?|$)/i.test(url) ||
    AUDIO_EXT.test(url)
  )
    return 'direct';
  return undefined;
}

export function deriveHlsFromSmooth(url: string): string {
  const base = url.replace(/\(format=[^)]*\)/i, '').replace(/\/manifest[^/]*$/i, '/manifest');
  return `${base}(format=m3u8-aapl)`;
}

function streamRoleFromType(streamType: number | undefined): StreamRole {
  if (streamType === 0) return 'camera';
  if (streamType === 1) return 'slides';
  if (streamType === 2) return 'audio';
  return 'unknown';
}

function streamLabel(index: number, total: number, streamType: number | undefined, slides: boolean): string {
  if (slides) return 'Slides';
  if (total <= 1) return 'Presentation video';
  if (streamType === 1) return `Slides (stream ${index + 1}, type 1)`;
  if (index === 0) {
    return streamType !== undefined ? `Primary video (stream 1, type ${streamType})` : 'Primary video';
  }
  return `Secondary video (stream ${index + 1}${streamType !== undefined ? `, type ${streamType}` : ''})`;
}

export interface StreamOrderCandidate {
  role?: StreamRole;
  label?: string;
  /** Optional fallback text (e.g. item title or input file path) used only when role is absent/unknown. */
  fallbackText?: string;
}

/**
 * Scores a video stream candidate by how strongly it represents slides vs camera.
 * Higher scores favor slides (`[main]` in PiP, `[right]` in side-by-side);
 * lower scores favor camera (`[pip]` in PiP, `[left]` in side-by-side).
 * Structured `role` takes precedence over label/text heuristics.
 */
export function scoreVideoStreamForSlides(candidate: StreamOrderCandidate): number {
  if (candidate.role === 'slides') return 1000;
  if (candidate.role === 'camera') return -1000;

  const text = `${candidate.label || ''} ${candidate.fallbackText || ''}`;
  let score = 0;
  if (/slide|presentation|screen|content|secondary|type\s*1/i.test(text)) score += 100;
  if (/camera|presenter|primary|type\s*0/i.test(text)) score -= 100;
  return score;
}

/**
 * Orders video streams for dual-stream composite layouts (`pip` and `side-by-side`)
 * using structured `role` first and label fallback second.
 * - `pip`: `[slides, camera, ...rest]` (index 0 -> `[main]`, index 1 -> `[pip]`)
 * - `side-by-side`: `[camera, slides, ...rest]` (index 0 -> `[left]`, index 1 -> `[right]`)
 * Preserves input order when scores tie or when fewer than 2 streams are provided.
 */
export function orderVideoStreamsForLayout<T>(
  items: readonly T[],
  layout: DualStreamLayout | undefined,
  toCandidate: (item: T) => StreamOrderCandidate,
): T[] {
  if (items.length < 2 || (layout !== 'pip' && layout !== 'side-by-side')) {
    return [...items];
  }

  const entries = items.map((item, idx) => ({
    item,
    idx,
    score: scoreVideoStreamForSlides(toCandidate(item)),
  }));

  if (layout === 'pip') {
    let slidesEntry = entries[0]!;
    for (const entry of entries) {
      if (entry.score > slidesEntry.score) slidesEntry = entry;
    }
    const remaining = entries.filter((e) => e !== slidesEntry);
    let cameraEntry = remaining[0]!;
    for (const entry of remaining) {
      if (entry.score < cameraEntry.score) cameraEntry = entry;
    }
    const rest = remaining.filter((e) => e !== cameraEntry);
    return [slidesEntry.item, cameraEntry.item, ...rest.map((e) => e.item)];
  }

  // side-by-side: camera on [left] (index 0), slides on [right] (index 1)
  let cameraEntry = entries[0]!;
  for (const entry of entries) {
    if (entry.score < cameraEntry.score) cameraEntry = entry;
  }
  const remaining = entries.filter((e) => e !== cameraEntry);
  let slidesEntry = remaining[0]!;
  for (const entry of remaining) {
    if (entry.score > slidesEntry.score) slidesEntry = entry;
  }
  const rest = remaining.filter((e) => e !== slidesEntry);
  return [cameraEntry.item, slidesEntry.item, ...rest.map((e) => e.item)];
}

function parseSlide(raw: any, defaultIndex: number, pageUrl: string): MediasiteSlide | undefined {
  if (!raw || typeof raw !== 'object') return undefined;

  const rawTitle = raw.Title ?? raw.SlideTitle ?? raw.Name ?? raw.Description ?? raw.Text;
  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : undefined;

  const rawTime = raw.Time ?? raw.Timestamp ?? raw.TimeMs ?? raw.PresentationTime ?? raw.StartTime ?? raw.Offset ?? 0;
  const numTime = Number(rawTime);
  const timeMs = Number.isFinite(numTime) && numTime >= 0 ? Math.round(numTime) : 0;
  const timeSec = Number((timeMs / 1000).toFixed(3));

  const rawThumb =
    raw.ThumbnailUrl ??
    raw.Thumbnail ??
    raw.ThumbnailLocation ??
    raw.Url ??
    raw.ImageUrl ??
    raw.Location ??
    raw.ContentUrl ??
    raw.Image;

  let thumbnailUrl: string | undefined;
  if (typeof rawThumb === 'string' && rawThumb.trim()) {
    const trimmed = rawThumb.trim();
    if (parseUrl(trimmed)) {
      thumbnailUrl = trimmed;
    } else if (pageUrl) {
      const resolved = parseUrl(trimmed, pageUrl);
      thumbnailUrl = resolved ? resolved.toString() : trimmed;
    } else {
      thumbnailUrl = trimmed;
    }
  }

  const rawIndex = raw.Index ?? raw.SlideIndex ?? raw.SlideNumber;
  const numIndex = Number(rawIndex);
  const index = Number.isInteger(numIndex) && numIndex >= 0 ? numIndex : defaultIndex;

  return { index, title, timeMs, timeSec, thumbnailUrl };
}

export function parsePlayerOptions(json: unknown, pageUrl = ''): MediasitePresentation | undefined {
  const root: any = (json as any)?.d ?? json;
  const pres: any = root?.Presentation;
  if (!pres || typeof pres !== 'object') return undefined;

  const rawStreams: any[] = Array.isArray(pres.Streams) ? pres.Streams : [];
  const streams: MediasiteStream[] = [];
  const rawSlideSets: any[][] = [];

  if (Array.isArray(pres.Slides)) {
    rawSlideSets.push(pres.Slides);
  }

  rawStreams.forEach((s, i) => {
    const urls: MediasiteMediaUrl[] = [];
    const candidateUrls = [
      ...(Array.isArray(s?.VideoUrls) ? s.VideoUrls : []),
      ...(Array.isArray(s?.AudioUrls) ? s.AudioUrls : []),
      ...(s?.AudioUrl ? [s.AudioUrl] : []),
    ];

    for (const v of candidateUrls) {
      const loc = typeof v === 'string' ? v : typeof v?.Location === 'string' ? v.Location : undefined;
      if (!loc || !parseUrl(loc)) continue;
      let mime = typeof v === 'object' && v ? String(v.MimeType ?? '') : '';
      if (!mime && isAudioUrlOrMime(undefined, loc)) {
        mime = 'audio/mp4';
      }
      let kind = kindFromMime(mime, loc);
      if (!kind && isAudioUrlOrMime(mime, loc)) {
        kind = 'direct';
      }
      if (!kind) continue;
      urls.push({
        url: loc,
        mimeType: mime,
        kind,
        derivedHls: kind === 'smooth' ? deriveHlsFromSmooth(loc) : undefined,
      });
    }

    let streamSlides: MediasiteSlide[] | undefined;
    if (Array.isArray(s?.Slides)) {
      rawSlideSets.push(s.Slides);
      streamSlides = s.Slides.map((slideRaw: any, idx: number) => parseSlide(slideRaw, idx, pageUrl)).filter(
        (sl: MediasiteSlide | undefined): sl is MediasiteSlide => !!sl,
      );
    }

    const hasSlides = !!(streamSlides && streamSlides.length > 0);
    const slidesOnly = urls.length === 0 && hasSlides;
    if (urls.length === 0 && !slidesOnly) return;

    let streamType = typeof s?.StreamType === 'number' ? s.StreamType : undefined;
    if (
      streamType === undefined &&
      (urls.some((u) => isAudioUrlOrMime(u.mimeType, u.url)) || (s?.AudioUrls && s.AudioUrls.length > 0))
    ) {
      streamType = 2;
    }

    streams.push({
      index: i,
      streamType,
      label: '',
      urls,
      slidesOnly,
      slides: streamSlides,
    });
  });

  // Check Presentation.AudioUrls and Presentation.AudioUrl
  const candidatePresAudio = [
    ...(Array.isArray(pres.AudioUrls) ? pres.AudioUrls : []),
    ...(pres.AudioUrl ? [pres.AudioUrl] : []),
  ];
  if (candidatePresAudio.length > 0) {
    const presAudioUrls: MediasiteMediaUrl[] = [];
    for (const v of candidatePresAudio) {
      const loc = typeof v === 'string' ? v : typeof v?.Location === 'string' ? v.Location : undefined;
      if (!loc || !parseUrl(loc)) continue;
      const mime = typeof v === 'object' && v ? String(v.MimeType ?? 'audio/mp4') : 'audio/mp4';
      const kind = kindFromMime(mime, loc) ?? 'direct';
      presAudioUrls.push({
        url: loc,
        mimeType: mime,
        kind,
        derivedHls: kind === 'smooth' ? deriveHlsFromSmooth(loc) : undefined,
      });
    }
    if (presAudioUrls.length > 0) {
      streams.push({
        index: streams.length,
        streamType: 2,
        role: 'audio',
        label: 'Audio',
        urls: presAudioUrls,
        slidesOnly: false,
      });
    }
  }

  const audioStreams = streams.filter(
    (s) =>
      !s.slidesOnly &&
      (s.streamType === 2 || (s.urls.length > 0 && s.urls.every((u) => isAudioUrlOrMime(u.mimeType, u.url)))),
  );
  const videoStreams = streams.filter((s) => !s.slidesOnly && !audioStreams.includes(s));

  videoStreams.forEach((s, i) => {
    s.role = streamRoleFromType(s.streamType);
    s.label = streamLabel(i, videoStreams.length, s.streamType, false);
  });
  audioStreams.forEach((s) => {
    s.role = 'audio';
    s.label = 'Audio';
  });
  streams
    .filter((s) => s.slidesOnly)
    .forEach((s) => {
      s.role = 'slides';
      s.label = 'Slides';
    });

  // Collect, deduplicate, and sort all presentation slides
  const collectedSlides: MediasiteSlide[] = [];
  for (const set of rawSlideSets) {
    for (const item of set) {
      const parsed = parseSlide(item, collectedSlides.length, pageUrl);
      if (parsed) collectedSlides.push(parsed);
    }
  }

  const uniqueSlides: MediasiteSlide[] = [];
  const seen = new Set<string>();
  for (const sl of collectedSlides) {
    const key = `${sl.timeMs}|${sl.thumbnailUrl ?? ''}|${sl.title ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueSlides.push(sl);
    }
  }

  uniqueSlides.sort((a, b) => a.timeMs - b.timeMs);
  uniqueSlides.forEach((sl, i) => {
    sl.index = i;
  });

  const captions: MediasiteCaption[] = [];
  for (const t of Array.isArray(pres.Transcripts) ? pres.Transcripts : []) {
    const url = typeof t?.Url === 'string' ? t.Url : typeof t?.Location === 'string' ? t.Location : undefined;
    if (url && parseUrl(url)) {
      captions.push({ url, language: t?.Language ?? t?.LanguageCode, label: t?.Name ?? t?.Language ?? 'Captions' });
    }
  }

  const presenters: string[] = [];
  for (const p of Array.isArray(pres.Presenters) ? pres.Presenters : []) {
    const name = [p?.FirstName, p?.LastName].filter(Boolean).join(' ') || p?.DisplayName;
    if (name) presenters.push(String(name));
  }

  const title = String(pres.Title ?? '').trim();
  const dur = Number(pres.Duration);
  return {
    title: title || 'Mediasite presentation',
    durationSec: Number.isFinite(dur) && dur > 0 ? dur / 1000 : undefined,
    presenters,
    streams,
    slides: uniqueSlides,
    captions,
    presentationId: typeof pres.Id === 'string' ? pres.Id : undefined,
  };
}
