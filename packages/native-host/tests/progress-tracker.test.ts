import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { TaskProgress } from '@viddock/shared';
import { ProgressTracker } from '../src/job.ts';

/** Reference implementation preserving the original Array.shift() semantics. */
class ReferenceProgressTracker {
  bytes = 0;
  totalBytes?: number;
  segDone = 0;
  segTotal = 0;
  stage = '';
  private samples: { t: number; b: number }[] = [];
  private startedAt: number;

  constructor(startedAt: number) {
    this.startedAt = startedAt;
  }

  addBytes(n: number, now: number): void {
    this.bytes = Math.max(0, this.bytes + n);
    this.samples.push({ t: now, b: this.bytes });
    const cutoff = now - 4000;
    while (this.samples.length > 2 && (this.samples[0] as { t: number }).t < cutoff) this.samples.shift();
  }

  rate(now: number): number {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || last.t === first.t) return 0;
    if (now - last.t > 3000) return 0;
    return Math.max(0, ((last.b - first.b) / (last.t - first.t)) * 1000);
  }

  snapshot(downloadDone: boolean, now: number): TaskProgress {
    const rate = this.rate(now);
    let total = this.totalBytes;
    if (this.segTotal > 1 && this.segDone > 0)
      total = Math.max(this.bytes, (this.bytes / this.segDone) * this.segTotal);
    let percent: number;
    if (downloadDone) percent = 100;
    else if (this.segTotal > 1) percent = (this.segDone / this.segTotal) * 100;
    else if (total && total > 0) percent = (this.bytes / total) * 100;
    else percent = 0;
    percent = Math.min(100, Math.max(0, percent));
    const remaining = total ? Math.max(0, total - this.bytes) : undefined;
    return {
      bytesDownloaded: this.bytes,
      totalBytes: total ? Math.round(total) : undefined,
      bytesPerSec: Math.round(rate),
      segmentsDone: this.segDone,
      segmentsTotal: this.segTotal,
      percent: Math.round(percent * 10) / 10,
      stage: this.stage,
      elapsedMs: now - this.startedAt,
      etaMs: rate > 0 && remaining !== undefined && !downloadDone ? Math.round((remaining / rate) * 1000) : undefined,
    };
  }
}

function createMatchedPair() {
  const tracker = new ProgressTracker();
  const startedAt = (tracker as unknown as { startedAt: number }).startedAt;
  const reference = new ReferenceProgressTracker(startedAt);
  return { tracker, reference };
}

function assertEquivalent(tracker: ProgressTracker, reference: ReferenceProgressTracker, now: number) {
  expect(tracker.bytes).toBe(reference.bytes);
  expect(tracker.rate(now)).toBe(reference.rate(now));
  expect(tracker.snapshot(false, now)).toEqual(reference.snapshot(false, now));
  expect(tracker.snapshot(true, now)).toEqual(reference.snapshot(true, now));
}

