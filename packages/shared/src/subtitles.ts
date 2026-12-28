/** Subtitle language matching, preference normalization, and VTT/SRT conversion utilities. */
import type { SubtitleExportFormat, SubtitleTrack } from './types.ts';

const MAX_PREFERRED_LANGUAGES = 20;
const MAX_LANGUAGE_TAG_LENGTH = 32;

function normalizeLanguageTag(raw: string): string {
  return raw.trim().replace(/_/g, '-').replace(/\s+/g, ' ').toLowerCase().slice(0, MAX_LANGUAGE_TAG_LENGTH).trim();
}

function baseLanguageTag(normalized: string): string {
  const dash = normalized.indexOf('-');
  return dash >= 0 ? normalized.slice(0, dash) : normalized;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse and normalize a comma-separated string or array of BCP-47 language tags.
 * Preserves priority order while deduplicating case-insensitively and normalizing `_` to `-`.
 */
export function parsePreferredSubtitleLanguages(input: string | readonly string[] | undefined | null): string[] {
  if (!input) return [];
  const rawItems = typeof input === 'string' ? input.split(/[,\n;]+/) : Array.from(input);
  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeLanguageTag(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
    if (result.length >= MAX_PREFERRED_LANGUAGES) break;
  }

  return result;
}

function labelMatchesPreference(label: string | undefined, pref: string): boolean {
  if (!label) return false;
  const normLabel = label.trim().toLowerCase();
  if (!normLabel) return false;
  if (normLabel === pref) return true;
  // Require token boundaries so short codes like "en" do not match unrelated words like "French".
  const pattern = new RegExp(`(?:^|[\\s()\\[\\]\\-_/:,])${escapeRegExp(pref)}(?:$|[\\s()\\[\\]\\-_/:,])`, 'i');
  return pattern.test(normLabel);
}

/**
 * Match preferred subtitle languages in priority order against available tracks.
 * For each preference:
 * 1. Exact BCP-47 tag match on `track.language`
 * 2. Base language prefix match (e.g. `en-US` matching `en`, or `en` matching `en-US`)
 * 3. Case-insensitive label match (exact or token-bounded)
 */
export function matchPreferredSubtitleTrack(
  subtitles: readonly SubtitleTrack[],
  preferredLanguages: readonly string[] | undefined,
): SubtitleTrack | undefined {
  if (!subtitles.length || !preferredLanguages?.length) return undefined;

  const prefs = parsePreferredSubtitleLanguages(preferredLanguages);
  if (prefs.length === 0) return undefined;

  const prepared = subtitles.map((track) => {
    const lang = track.language ? normalizeLanguageTag(track.language) : '';
    return {
      track,
      lang,
      base: lang ? baseLanguageTag(lang) : '',
    };
  });

  for (const pref of prefs) {
    // 1. Exact BCP-47 tag match
    const exact = prepared.find((entry) => entry.lang && entry.lang === pref);
    if (exact) return exact.track;

    // 2. Base language prefix match
    const prefBase = baseLanguageTag(pref);
    if (prefBase) {
      // Prefer a track whose language starts with the full pref (e.g. track `en-us` for pref `en`)
      // or matches the exact base tag (e.g. track `en` for pref `en-us`), before sibling region variants.
      const directPrefix = prepared.find(
        (entry) => entry.lang && (entry.lang.startsWith(`${pref}-`) || entry.lang === prefBase),
      );
      if (directPrefix) return directPrefix.track;

      const siblingBase = prepared.find((entry) => entry.base && entry.base === prefBase);
      if (siblingBase) return siblingBase.track;
    }

    // 3. Case-insensitive label match
    const labelMatch = prepared.find((entry) => labelMatchesPreference(entry.track.label, pref));
    if (labelMatch) return labelMatch.track;
  }

  return undefined;
}

/** Strip a leading UTF-8 BOM and WebVTT header block (including X-TIMESTAMP-MAP/Kind/Language metadata). */
export function stripVttHeader(input: string): string {
  const cleaned = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const trimmedStart = cleaned.trimStart();
  if (!/^WEBVTT(?:[ \t\n]|$)/.test(trimmedStart)) {
    return cleaned.trim();
  }
  const idx = trimmedStart.indexOf('\n\n');
  if (idx < 0) return '';
  return trimmedStart.slice(idx + 2).trim();
}

/** Merge multiple HLS WebVTT segment payloads into a single valid WebVTT document. */
export function mergeVttSegments(segments: readonly string[]): string {
  const bodies: string[] = [];
  for (const seg of segments) {
    const body = stripVttHeader(seg);
    if (body) bodies.push(body);
  }
  if (bodies.length === 0) return 'WEBVTT\n\n';
  return `WEBVTT\n\n${bodies.join('\n\n')}\n`;
}

/** Normalize VTT or convert SRT text into a valid WebVTT document. */
export function normalizeVtt(input: string): string {
  const normalized = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/^\s*WEBVTT(?:[ \t\n]|$)/.test(normalized)) {
    return normalized.trimStart().endsWith('\n') ? normalized.trimStart() : `${normalized.trimStart()}\n`;
  }
  const converted = normalized.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2').trim();
  return converted ? `WEBVTT\n\n${converted}\n` : 'WEBVTT\n\n';
}

