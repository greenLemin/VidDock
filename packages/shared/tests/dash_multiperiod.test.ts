import { describe, expect, it } from 'vitest';
import {
  chainMultiPeriodRepresentations,
  getMultiPeriodCompatibilityError,
  getMultiPeriodJoinIncompatibility,
  getPeriodRepresentations,
} from '../src/index.ts';
import type { DashPeriod, DashRepresentation } from '../src/index.ts';

function makeRep(overrides: Partial<DashRepresentation> = {}): DashRepresentation {
  return {
    id: 'v1',
    bandwidth: 2_000_000,
    width: 1280,
    height: 720,
    codecs: 'avc1.64001f',
    mimeType: 'video/mp4',
    init: 'https://example.com/init.mp4',
    segments: [{ url: 'https://example.com/seg1.m4s', duration: 4 }],
    timelineStartSec: 0,
    timelineDurationSec: 4,
    ...overrides,
  };
}

function makePeriod(startSec: number, durationSec: number, adaptations: DashPeriod['adaptations']): DashPeriod {
  return { startSec, durationSec, adaptations };
}

describe('getPeriodRepresentations', () => {
  it('returns representations matching the requested media kind across adaptations', () => {
    const v1 = makeRep({ id: 'v1' });
    const v2 = makeRep({ id: 'v2', height: 1080, bandwidth: 4_000_000 });
    const a1 = makeRep({ id: 'a1', codecs: 'mp4a.40.2', mimeType: 'audio/mp4', height: undefined, bandwidth: 128_000 });
    const period = makePeriod(0, 4, [
      { id: '0', contentType: 'video', representations: [v1] },
      { id: '1', contentType: 'video', representations: [v2] },
      { id: '2', contentType: 'audio', representations: [a1] },
      { id: '3', contentType: 'text', representations: [makeRep({ id: 't1' })] },
    ]);

    expect(getPeriodRepresentations(period, 'video')).toEqual([v1, v2]);
    expect(getPeriodRepresentations(period, 'audio')).toEqual([a1]);
    expect(getPeriodRepresentations(undefined, 'video')).toEqual([]);
  });
});

