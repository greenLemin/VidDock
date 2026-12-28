/** MPEG-DASH MPD parser: manifests -> representations -> concrete segment URLs. */
import { XMLParser } from 'fast-xml-parser';
import { resolveUrl } from './url.ts';

export interface DashRepresentation {
  id: string;
  bandwidth: number;
  width?: number;
  height?: number;
  codecs?: string;
  mimeType?: string;
  frameRate?: number;
  /** Segments, already resolved to absolute URLs. */
  init?: string;
  initRange?: string;
  segments: { url: string; duration: number; range?: string }[];
  /** True when the representation is one whole file (BaseURL only / SegmentBase). */
  singleFile?: string;
  /** First SegmentTimeline time (seconds) normalized from @t. Only set when a timeline exists. */
  timelineStartSec?: number;
  /** Total media duration (seconds) described by this representation's segments. */
  timelineDurationSec?: number;
}

export interface DashAdaptation {
  id: string;
  contentType: 'video' | 'audio' | 'text' | 'unknown';
  mimeType?: string;
  lang?: string;
  label?: string;
  representations: DashRepresentation[];
}

export interface DashPeriod {
  /** Presentation start of this period in seconds (from @start or accumulated durations). */
  startSec: number;
  /** Duration of this period in seconds (0 when it cannot be determined). */
  durationSec: number;
  adaptations: DashAdaptation[];
}

export interface DashManifest {
  isLive: boolean;
  durationSec: number;
  periods: DashPeriod[];
  drm?: string;
}

export interface ParseMpdOptions {
  /**
   * When true (default), eagerly materializes every representation's `segments` array.
   * When false, validates the manifest and computes durations without expanding per-segment URLs;
   * callers can materialize segments on demand via `expandRepresentationSegments(rep)`.
   */
  expandSegments?: boolean;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Node = any;

/**
 * Hard limits for manifest expansion. DASH SegmentTimeline/SegmentTemplate values are fully
 * attacker-controlled: a zero or tiny @d, an unbounded @r, or a huge period duration could
 * otherwise expand into an infinite loop or unbounded memory use. These bounds are deliberately
 * generous for real-world VOD manifests while keeping parsing time/memory predictable.
 */
export const DASH_LIMITS = Object.freeze({
  maxPeriods: 64,
  maxAdaptationsPerPeriod: 32,
  maxRepresentationsPerAdaptation: 32,
  maxSegmentsPerRepresentation: 100_000,
  maxTotalSegments: 100_000,
  maxRepeat: 10_000,
  maxTemplatePadding: 32,
});

interface DashBudget {
  totalSegments: number;
}

type SegmentExpander = () => DashRepresentation['segments'];

/**
 * Scoped to the parsed DashRepresentation object so expanders are garbage collected as soon as
 * callers discard the manifest, without mutating DashRepresentation's public shape or retaining
 * raw XML nodes.
 */
const lazySegmentExpanders = new WeakMap<DashRepresentation, SegmentExpander>();

/**
 * Materialize and cache `rep.segments` for a representation parsed with `{ expandSegments: false }`.
 * Safe to call repeatedly or on eagerly expanded representations.
 */
export function expandRepresentationSegments(rep: DashRepresentation): DashRepresentation['segments'] {
  const expander = lazySegmentExpanders.get(rep);
  if (!expander) return rep.segments;
  lazySegmentExpanders.delete(rep);
  rep.segments = expander();
  return rep.segments;
}

function rejectManifest(reason: string): never {
  throw new Error(`DASH manifest rejected: ${reason}`);
}

function parseTimescale(raw: unknown, context: string): number {
  if (raw === undefined || raw === null || raw === '') return 1;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    rejectManifest(`${context} @timescale must be a positive finite number (got ${String(raw)})`);
  }
  return value;
}