const CUE_TIMING_RE = /^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})(?:\s+.*)?$/;

function formatSrtTimestamp(raw: string): string {
  const withComma = raw.replace('.', ',');
  const parts = withComma.split(':');
  if (parts.length === 2) {
    return `00:${parts[0]}:${parts[1]}`;
  }
  if (parts.length === 3) {
    const hours = (parts[0] ?? '00').padStart(2, '0');
    return `${hours}:${parts[1]}:${parts[2]}`;
  }
  return withComma;
}

function cleanVttCueText(lines: string[]): string {
  return lines
    .map((line) =>
      line
        // Strip WebVTT timestamp tags like <00:01:02.500>
        .replace(/<(?:\d{1,2}:)?\d{2}:\d{2}\.\d{3}>/g, '')
        // Strip WebVTT voice/class/lang/ruby tags while keeping simple <b>, <i>, <u> formatting
        .replace(/<\/?(?:v|c|lang|ruby|rt)(?:\.[^>\s]*|\s+[^>]*)?>/gi, '')
        // Unescape common WebVTT HTML entities
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lrm;/gi, '\u200e')
        .replace(/&rlm;/gi, '\u200f')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&'),
    )
    .join('\n')
    .trim();
}

/**
 * Convert WebVTT (or SRT) subtitle content to valid 1-based numbered SubRip (SRT) format.
 * Skips WEBVTT headers and NOTE/STYLE/REGION blocks, normalizes MM:SS.mmm timestamps to
 * 00:MM:SS,mmm, strips VTT cue settings and VTT-only inline tags, and drops empty cues.
 */
export function vttToSrt(input: string): string {
  const normalized = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: string[] = [];

  for (const rawBlock of blocks) {
    const lines = rawBlock.split('\n');
    const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
    if (firstNonEmptyIdx < 0) continue;

    const firstLine = lines[firstNonEmptyIdx]!.trim();
    if (
      /^WEBVTT(?:[ \t]|$)/.test(firstLine) ||
      /^NOTE(?:[ \t]|$)/.test(firstLine) ||
      firstLine === 'STYLE' ||
      firstLine === 'REGION'
    ) {
      continue;
    }

    let timingIdx = -1;
    let timingMatch: RegExpExecArray | null = null;
    for (let i = firstNonEmptyIdx; i < lines.length; i++) {
      const m = CUE_TIMING_RE.exec(lines[i]!.trim());
      if (m) {
        timingIdx = i;
        timingMatch = m;
        break;
      }
    }

    if (!timingMatch || timingIdx < 0) continue;

    const start = formatSrtTimestamp(timingMatch[1]!);
    const end = formatSrtTimestamp(timingMatch[2]!);
    const text = cleanVttCueText(lines.slice(timingIdx + 1));
    if (!text) continue;

    cues.push(`${cues.length + 1}\n${start} --> ${end}\n${text}`);
  }

  return cues.length > 0 ? `${cues.join('\n\n')}\n` : '';
}

/** Convert subtitle content into the requested export format (`vtt` or `srt`). */
export function convertSubtitleContent(input: string, format: SubtitleExportFormat): string {
  return format === 'srt' ? vttToSrt(input) : normalizeVtt(input);
}