describe('chainMultiPeriodRepresentations', () => {
  it('prefers exact representation ID match across periods', () => {
    const p0Rep = makeRep({ id: 'v720', height: 720, bandwidth: 2_000_000 });
    const p1SameId = makeRep({ id: 'v720', height: 480, bandwidth: 1_000_000 });
    const p1Other = makeRep({ id: 'v720-alt', height: 720, bandwidth: 2_000_000 });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [{ id: '0', contentType: 'video', representations: [p0Rep] }]),
      makePeriod(4, 4, [{ id: '0', contentType: 'video', representations: [p1Other, p1SameId] }]),
    ];

    const result = chainMultiPeriodRepresentations(periods, p0Rep, 'video');
    expect(result).toEqual({ ok: true, representations: [p0Rep, p1SameId] });
  });

  it('matches closest video candidate by height among compatible codecs', () => {
    const p0Rep = makeRep({ id: 'p0-720', height: 720, bandwidth: 2_000_000, codecs: 'avc1.64001f' });
    const p1Incompat = makeRep({ id: 'p1-vp9', height: 720, bandwidth: 2_000_000, codecs: 'vp09.00.10.08' });
    const p1FarHeight = makeRep({ id: 'p1-1080', height: 1080, bandwidth: 2_000_000, codecs: 'avc1.640028' });
    const p1CloserHeight = makeRep({ id: 'p1-480', height: 480, bandwidth: 1_000_000, codecs: 'avc1.64001f' });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [{ id: '0', contentType: 'video', representations: [p0Rep] }]),
      makePeriod(4, 4, [
        {
          id: '0',
          contentType: 'video',
          representations: [p1Incompat, p1FarHeight, p1CloserHeight],
        },
      ]),
    ];

    const result = chainMultiPeriodRepresentations(periods, p0Rep, 'video');
    expect(result).toEqual({ ok: true, representations: [p0Rep, p1CloserHeight] });
  });

  it('matches closest video candidate by bandwidth when heights are equal', () => {
    const p0Rep = makeRep({ id: 'p0-720', height: 720, bandwidth: 2_000_000, codecs: 'avc1.64001f' });
    const p1SameHeightFarBw = makeRep({ id: 'p1-720-low', height: 720, bandwidth: 1_000_000, codecs: 'avc1.64001f' });
    const p1SameHeightCloseBw = makeRep({
      id: 'p1-720-close',
      height: 720,
      bandwidth: 2_100_000,
      codecs: 'avc1.64001f',
    });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [{ id: '0', contentType: 'video', representations: [p0Rep] }]),
      makePeriod(4, 4, [
        {
          id: '0',
          contentType: 'video',
          representations: [p1SameHeightFarBw, p1SameHeightCloseBw],
        },
      ]),
    ];

    const result = chainMultiPeriodRepresentations(periods, p0Rep, 'video');
    expect(result).toEqual({ ok: true, representations: [p0Rep, p1SameHeightCloseBw] });
  });

  it('matches closest audio candidate by bandwidth among compatible codecs', () => {
    const p0Audio = makeRep({ id: 'a-p0', bandwidth: 128_000, codecs: 'mp4a.40.2', height: undefined });
    const p1Opus = makeRep({ id: 'a-opus', bandwidth: 128_000, codecs: 'opus', height: undefined });
    const p1AacLow = makeRep({ id: 'a-64', bandwidth: 64_000, codecs: 'mp4a.40.2', height: undefined });
    const p1AacClose = makeRep({ id: 'a-132', bandwidth: 132_000, codecs: 'mp4a.40.2', height: undefined });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [{ id: '1', contentType: 'audio', representations: [p0Audio] }]),
      makePeriod(4, 4, [{ id: '1', contentType: 'audio', representations: [p1Opus, p1AacLow, p1AacClose] }]),
    ];

    const result = chainMultiPeriodRepresentations(periods, p0Audio, 'audio');
    expect(result).toEqual({ ok: true, representations: [p0Audio, p1AacClose] });
  });

  it('returns BAD_MANIFEST when a subsequent period is missing the requested media kind', () => {
    const p0Rep = makeRep({ id: 'v1' });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [{ id: '0', contentType: 'video', representations: [p0Rep] }]),
      makePeriod(4, 4, [{ id: '1', contentType: 'audio', representations: [makeRep({ id: 'a1' })] }]),
    ];

    expect(chainMultiPeriodRepresentations(periods, p0Rep, 'video')).toEqual({
      ok: false,
      code: 'BAD_MANIFEST',
      message: 'Period 2 has no video adaptation sets',
    });
  });

  it('returns UNSUPPORTED_MULTIPERIOD when the matched representation has an incompatible codec', () => {
    const p0Rep = makeRep({ id: 'a1', codecs: 'mp4a.40.2', height: undefined, bandwidth: 128_000 });
    const p1Rep = makeRep({ id: 'a2', codecs: 'opus', height: undefined, bandwidth: 128_000 });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [{ id: '1', contentType: 'audio', representations: [p0Rep] }]),
      makePeriod(4, 4, [{ id: '1', contentType: 'audio', representations: [p1Rep] }]),
    ];

    expect(chainMultiPeriodRepresentations(periods, p0Rep, 'audio')).toEqual({
      ok: false,
      code: 'UNSUPPORTED_MULTIPERIOD',
      message:
        'Period 2 audio codec (opus) is incompatible with Period 1 (mp4a.40.2); joining would corrupt the output',
    });
  });
});