function reserveSegments(out: DashRepresentation, budget: DashBudget, currentCount: number, addCount: number): number {
  const nextRepCount = currentCount + addCount;
  if (nextRepCount > DASH_LIMITS.maxSegmentsPerRepresentation) {
    rejectManifest(`representation "${out.id}" exceeds ${DASH_LIMITS.maxSegmentsPerRepresentation} segments`);
  }
  if (budget.totalSegments + addCount > DASH_LIMITS.maxTotalSegments) {
    rejectManifest(`manifest exceeds ${DASH_LIMITS.maxTotalSegments} total segments`);
  }
  budget.totalSegments += addCount;
  return nextRepCount;
}

const ARRAY_TAGS = new Set([
  'Period',
  'AdaptationSet',
  'Representation',
  'S',
  'BaseURL',
  'ContentProtection',
  'SegmentURL',
  'Label',
  'Role',
]);

const MPD_XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  isArray: (name: string) => ARRAY_TAGS.has(name),
  parseAttributeValue: false,
  parseTagValue: false,
  processEntities: true,
});

export function parseIsoDuration(value: string | undefined): number {
  if (!value) return 0;
  const m =
    /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
      value.trim(),
    );
  if (!m) return 0;
  const n = (i: number) => (m[i] ? parseFloat(m[i] as string) : 0);
  return n(3) * 86400 + n(4) * 3600 + n(5) * 60 + n(6);
}

export function baseCodec(codec?: string): string {
  if (!codec) return '';
  return codec.split('.')[0]!.trim().toLowerCase();
}

export function areCodecsCompatible(c1?: string, c2?: string): boolean {
  if (!c1 || !c2) return true;
  const b1 = baseCodec(c1);
  const b2 = baseCodec(c2);
  if (b1 === b2) return true;
  if ((b1 === 'hvc1' || b1 === 'hev1') && (b2 === 'hvc1' || b2 === 'hev1')) return true;
  return false;
}

function arr<T = Node>(v: T | T[] | undefined): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function baseOf(node: Node, parent: string): string {
  const b = arr(node?.BaseURL)[0];
  const text = typeof b === 'object' ? b?.['#text'] : b;
  return text ? resolveUrl(String(text).trim(), parent) : parent;
}

export function parseByteRange(range: unknown): string | undefined {
  if (!range) return undefined;
  const s = String(range).trim();
  const m = /^bytes=\s*(\d+)\s*-\s*(\d+)$/i.exec(s) ?? /^(\d+)\s*-\s*(\d+)$/.exec(s);
  return m ? `${m[1]}-${m[2]}` : undefined;
}

const TEMPLATE_TOKEN_RE = /\$(RepresentationID|Bandwidth|Number|Time)(?:%0?(\d+)?[du])?\$|\$\$/g;

interface CompiledMediaTemplate {
  parts: string[];
  tokens: { kind: 'number' | 'time'; pad: number }[];
}

function parseTemplatePadding(width: string | undefined): number {
  const pad = width === undefined ? 1 : Number(width);
  if (!Number.isFinite(pad) || pad < 1 || pad > DASH_LIMITS.maxTemplatePadding) {
    rejectManifest(`template padding width ${String(width)} exceeds ${DASH_LIMITS.maxTemplatePadding} characters`);
  }
  return pad;
}

/**
 * Pre-substitute invariant `$RepresentationID$`, `$Bandwidth$`, and `$$` tokens once per
 * representation, validating all padding widths upfront and leaving only `$Number$` / `$Time$`
 * tokens for per-segment rendering.
 */
function compileMediaTemplate(tpl: string, id: string, bandwidth: number): CompiledMediaTemplate {
  const parts: string[] = [];
  const tokens: { kind: 'number' | 'time'; pad: number }[] = [];
  const bwStr = String(bandwidth);
  let staticBuf = '';
  let lastIndex = 0;

  TEMPLATE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_TOKEN_RE.exec(tpl)) !== null) {
    if (match.index > lastIndex) {
      staticBuf += tpl.slice(lastIndex, match.index);
    }
    const token = match[0];
    if (token === '$$') {
      staticBuf += '$';
    } else {
      const name = match[1]!;
      const width = match[2];
      const pad = parseTemplatePadding(width);
      if (name === 'RepresentationID') {
        staticBuf += width ? id.padStart(pad, '0') : id;
      } else if (name === 'Bandwidth') {
        staticBuf += bwStr.padStart(pad, '0');
      } else {
        parts.push(staticBuf);
        staticBuf = '';
        tokens.push({ kind: name === 'Number' ? 'number' : 'time', pad });
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < tpl.length) {
    staticBuf += tpl.slice(lastIndex);
  }
  parts.push(staticBuf);
  return { parts, tokens };
}

function renderCompiledTemplate(compiled: CompiledMediaTemplate, number: number, time: number): string {
  const { parts, tokens } = compiled;
  if (tokens.length === 0) return parts[0]!;
  let out = parts[0]!;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const raw = String(tok.kind === 'number' ? number : time);
    out += tok.pad > 1 ? raw.padStart(tok.pad, '0') : raw;
    out += parts[i + 1]!;
  }
  return out;
}

