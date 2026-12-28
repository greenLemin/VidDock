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

function pushSegment(
  out: DashRepresentation,
  budget: DashBudget,
  segment: DashRepresentation['segments'][number],
): void {
  if (out.segments.length >= DASH_LIMITS.maxSegmentsPerRepresentation) {
    rejectManifest(`representation "${out.id}" exceeds ${DASH_LIMITS.maxSegmentsPerRepresentation} segments`);
  }
  if (budget.totalSegments >= DASH_LIMITS.maxTotalSegments) {
    rejectManifest(`manifest exceeds ${DASH_LIMITS.maxTotalSegments} total segments`);
  }
  out.segments.push(segment);
  budget.totalSegments += 1;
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

export type DashMediaKind = 'video' | 'audio';

export type DashMultiPeriodChainResult =
  | { ok: true; representations: DashRepresentation[] }
  | { ok: false; code: 'BAD_MANIFEST' | 'UNSUPPORTED_MULTIPERIOD'; message: string };

export function areCodecsCompatible(c1?: string, c2?: string): boolean {
  if (!c1 || !c2) return true;
  const b1 = baseCodec(c1);
  const b2 = baseCodec(c2);
  if (b1 === b2) return true;
  if ((b1 === 'hvc1' || b1 === 'hev1') && (b2 === 'hvc1' || b2 === 'hev1')) return true;
  return false;
}

export function getPeriodRepresentations(period: DashPeriod | undefined, kind: DashMediaKind): DashRepresentation[] {
  return period?.adaptations.filter((a) => a.contentType === kind).flatMap((a) => a.representations) ?? [];
}

function initKey(rep: DashRepresentation): string | undefined {
  return rep.init ? `${rep.init}|${rep.initRange ?? ''}` : undefined;
}

function mimeFamily(mime: string | undefined): string | undefined {
  return mime?.split(';')[0]?.trim().toLowerCase();
}

/**
 * Validate multi-period DASH media presence and codec compatibility across periods for UI
 * description. Checks periods in order and media kinds in order so `unsupportedReason`
 * matches historical `describeDash` behavior.
 */
export function getMultiPeriodCompatibilityError(
  periods: DashPeriod[],
  kinds: readonly DashMediaKind[] = ['video', 'audio'],
): string | undefined {
  if (periods.length <= 1) return undefined;
  const p0ByKind = kinds.map((kind) => ({
    kind,
    reps: getPeriodRepresentations(periods[0], kind),
  }));

  for (let i = 1; i < periods.length; i++) {
    const pi = periods[i];
    for (const { kind, reps: p0Reps } of p0ByKind) {
      if (p0Reps.length === 0) continue;
      const piReps = getPeriodRepresentations(pi, kind);
      if (piReps.length === 0) {
        return `Multi-period manifest has missing ${kind} in period ${i + 1}`;
      }
      const hasCompatible = p0Reps.some((r0) => piReps.some((ri) => areCodecsCompatible(r0.codecs, ri.codecs)));
      if (!hasCompatible) {
        return `Multi-period manifest has incompatible ${kind} codecs across periods`;
      }
    }
  }
  return undefined;
}

/**
 * Chain a selected Period 1 representation across subsequent periods by exact ID, compatible
 * codec filter, and closest candidate sort (height then bandwidth for video, bandwidth for audio).
 */
export function chainMultiPeriodRepresentations(
  periods: DashPeriod[],
  firstRep: DashRepresentation,
  kind: DashMediaKind,
): DashMultiPeriodChainResult {
  const representations: DashRepresentation[] = [firstRep];
  for (let i = 1; i < periods.length; i++) {
    const periodReps = getPeriodRepresentations(periods[i], kind);
    if (periodReps.length === 0) {
      return {
        ok: false,
        code: 'BAD_MANIFEST',
        message: `Period ${i + 1} has no ${kind} adaptation sets`,
      };
    }
    let matched = periodReps.find((r) => r.id === firstRep.id);
    if (!matched) {
      const compatible = periodReps.filter((r) => areCodecsCompatible(firstRep.codecs, r.codecs));
      const candidates = compatible.length > 0 ? compatible : periodReps;
      matched = candidates.slice().sort((a, b) => {
        const diffA =
          kind === 'video'
            ? Math.abs((a.height ?? 0) - (firstRep.height ?? 0)) || Math.abs(a.bandwidth - firstRep.bandwidth)
            : Math.abs(a.bandwidth - firstRep.bandwidth);
        const diffB =
          kind === 'video'
            ? Math.abs((b.height ?? 0) - (firstRep.height ?? 0)) || Math.abs(b.bandwidth - firstRep.bandwidth)
            : Math.abs(b.bandwidth - firstRep.bandwidth);
        return diffA - diffB;
      })[0];
    }
    if (!matched) {
      return {
        ok: false,
        code: 'BAD_MANIFEST',
        message: `Period ${i + 1} has no compatible ${kind} representation`,
      };
    }
    if (!areCodecsCompatible(firstRep.codecs, matched.codecs)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_MULTIPERIOD',
        message: `Period ${i + 1} ${kind} codec (${matched.codecs ?? 'unknown'}) is incompatible with Period 1 (${firstRep.codecs ?? 'unknown'}); joining would corrupt the output`,
      };
    }
    representations.push(matched);
  }
  return { ok: true, representations };
}