describe('getMultiPeriodJoinIncompatibility', () => {
  it('returns undefined for single-period or safe contiguous multi-period representations', () => {
    const r0 = makeRep({ id: 'v1', timelineStartSec: 0, timelineDurationSec: 4 });
    const r1 = makeRep({ id: 'v1', timelineStartSec: 4, timelineDurationSec: 4 });
    const p0 = makePeriod(0, 4, [{ id: '0', contentType: 'video', representations: [r0] }]);
    const p1 = makePeriod(4, 4, [{ id: '0', contentType: 'video', representations: [r1] }]);

    expect(getMultiPeriodJoinIncompatibility([p0], [r0], 'video')).toBeUndefined();
    expect(getMultiPeriodJoinIncompatibility([p0, p1], [r0, r1], 'video')).toBeUndefined();
  });

  it('rejects incomplete period coverage, missing init, singleFile, and differing init segments', () => {
    const r0 = makeRep({ id: 'v1', timelineStartSec: 0, timelineDurationSec: 4 });
    const r1 = makeRep({ id: 'v1', timelineStartSec: 4, timelineDurationSec: 4 });
    const p0 = makePeriod(0, 4, []);
    const p1 = makePeriod(4, 4, []);

    expect(getMultiPeriodJoinIncompatibility([p0, p1], [r0], 'video')).toBe(
      'Cannot join video periods: period coverage is incomplete',
    );
    expect(getMultiPeriodJoinIncompatibility([p0, p1], [makeRep({ init: undefined }), r1], 'audio')).toBe(
      'Multi-period audio has no initialization segment; the periods cannot be joined safely',
    );
    expect(
      getMultiPeriodJoinIncompatibility([p0, p1], [r0, makeRep({ singleFile: 'https://example.com/v2.mp4' })], 'video'),
    ).toBe('Period 2 video is a separate whole-file representation; multi-period files cannot be joined safely');
    expect(
      getMultiPeriodJoinIncompatibility([p0, p1], [r0, makeRep({ init: 'https://example.com/init-2.mp4' })], 'video'),
    ).toBe('Period 2 video uses a different initialization segment than Period 1; joining would corrupt the output');
    expect(
      getMultiPeriodJoinIncompatibility(
        [p0, p1],
        [makeRep({ initRange: '0-100' }), makeRep({ initRange: '0-200' })],
        'video',
      ),
    ).toBe('Period 2 video uses a different initialization segment than Period 1; joining would corrupt the output');
  });

  it('rejects incompatible codecs, container families, and non-contiguous timelines', () => {
    const p0 = makePeriod(0, 4, []);
    const p1 = makePeriod(4, 4, []);

    expect(
      getMultiPeriodJoinIncompatibility(
        [p0, p1],
        [makeRep({ codecs: 'avc1.64001f' }), makeRep({ codecs: 'vp09.00.10.08', timelineStartSec: 4 })],
        'video',
      ),
    ).toBe(
      'Period 2 video codec (vp09.00.10.08) is incompatible with Period 1 (avc1.64001f); joining would corrupt the output',
    );

    expect(
      getMultiPeriodJoinIncompatibility(
        [p0, p1],
        [makeRep({ mimeType: 'video/mp4' }), makeRep({ mimeType: 'video/webm', timelineStartSec: 4 })],
        'video',
      ),
    ).toBe(
      'Period 2 video container (video/webm) is incompatible with Period 1 (video/mp4); joining would corrupt the output',
    );

    const p1Gap = makePeriod(6, 2, []);
    expect(
      getMultiPeriodJoinIncompatibility(
        [p0, p1Gap],
        [
          makeRep({ timelineStartSec: 0, timelineDurationSec: 4 }),
          makeRep({ timelineStartSec: 6, timelineDurationSec: 2 }),
        ],
        'video',
      ),
    ).toContain('the timeline is not contiguous and cannot be joined safely');
  });
});

describe('getMultiPeriodCompatibilityError', () => {
  it('returns undefined for single-period or compatible multi-period manifests', () => {
    const v0 = makeRep({ id: 'v0', codecs: 'hvc1.1.6.L93.B0' });
    const v1 = makeRep({ id: 'v1', codecs: 'hev1.1.6.L93.B0' });
    const a0 = makeRep({ id: 'a0', codecs: 'mp4a.40.2', mimeType: 'audio/mp4' });
    const a1 = makeRep({ id: 'a1', codecs: 'mp4a.40.5', mimeType: 'audio/mp4' });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [
        { id: '0', contentType: 'video', representations: [v0] },
        { id: '1', contentType: 'audio', representations: [a0] },
      ]),
      makePeriod(4, 4, [
        { id: '0', contentType: 'video', representations: [v1] },
        { id: '1', contentType: 'audio', representations: [a1] },
      ]),
    ];

    expect(getMultiPeriodCompatibilityError([periods[0]!])).toBeUndefined();
    expect(getMultiPeriodCompatibilityError(periods)).toBeUndefined();
  });

  it('reports missing or incompatible video/audio in period-then-kind order', () => {
    const v0 = makeRep({ id: 'v0', codecs: 'avc1.64001f' });
    const a0 = makeRep({ id: 'a0', codecs: 'mp4a.40.2', mimeType: 'audio/mp4' });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [
        { id: '0', contentType: 'video', representations: [v0] },
        { id: '1', contentType: 'audio', representations: [a0] },
      ]),
      makePeriod(4, 4, [{ id: '0', contentType: 'video', representations: [v0] }]),
      makePeriod(8, 4, [{ id: '1', contentType: 'audio', representations: [a0] }]),
    ];

    // Period 2 missing audio is reported before Period 3 missing video
    expect(getMultiPeriodCompatibilityError(periods)).toBe('Multi-period manifest has missing audio in period 2');
    expect(getMultiPeriodCompatibilityError(periods, ['video'])).toBe(
      'Multi-period manifest has missing video in period 3',
    );
  });

  it('reports incompatible audio codecs when no compatible audio pair exists', () => {
    const a0 = makeRep({ id: 'a0', codecs: 'mp4a.40.2', mimeType: 'audio/mp4' });
    const a1 = makeRep({ id: 'a1', codecs: 'opus', mimeType: 'audio/webm' });
    const periods: DashPeriod[] = [
      makePeriod(0, 4, [{ id: '1', contentType: 'audio', representations: [a0] }]),
      makePeriod(4, 4, [{ id: '1', contentType: 'audio', representations: [a1] }]),
    ];

    expect(getMultiPeriodCompatibilityError(periods)).toBe(
      'Multi-period manifest has incompatible audio codecs across periods',
    );
  });
});