describe('ProgressTracker', () => {
  it('matches prior behavior in empty state and with single or equal-timestamp samples', () => {
    const { tracker, reference } = createMatchedPair();
    const t0 = 1_000_000;

    // Empty state
    expect(tracker.bytes).toBe(0);
    expect(tracker.rate(t0)).toBe(0);
    assertEquivalent(tracker, reference, t0);

    // Zero timestamp and equal timestamps
    tracker.addBytes(1024, 0);
    reference.addBytes(1024, 0);
    expect(tracker.rate(0)).toBe(0);
    assertEquivalent(tracker, reference, 0);

    tracker.addBytes(2048, 0);
    reference.addBytes(2048, 0);
    expect(tracker.rate(0)).toBe(0);
    assertEquivalent(tracker, reference, 0);
  });

  it('retains at least two active samples even when the oldest is older than 4,000 ms', () => {
    const { tracker, reference } = createMatchedPair();
    const t0 = 1_000_000;

    tracker.addBytes(1000, t0);
    reference.addBytes(1000, t0);
    tracker.addBytes(4000, t0 + 10_000);
    reference.addBytes(4000, t0 + 10_000);

    // 4000 bytes delta over 10 seconds = 400 B/s; first sample must still be retained
    expect(tracker.rate(t0 + 10_000)).toBe(400);
    assertEquivalent(tracker, reference, t0 + 10_000);
  });

  it('evicts samples strictly older than the 4,000 ms rolling window', () => {
    const { tracker, reference } = createMatchedPair();
    const t0 = 1_000_000;

    tracker.addBytes(1000, t0);
    reference.addBytes(1000, t0);
    tracker.addBytes(2000, t0 + 2000);
    reference.addBytes(2000, t0 + 2000);
    // Exact boundary: t0 === cutoff (t0 + 4000 - 4000), should NOT be evicted
    tracker.addBytes(3000, t0 + 4000);
    reference.addBytes(3000, t0 + 4000);
    assertEquivalent(tracker, reference, t0 + 4000);

    // 1 ms past cutoff: t0 < (t0 + 4001 - 4000), so t0 is evicted and t0 + 2000 becomes first
    tracker.addBytes(4000, t0 + 4001);
    reference.addBytes(4000, t0 + 4001);
    assertEquivalent(tracker, reference, t0 + 4001);
  });

  it('enforces the 3,000 ms idle timeout identically', () => {
    const { tracker, reference } = createMatchedPair();
    const t0 = 1_000_000;

    tracker.addBytes(5000, t0);
    reference.addBytes(5000, t0);
    tracker.addBytes(5000, t0 + 1000);
    reference.addBytes(5000, t0 + 1000);

    // Exactly 3,000 ms since last sample: still active
    expect(tracker.rate(t0 + 4000)).toBe(5000);
    assertEquivalent(tracker, reference, t0 + 4000);

    // 3,001 ms since last sample: idle timeout triggers -> 0
    expect(tracker.rate(t0 + 4001)).toBe(0);
    assertEquivalent(tracker, reference, t0 + 4001);
  });

  it('handles negative byte rollbacks by clamping bytes and rate at zero', () => {
    const { tracker, reference } = createMatchedPair();
    const t0 = 1_000_000;

    tracker.totalBytes = 20_000;
    reference.totalBytes = 20_000;

    tracker.addBytes(5000, t0);
    reference.addBytes(5000, t0);
    tracker.addBytes(3000, t0 + 500);
    reference.addBytes(3000, t0 + 500);
    assertEquivalent(tracker, reference, t0 + 500);

    // Partial rollback: net bytes drop below first sample -> rate clamps at 0
    tracker.addBytes(-6000, t0 + 1000);
    reference.addBytes(-6000, t0 + 1000);
    expect(tracker.bytes).toBe(2000);
    expect(tracker.rate(t0 + 1000)).toBe(0);
    assertEquivalent(tracker, reference, t0 + 1000);

    // Full rollback beyond zero: bytes clamp at 0
    tracker.addBytes(-10_000, t0 + 1500);
    reference.addBytes(-10_000, t0 + 1500);
    expect(tracker.bytes).toBe(0);
    expect(tracker.rate(t0 + 1500)).toBe(0);
    assertEquivalent(tracker, reference, t0 + 1500);
  });

  it('preserves exact outputs and bounds backing array memory across repeated compactions', () => {
    const { tracker, reference } = createMatchedPair();
    tracker.totalBytes = 50_000_000;
    reference.totalBytes = 50_000_000;
    tracker.stage = 'downloading';
    reference.stage = 'downloading';

    const t0 = 1_000_000;
    // 5,000 samples spaced by 5 ms spans 25,000 ms (> 6x the 4,000 ms window)
    // Active window holds ~801 samples, triggering multiple compactions once head >= 1024.
    for (let i = 0; i < 5000; i++) {
      const now = t0 + i * 5;
      const delta = i % 250 === 125 ? -512 : 1024 + (i % 7) * 128;
      tracker.addBytes(delta, now);
      reference.addBytes(delta, now);

      if (i % 100 === 0 || i === 4999) {
        assertEquivalent(tracker, reference, now);
      }
    }

    // Verify backing array was compacted and does not retain all 5,000 historical samples
    const internalSamples = (tracker as unknown as { samples: { t: number; b: number }[] }).samples;
    const internalHead = (tracker as unknown as { head: number }).head;
    expect(internalSamples.length).toBeLessThan(2500);
    expect(internalHead).toBeLessThan(internalSamples.length);

    // Post-compaction reads remain identical
    const afterNow = t0 + 5000 * 5 + 500;
    assertEquivalent(tracker, reference, afterNow);
  });

  it('scales linearly for 100,000 chunks at 5,000 chunks/sec', () => {
    const tracker = new ProgressTracker();
    const t0 = 1_000_000;
    const chunks = 100_000;
    const msPerChunk = 1000 / 5000; // 0.2 ms per chunk (20,000 samples in 4,000 ms window)

    const start = performance.now();
    for (let i = 0; i < chunks; i++) {
      tracker.addBytes(16_384, t0 + i * msPerChunk);
    }
    const elapsedMs = performance.now() - start;

    expect(tracker.bytes).toBe(chunks * 16_384);
    expect(Math.round(tracker.rate(t0 + (chunks - 1) * msPerChunk))).toBe(81_920_000);
    expect(elapsedMs).toBeLessThan(250);
  });
});
