import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseMpd } from '@viddock/shared';
import { HttpClient } from '../src/http.ts';
import { planTrack } from '../src/plans.ts';
import type { PlanContext } from '../src/plans.ts';
import { ensureMultiPeriodManifest } from '../../../tests/helpers/fixtures.ts';

const PERIOD_VIDEO = (id: string, init: string, codecs: string, start: string, endTime: number, duration: string) => `
  <Period id="${id}" start="${start}" duration="${duration}">
    <AdaptationSet contentType="video" mimeType="video/mp4" codecs="${codecs}">
      <Representation id="v1" bandwidth="2000000" width="1280" height="720">
        <SegmentTemplate timescale="1000" initialization="${init}" media="chunk-${id}-$Number$.m4s">
          <SegmentTimeline>
            <S t="${endTime - 4000}" d="2000" r="1" />
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>`;

function manifest(periods: string, duration = 'PT8S'): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="${duration}">
${periods}
</MPD>`;
}

describe('DASH multi-period safety guard', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-multiperiod-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function context(xml: string): PlanContext {
    const client = {
      getText: async (url: string) => ({ text: xml, finalUrl: url }),
    } as unknown as HttpClient;
    return { client, workDir: tmpDir, signal: new AbortController().signal, trackIndex: 0 };
  }

  it('exposes per-period start/duration and representation timeline metadata', () => {
    const xml = manifest(
      PERIOD_VIDEO('0', 'init.mp4', 'avc1.64001f', 'PT0S', 4000, 'PT4S') +
        PERIOD_VIDEO('1', 'init.mp4', 'avc1.64001f', 'PT4S', 8000, 'PT4S'),
    );
    const mpd = parseMpd(xml, 'https://example.com/manifest.mpd');
    expect(mpd.periods).toHaveLength(2);
    expect(mpd.periods[0]!.startSec).toBe(0);
    expect(mpd.periods[0]!.durationSec).toBe(4);
    expect(mpd.periods[1]!.startSec).toBe(4);
    expect(mpd.periods[1]!.durationSec).toBe(4);
    expect(mpd.periods[0]!.adaptations[0]!.representations[0]!.timelineStartSec).toBe(0);
    expect(mpd.periods[0]!.adaptations[0]!.representations[0]!.timelineDurationSec).toBe(4);
    expect(mpd.periods[1]!.adaptations[0]!.representations[0]!.timelineStartSec).toBe(4);
  });

  it('allows a safe multi-period manifest with one init segment and a contiguous timeline', async () => {
    const xml = manifest(
      PERIOD_VIDEO('0', 'init.mp4', 'avc1.64001f', 'PT0S', 4000, 'PT4S') +
        PERIOD_VIDEO('1', 'init.mp4', 'avc1.64001f', 'PT4S', 8000, 'PT4S'),
    );
    const plan = await planTrack({ type: 'dash', url: 'https://example.com/manifest.mpd' }, context(xml));
    expect(plan.streams).toHaveLength(1);
    expect(plan.streams[0]!.parts.filter((p) => p.isInit)).toHaveLength(1);
    expect(plan.streams[0]!.parts.filter((p) => !p.isInit)).toHaveLength(4);
  });

  it('rejects different initialization segment URLs with UNSUPPORTED_MULTIPERIOD', async () => {
    const xml = manifest(
      PERIOD_VIDEO('0', 'init-a.mp4', 'avc1.64001f', 'PT0S', 4000, 'PT4S') +
        PERIOD_VIDEO('1', 'init-b.mp4', 'avc1.64001f', 'PT4S', 8000, 'PT4S'),
    );
    await expect(
      planTrack({ type: 'dash', url: 'https://example.com/manifest.mpd' }, context(xml)),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_MULTIPERIOD' });
  });

  it('rejects codec changes across periods with UNSUPPORTED_MULTIPERIOD', async () => {
    const xml = manifest(
      PERIOD_VIDEO('0', 'init.mp4', 'avc1.64001f', 'PT0S', 4000, 'PT4S') +
        PERIOD_VIDEO('1', 'init.mp4', 'vp09.00.10.08', 'PT4S', 8000, 'PT4S'),
    );
    await expect(
      planTrack({ type: 'dash', url: 'https://example.com/manifest.mpd' }, context(xml)),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_MULTIPERIOD' });
  });

  it('rejects a non-contiguous timeline with UNSUPPORTED_MULTIPERIOD', async () => {
    // Period 2 declares a start at 6s although period 1 ends at 4s.
    const xml = manifest(
      PERIOD_VIDEO('0', 'init.mp4', 'avc1.64001f', 'PT0S', 4000, 'PT4S') +
        PERIOD_VIDEO('1', 'init.mp4', 'avc1.64001f', 'PT6S', 10000, 'PT2S'),
      'PT8S',
    );
    await expect(
      planTrack({ type: 'dash', url: 'https://example.com/manifest.mpd' }, context(xml)),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_MULTIPERIOD' });
  });

  it('plans the existing safe multi-period fixture without rejecting it', async () => {
    ensureMultiPeriodManifest();
    const fixturePath = path.resolve(import.meta.dirname, '../../../.tmp/fixtures/dash/manifest-multi.mpd');
    const xml = fs.readFileSync(fixturePath, 'utf8');
    const plan = await planTrack({ type: 'dash', url: 'https://example.com/dash/manifest-multi.mpd' }, context(xml));
    expect(plan.streams.map((s) => s.kind)).toEqual(['video', 'audio']);
    // Each stream has one init segment followed by segments from both periods.
    for (const stream of plan.streams) {
      expect(stream.parts.filter((p) => p.isInit)).toHaveLength(1);
      expect(stream.parts.length).toBeGreaterThan(2);
    }
  });
});
