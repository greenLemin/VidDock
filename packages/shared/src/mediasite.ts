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
} from './types.ts';
import { parseUrl } from './url.ts';

export type {
  DualStreamLayout,
  MediasiteCaption,
  MediasiteMediaUrl,
  MediasitePresentation,
  MediasiteSlide,
  MediasiteStream,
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

function streamLabel(index: number, total: number, streamType: number | undefined, slides: boolean): string {
  if (slides) return 'Slides';
  if (total <= 1) return 'Presentation video';
  if (index === 0) return 'Primary video';
  return `Secondary video (stream ${index + 1}${streamType !== undefined ? `, type ${streamType}` : ''})`;
}

interface SlideTemplateContext {
  slideBaseUrl?: string;
  slideImageFileNameTemplate?: string;
}

/**
 * Formats Mediasite .NET-style slide filename templates such as:
 * - `slide_{0:D4}_full.jpg` -> `slide_0001_full.jpg`
 * - `slide_{0:0000}.jpg`    -> `slide_0001.jpg`
 * - `slide_{0:D}.jpg`       -> `slide_1.jpg`
 * - `slide_{0}.jpg`         -> `slide_1.jpg`
 */
export function formatSlideFileName(template: string, slideNumber: number): string {
  const num = Math.max(0, Math.trunc(slideNumber));
  return template
    .replace(/\{0:D(\d+)\}/gi, (_m, width: string) => String(num).padStart(Number(width), '0'))
    .replace(/\{0:D\}/gi, () => String(num))
    .replace(/\{0:(0+)\}/g, (_m, zeros: string) => String(num).padStart(zeros.length, '0'))
    .replace(/\{0\}/g, () => String(num));
}

function resolveHttpSlideUrl(rawUrl: string, pageUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  const direct = parseUrl(trimmed);
  if (direct) {
    return direct.protocol === 'http:' || direct.protocol === 'https:' ? direct.toString() : undefined;
  }
  if (pageUrl) {
    const resolved = parseUrl(trimmed, pageUrl);
    if (resolved && (resolved.protocol === 'http:' || resolved.protocol === 'https:')) {
      return resolved.toString();
    }
  }
  return undefined;
}

function resolveTemplateSlideUrl(
  ctx: SlideTemplateContext | undefined,
  slideNumber: number,
  pageUrl: string,
): string | undefined {
  const rawBase = typeof ctx?.slideBaseUrl === 'string' ? ctx.slideBaseUrl.trim() : '';
  const rawTemplate = typeof ctx?.slideImageFileNameTemplate === 'string' ? ctx.slideImageFileNameTemplate.trim() : '';
  if (!rawBase || !rawTemplate) return undefined;

  const formattedFile = formatSlideFileName(rawTemplate, slideNumber).trim();
  if (!formattedFile) return undefined;

  const baseParsed = parseUrl(rawBase) ?? (pageUrl ? parseUrl(rawBase, pageUrl) : undefined);
  if (!baseParsed || (baseParsed.protocol !== 'http:' && baseParsed.protocol !== 'https:')) {
    return undefined;
  }

  const baseSearch = baseParsed.search;
  const normalizedBase = new URL(baseParsed.toString());
  if (!normalizedBase.pathname.endsWith('/')) {
    normalizedBase.pathname += '/';
  }
  normalizedBase.search = '';
  normalizedBase.hash = '';

  const resolved = parseUrl(formattedFile, normalizedBase.toString());
  if (!resolved || (resolved.protocol !== 'http:' && resolved.protocol !== 'https:')) {
    return undefined;
  }
  if (baseSearch && !resolved.search) {
    resolved.search = baseSearch;
  }
  return resolved.toString();
}

function parseSlide(
  raw: any,
  defaultIndex: number,
  pageUrl: string,
  templateCtx?: SlideTemplateContext,
): MediasiteSlide | undefined {
  if (!raw || typeof raw !== 'object') return undefined;

  const rawTitle = raw.Title ?? raw.SlideTitle ?? raw.Name ?? raw.Description ?? raw.Text ?? raw.title;
  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : undefined;

  const rawTime =
    raw.Time ??
    raw.Timestamp ??
    raw.TimeMs ??
    raw.timeMs ??
    raw.PresentationTime ??
    raw.StartTime ??
    raw.Offset ??
    (typeof raw.timeSec === 'number' && Number.isFinite(raw.timeSec) ? raw.timeSec * 1000 : undefined) ??
    0;
  const numTime = Number(rawTime);
  const timeMs = Number.isFinite(numTime) && numTime >= 0 ? Math.round(numTime) : 0;
  const timeSec = Number((timeMs / 1000).toFixed(3));

  const rawIndex = raw.Index ?? raw.SlideIndex ?? raw.SlideNumber ?? raw.index;
  const numIndex = Number(rawIndex);
  const index = Number.isInteger(numIndex) && numIndex >= 0 ? numIndex : defaultIndex;

  const rawNumber = raw.Number ?? raw.SlideNumber ?? raw.Index ?? raw.SlideIndex ?? raw.number ?? raw.index;
  const numSlideNumber = Number(rawNumber);
  const slideNumber = Number.isInteger(numSlideNumber) && numSlideNumber >= 0 ? numSlideNumber : defaultIndex + 1;

  const rawThumb =
    raw.ThumbnailUrl ??
    raw.thumbnailUrl ??
    raw.Thumbnail ??
    raw.ThumbnailLocation ??
    raw.Url ??
    raw.url ??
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
  } else {
    const resolvedFromTemplate = resolveTemplateSlideUrl(templateCtx, slideNumber, pageUrl);
    if (resolvedFromTemplate) {
      thumbnailUrl = resolvedFromTemplate;
    } else if (typeof raw.FileName === 'string' && raw.FileName.trim() && templateCtx?.slideBaseUrl) {
      thumbnailUrl = resolveTemplateSlideUrl(
        { slideBaseUrl: templateCtx.slideBaseUrl, slideImageFileNameTemplate: raw.FileName.trim() },
        slideNumber,
        pageUrl,
      );
    } else if (typeof raw.ImageFileName === 'string' && raw.ImageFileName.trim() && templateCtx?.slideBaseUrl) {
      thumbnailUrl = resolveTemplateSlideUrl(
        { slideBaseUrl: templateCtx.slideBaseUrl, slideImageFileNameTemplate: raw.ImageFileName.trim() },
        slideNumber,
        pageUrl,
      );
    }
  }

  if (thumbnailUrl && !parseUrl(thumbnailUrl) && pageUrl) {
    thumbnailUrl = resolveHttpSlideUrl(thumbnailUrl, pageUrl) ?? thumbnailUrl;
  }

  return { index, title, timeMs, timeSec, thumbnailUrl };
}