export function formatTemplate(
  tpl: string,
  vars: { id: string; bandwidth: number; number?: number; time?: number },
): string {
  return tpl.replace(TEMPLATE_TOKEN_RE, (m, name: string, width?: string) => {
    if (m === '$$') return '$';
    let val: string;
    switch (name) {
      case 'RepresentationID':
        val = vars.id;
        break;
      case 'Bandwidth':
        val = String(vars.bandwidth);
        break;
      case 'Number':
        val = String(vars.number ?? 0);
        break;
      default:
        val = String(vars.time ?? 0);
    }
    const pad = parseTemplatePadding(width);
    return name === 'RepresentationID' && !width ? val : val.padStart(pad, '0');
  });
}

function mergeTemplate(parent: Node, child: Node): Node {
  if (!child) return parent;
  if (!parent) return child;
  return { ...parent, ...child };
}

interface TimelineRun {
  startTime: number;
  startNumber: number;
  d: number;
  count: number;
}

function buildRepresentation(
  rep: Node,
  set: Node,
  period: Node,
  periodBase: string,
  mpdDuration: number,
  periodDuration: number,
  budget: DashBudget,
  expandSegments: boolean,
): DashRepresentation {
  const id = String(rep['@_id'] ?? '');
  const bandwidth = Number(rep['@_bandwidth'] ?? 0);
  const setBase = baseOf(set, periodBase);
  const repBase = baseOf(rep, setBase);
  const out: DashRepresentation = {
    id,
    bandwidth,
    width: rep['@_width'] ? Number(rep['@_width']) : set['@_width'] ? Number(set['@_width']) : undefined,
    height: rep['@_height'] ? Number(rep['@_height']) : set['@_height'] ? Number(set['@_height']) : undefined,
    codecs: rep['@_codecs'] ?? set['@_codecs'],
    mimeType: rep['@_mimeType'] ?? set['@_mimeType'],
    frameRate: parseFrameRate(rep['@_frameRate'] ?? set['@_frameRate']),
    segments: [],
  };

  const tpl = mergeTemplate(mergeTemplate(period?.SegmentTemplate, set?.SegmentTemplate), rep?.SegmentTemplate);
  const list = rep?.SegmentList ?? set?.SegmentList ?? period?.SegmentList;
  const segBase = rep?.SegmentBase ?? set?.SegmentBase ?? period?.SegmentBase;

  const baseInitRange = parseByteRange(segBase?.Initialization?.['@_range']);
  if (baseInitRange) out.initRange = baseInitRange;

  if (tpl) {
    const timescale = parseTimescale(tpl['@_timescale'], `Representation ${id} SegmentTemplate`);
    const initTpl: string | undefined = tpl['@_initialization'] ?? tpl.Initialization?.['@_sourceURL'];
    if (initTpl) out.init = resolveUrl(formatTemplate(initTpl, { id, bandwidth }), repBase);
    if (!out.initRange) {
      const initRange = parseByteRange(tpl?.Initialization?.['@_range'] ?? list?.Initialization?.['@_range']);
      if (initRange) out.initRange = initRange;
    }
    const media: string | undefined = tpl['@_media'];
    if (!media) throw new Error(`Representation ${id}: SegmentTemplate without @media`);
    const startNumber = Number(tpl['@_startNumber'] ?? 1);
    const timeline = tpl.SegmentTimeline;
    if (timeline) {
      let time = 0;
      let number = startNumber;
      let firstSegmentSec: number | undefined;
      let timelineDurationSec = 0;
      let repSegmentCount = 0;
      const runs: TimelineRun[] = [];
      for (const s of arr(timeline.S)) {
        if (s['@_t'] !== undefined) {
          time = Number(s['@_t']);
          if (!Number.isFinite(time)) {
            rejectManifest(`Representation ${id} SegmentTimeline @t must be a finite number (got ${String(s['@_t'])})`);
          }
        }
        const d = Number(s['@_d']);
        if (!Number.isFinite(d) || d <= 0) {
          rejectManifest(
            `Representation ${id} SegmentTimeline @d must be a positive finite number (got ${String(s['@_d'])})`,
          );
        }
        const rawRepeat = Number(s['@_r'] ?? 0);
        if (!Number.isFinite(rawRepeat) || !Number.isInteger(rawRepeat)) {
          rejectManifest(`Representation ${id} SegmentTimeline @r must be a finite integer (got ${String(s['@_r'])})`);
        }
        if (rawRepeat > DASH_LIMITS.maxRepeat) {
          rejectManifest(
            `Representation ${id} SegmentTimeline @r=${rawRepeat} exceeds the ${DASH_LIMITS.maxRepeat} repeat limit`,
          );
        }
        let count: number;
        if (rawRepeat < 0) {
          if (!Number.isFinite(periodDuration) || periodDuration <= 0) {
            rejectManifest(`Representation ${id} SegmentTimeline @r<0 requires a determinable period duration`);
          }
          count = Math.ceil((periodDuration * timescale - time) / d);
          if (!Number.isFinite(count)) {
            rejectManifest(`Representation ${id} SegmentTimeline expands to a non-finite segment count`);
          }
          count = Math.max(0, count);
        } else {
          count = rawRepeat + 1;
        }
        if (count > DASH_LIMITS.maxSegmentsPerRepresentation) {
          rejectManifest(
            `Representation ${id} SegmentTimeline would expand to ${count} segments ` +
              `(limit ${DASH_LIMITS.maxSegmentsPerRepresentation})`,
          );
        }
        if (count > 0) {
          repSegmentCount = reserveSegments(out, budget, repSegmentCount, count);
          if (firstSegmentSec === undefined) firstSegmentSec = time / timescale;
          runs.push({ startTime: time, startNumber: number, d, count });
          timelineDurationSec += (count * d) / timescale;
          time += count * d;
          number += count;
        }
      }
      if (firstSegmentSec !== undefined) {
        out.timelineStartSec = firstSegmentSec;
        out.timelineDurationSec = timelineDurationSec;
      }
      if (runs.length > 0) {
        const compiled = compileMediaTemplate(media, id, bandwidth);
        const totalCount = repSegmentCount;
        const materialize: SegmentExpander = () => {
          const segments: DashRepresentation['segments'] = new Array(totalCount);
          let idx = 0;
          for (const run of runs) {
            const segDur = run.d / timescale;
            let t = run.startTime;
            let num = run.startNumber;
            for (let k = 0; k < run.count; k++) {
              segments[idx++] = {
                url: resolveUrl(renderCompiledTemplate(compiled, num, t), repBase),
                duration: segDur,
              };
              t += run.d;
              num += 1;
            }
          }
          return segments;
        };
        if (expandSegments) {
          out.segments = materialize();
        } else {
          lazySegmentExpanders.set(out, materialize);
        }
      }
    } else {
      const dur = Number(tpl['@_duration'] ?? 0);
      if (!Number.isFinite(dur) || dur <= 0) {
        rejectManifest(
          `Representation ${id} SegmentTemplate has neither a timeline nor a positive finite @duration ` +
            `(got ${String(tpl['@_duration'])})`,
        );
      }
      const segDur = dur / timescale;
      const total = periodDuration || mpdDuration;
      const count = Math.max(1, Math.ceil(total / segDur));
      if (!Number.isFinite(count) || count > DASH_LIMITS.maxSegmentsPerRepresentation) {
        rejectManifest(
          `Representation ${id} SegmentTemplate @duration would expand to ${String(count)} segments ` +
            `(limit ${DASH_LIMITS.maxSegmentsPerRepresentation})`,
        );
      }
      reserveSegments(out, budget, 0, count);
      out.timelineDurationSec = count * segDur;
      const compiled = compileMediaTemplate(media, id, bandwidth);
      const materialize: SegmentExpander = () => {
        const segments: DashRepresentation['segments'] = new Array(count);
        for (let k = 0; k < count; k++) {
          segments[k] = {
            url: resolveUrl(renderCompiledTemplate(compiled, startNumber + k, k * dur), repBase),
            duration: segDur,
          };
        }
        return segments;
      };
      if (expandSegments) {
        out.segments = materialize();
      } else {
        lazySegmentExpanders.set(out, materialize);
      }
    }
  } else if (list) {
    const timescale = parseTimescale(list['@_timescale'], `Representation ${id} SegmentList`);
    const dur = Number(list['@_duration'] ?? 0) / timescale;
    if (list.Initialization !== undefined && list.Initialization !== null) {
      const init = typeof list.Initialization === 'object' ? list.Initialization['@_sourceURL'] : undefined;
      out.init = init ? resolveUrl(init, repBase) : repBase;
    }
    if (!out.initRange) {
      const initRange = parseByteRange(tpl?.Initialization?.['@_range'] ?? list?.Initialization?.['@_range']);
      if (initRange) out.initRange = initRange;
    }
    const segmentUrls = arr(list.SegmentURL);
    if (segmentUrls.length > DASH_LIMITS.maxSegmentsPerRepresentation) {
      rejectManifest(
        `Representation ${id} SegmentList has ${segmentUrls.length} segments ` +
          `(limit ${DASH_LIMITS.maxSegmentsPerRepresentation})`,
      );
    }
    reserveSegments(out, budget, 0, segmentUrls.length);
    out.timelineDurationSec = segmentUrls.length * dur;
    if (expandSegments) {
      out.segments = segmentUrls.map((su) => {
        const mediaRef = typeof su === 'object' ? su?.['@_media'] : undefined;
        return {
          url: mediaRef ? resolveUrl(mediaRef, repBase) : repBase,
          duration: dur,
          range: typeof su === 'object' ? su?.['@_mediaRange'] : undefined,
        };
      });
    } else if (segmentUrls.length > 0) {
      const rawItems = segmentUrls.map((su) => ({
        media: (typeof su === 'object' ? su?.['@_media'] : undefined) as string | undefined,
        range: (typeof su === 'object' ? su?.['@_mediaRange'] : undefined) as string | undefined,
      }));
      lazySegmentExpanders.set(out, () =>
        rawItems.map((su) => ({
          url: su.media ? resolveUrl(su.media, repBase) : repBase,
          duration: dur,
          range: su.range,
        })),
      );
    }
  } else if (segBase || arr(rep.BaseURL).length > 0) {
    out.singleFile = repBase;
  } else {
    throw new Error(`Representation ${id}: no segment information`);
  }
  return out;
}