/**
 * Raw concatenation of DASH periods is only safe when every period shares the same initialization
 * segment, codecs, container family and a contiguous presentation timeline. Returns an
 * incompatibility message when joining is unsafe, or `undefined` when joinable.
 */
export function getMultiPeriodJoinIncompatibility(
  periods: DashPeriod[],
  reps: DashRepresentation[],
  kind: DashMediaKind,
): string | undefined {
  if (periods.length <= 1) return undefined;
  if (reps.length !== periods.length) {
    return `Cannot join ${kind} periods: period coverage is incomplete`;
  }
  const firstInit = initKey(reps[0]!);
  if (!firstInit) {
    return `Multi-period ${kind} has no initialization segment; the periods cannot be joined safely`;
  }
  for (let i = 0; i < reps.length; i++) {
    const rep = reps[i]!;
    if (rep.singleFile) {
      return `Period ${i + 1} ${kind} is a separate whole-file representation; multi-period files cannot be joined safely`;
    }
    if (initKey(rep) !== firstInit) {
      return `Period ${i + 1} ${kind} uses a different initialization segment than Period 1; joining would corrupt the output`;
    }
  }
  for (let i = 1; i < reps.length; i++) {
    const prev = reps[i - 1]!;
    const cur = reps[i]!;
    if (!areCodecsCompatible(prev.codecs, cur.codecs)) {
      return `Period ${i + 1} ${kind} codec (${cur.codecs ?? 'unknown'}) is incompatible with Period ${i} (${prev.codecs ?? 'unknown'}); joining would corrupt the output`;
    }
    const prevMime = mimeFamily(prev.mimeType);
    const curMime = mimeFamily(cur.mimeType);
    if (prevMime && curMime && prevMime !== curMime) {
      return `Period ${i + 1} ${kind} container (${curMime}) is incompatible with Period ${i} (${prevMime}); joining would corrupt the output`;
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
      return `Period ${i + 1} ${kind} starts at ${candidates[0]!.toFixed(2)}s but Period ${i} ends at ${prevEnd.toFixed(2)}s; the timeline is not contiguous and cannot be joined safely`;
    }
  }
  return undefined;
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

export function formatTemplate(
  tpl: string,
  vars: { id: string; bandwidth: number; number?: number; time?: number },
): string {
  return tpl.replace(
    /\$(RepresentationID|Bandwidth|Number|Time)(?:%0?(\d+)?[du])?\$|\$\$/g,
    (m, name: string, width?: string) => {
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
      const pad = width === undefined ? 1 : Number(width);
      if (!Number.isFinite(pad) || pad < 1 || pad > DASH_LIMITS.maxTemplatePadding) {
        rejectManifest(`template padding width ${String(width)} exceeds ${DASH_LIMITS.maxTemplatePadding} characters`);
      }
      return name === 'RepresentationID' && !width ? val : val.padStart(pad, '0');
    },
  );
}

function mergeTemplate(parent: Node, child: Node): Node {
  if (!child) return parent;
  if (!parent) return child;
  return { ...parent, ...child };
}

function buildRepresentation(
  rep: Node,
  set: Node,
  period: Node,
  periodBase: string,
  mpdDuration: number,
  periodDuration: number,
  budget: DashBudget,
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
        for (let k = 0; k < count; k++) {
          if (firstSegmentSec === undefined) firstSegmentSec = time / timescale;
          pushSegment(out, budget, {
            url: resolveUrl(formatTemplate(media, { id, bandwidth, number, time }), repBase),
            duration: d / timescale,
          });
          timelineDurationSec += d / timescale;
          time += d;
          number += 1;
        }
      }
      if (firstSegmentSec !== undefined) {
        out.timelineStartSec = firstSegmentSec;
        out.timelineDurationSec = timelineDurationSec;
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
      out.timelineDurationSec = count * segDur;
      for (let k = 0; k < count; k++) {
        pushSegment(out, budget, {
          url: resolveUrl(formatTemplate(media, { id, bandwidth, number: startNumber + k, time: k * dur }), repBase),
          duration: segDur,
        });
      }
    }
  } else if (list) {
    const timescale = parseTimescale(list['@_timescale'], `Representation ${id} SegmentList`);
    const dur = Number(list['@_duration'] ?? 0) / timescale;
    const init = list.Initialization?.['@_sourceURL'];
    if (init) out.init = resolveUrl(init, repBase);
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
    for (const su of segmentUrls) {
      pushSegment(out, budget, {
        url: resolveUrl(su['@_media'], repBase),
        duration: dur,
        range: su['@_mediaRange'],
      });
    }
    out.timelineDurationSec = out.segments.reduce((sum, s) => sum + s.duration, 0);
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

export function parseMpd(xml: string, mpdUrl: string): DashManifest {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    removeNSPrefix: true,
    isArray: (name: string) => ARRAY_TAGS.has(name),
    parseAttributeValue: false,
    parseTagValue: false,
    processEntities: true,
  });
  let doc: Node;
  try {
    doc = parser.parse(xml);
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
        reps.push(buildRepresentation(rep, set, period, periodBase, mpdDuration, periodDuration, budget));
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
      return total + (rep?.segments.reduce((s, x) => s + x.duration, 0) ?? 0);
    }, 0);
  return { isLive, durationSec, periods, drm };
}