export function parsePlayerOptions(json: unknown, pageUrl = ''): MediasitePresentation | undefined {
  const root: any = (json as any)?.d ?? json;
  const pres: any = root?.Presentation;
  if (!pres || typeof pres !== 'object') return undefined;

  const presTemplateCtx: SlideTemplateContext = {
    slideBaseUrl: typeof pres.SlideBaseUrl === 'string' ? pres.SlideBaseUrl : undefined,
    slideImageFileNameTemplate:
      typeof pres.SlideImageFileNameTemplate === 'string' ? pres.SlideImageFileNameTemplate : undefined,
  };

  const rawStreams: any[] = Array.isArray(pres.Streams) ? pres.Streams : [];
  const streams: MediasiteStream[] = [];
  const rawSlideSets: { slides: any[]; templateCtx: SlideTemplateContext }[] = [];

  if (Array.isArray(pres.Slides)) {
    rawSlideSets.push({ slides: pres.Slides, templateCtx: presTemplateCtx });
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

    const streamTemplateCtx: SlideTemplateContext = {
      slideBaseUrl: typeof s?.SlideBaseUrl === 'string' ? s.SlideBaseUrl : presTemplateCtx.slideBaseUrl,
      slideImageFileNameTemplate:
        typeof s?.SlideImageFileNameTemplate === 'string'
          ? s.SlideImageFileNameTemplate
          : presTemplateCtx.slideImageFileNameTemplate,
    };

    let streamSlides: MediasiteSlide[] | undefined;
    if (Array.isArray(s?.Slides)) {
      rawSlideSets.push({ slides: s.Slides, templateCtx: streamTemplateCtx });
      streamSlides = s.Slides.map((slideRaw: any, idx: number) =>
        parseSlide(slideRaw, idx, pageUrl, streamTemplateCtx),
      ).filter((sl: MediasiteSlide | undefined): sl is MediasiteSlide => !!sl);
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
    s.label = streamLabel(i, videoStreams.length, s.streamType, false);
  });
  audioStreams.forEach((s) => {
    s.label = 'Audio';
  });
  streams.filter((s) => s.slidesOnly).forEach((s) => (s.label = 'Slides'));

  // Collect, deduplicate, and sort all presentation slides
  const collectedSlides: MediasiteSlide[] = [];
  for (const set of rawSlideSets) {
    for (let idx = 0; idx < set.slides.length; idx++) {
      const parsed = parseSlide(set.slides[idx], idx, pageUrl, set.templateCtx);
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