function parseFrameRate(v: unknown): number | undefined {
  if (!v) return undefined;
  const s = String(v);
  if (s.includes('/')) {
    const [a, b] = s.split('/').map(Number);
    return a && b ? a / b : undefined;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

export function parseMpd(xml: string, mpdUrl: string, options?: ParseMpdOptions): DashManifest {
  const expandSegments = options?.expandSegments ?? true;
  let doc: Node;
  try {
    doc = MPD_XML_PARSER.parse(xml);
  } catch (e) {
    throw new Error(`Invalid MPD XML: ${(e as Error).message}`);
  }
  const mpd = doc?.MPD;
  if (!mpd) throw new Error('Not an MPD manifest (missing <MPD>)');

  const isLive = mpd['@_type'] === 'dynamic';
  const mpdDuration = parseIsoDuration(mpd['@_mediaPresentationDuration']);
  const mpdBase = baseOf(mpd, mpdUrl);
  let drm: string | undefined;
  const periods: DashManifest['periods'] = [];
  const budget: DashBudget = { totalSegments: 0 };
  let cursorSec = 0;

  const periodNodes = arr(mpd.Period);
  if (periodNodes.length > DASH_LIMITS.maxPeriods) {
    rejectManifest(`too many periods (${periodNodes.length} > ${DASH_LIMITS.maxPeriods})`);
  }
  periodNodes.forEach((period: Node, i: number) => {
    let periodDuration = parseIsoDuration(period['@_duration']);
    if (!periodDuration) {
      const periodStart = parseIsoDuration(period['@_start']);
      const nextPeriodStart = i + 1 < periodNodes.length ? parseIsoDuration(periodNodes[i + 1]['@_start']) : 0;
      if (nextPeriodStart > periodStart) {
        periodDuration = nextPeriodStart - periodStart;
      } else if (mpdDuration && periodStart < mpdDuration) {
        periodDuration = mpdDuration - periodStart;
      } else if (periodNodes.length === 1) {
        periodDuration = mpdDuration;
      } else {
        periodDuration = 0;
      }
    }
    const periodStart = period['@_start'] !== undefined ? parseIsoDuration(period['@_start']) : cursorSec;
    cursorSec = periodStart + periodDuration;
    const periodBase = baseOf(period, mpdBase);
    const adaptations: DashAdaptation[] = [];
    const adaptationNodes = arr(period.AdaptationSet);
    if (adaptationNodes.length > DASH_LIMITS.maxAdaptationsPerPeriod) {
      rejectManifest(
        `period ${i + 1} has too many adaptation sets ` +
          `(${adaptationNodes.length} > ${DASH_LIMITS.maxAdaptationsPerPeriod})`,
      );
    }
    for (const set of adaptationNodes) {
      // Any ContentProtection element means the media is encrypted (CENC/DRM): unsupported.
      if (arr(set.ContentProtection).length > 0 || arr(arr(set.Representation)[0]?.ContentProtection).length > 0) {
        drm = 'Manifest declares ContentProtection (encrypted/DRM media)';
      }
      const representationNodes = arr(set.Representation);
      if (representationNodes.length > DASH_LIMITS.maxRepresentationsPerAdaptation) {
        rejectManifest(
          `period ${i + 1} adaptation ${adaptations.length} has too many representations ` +
            `(${representationNodes.length} > ${DASH_LIMITS.maxRepresentationsPerAdaptation})`,
        );
      }
      const mimeType = set['@_mimeType'] ?? representationNodes[0]?.['@_mimeType'];
      const rawType: string = set['@_contentType'] ?? String(mimeType ?? '').split('/')[0] ?? '';
      const contentType: DashAdaptation['contentType'] =
        rawType === 'video' || rawType === 'audio'
          ? rawType
          : rawType === 'text' || /ttml|vtt/.test(String(mimeType))
            ? 'text'
            : 'unknown';
      const reps: DashRepresentation[] = [];
      for (const rep of representationNodes) {
        if (contentType === 'text') continue;
        reps.push(
          buildRepresentation(rep, set, period, periodBase, mpdDuration, periodDuration, budget, expandSegments),
        );
      }
      adaptations.push({
        id: String(set['@_id'] ?? adaptations.length),
        contentType,
        mimeType,
        lang: set['@_lang'],
        label: arr(set.Label)[0]
          ? String(typeof arr(set.Label)[0] === 'object' ? arr(set.Label)[0]['#text'] : arr(set.Label)[0])
          : undefined,
        representations: reps,
      });
    }
    periods.push({ startSec: periodStart, durationSec: periodDuration, adaptations });
  });

  const durationSec =
    mpdDuration ||
    periods.reduce((total, p) => {
      const rep =
        p.adaptations.find((a) => a.contentType === 'video' || a.contentType === 'audio')?.representations[0] ??
        p.adaptations[0]?.representations[0];
      return total + (rep?.timelineDurationSec ?? rep?.segments.reduce((s, x) => s + x.duration, 0) ?? 0);
    }, 0);
  return { isLive, durationSec, periods, drm };
}
