import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { encodeMessage, FatalProtocolError, MAX_INCOMING, MessageDecoder } from '../src/framing.ts';

function frameRaw(body: Buffer, lengthOverride?: number): Buffer {
  const header = Buffer.alloc(4);
  const len = lengthOverride ?? body.length;
  if (os.endianness() === 'LE') header.writeUInt32LE(len, 0);
  else header.writeUInt32BE(len, 0);
  return Buffer.concat([header, body]);
}

describe('MessageDecoder', () => {
  it('decodes single-chunk frames and ignores empty chunks', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    decoder.push(Buffer.alloc(0));
    expect(decoder.hasPartialFrame()).toBe(false);

    const payload = { id: 'req_1', type: 'hello', nested: { ok: true } };
    decoder.push(encodeMessage(payload));
    decoder.push(Buffer.alloc(0));

    expect(messages).toEqual([payload]);
    expect(errors).toHaveLength(0);
    expect(decoder.hasPartialFrame()).toBe(false);
    expect(decoder.isFatal()).toBe(false);
  });

  it('decodes multiple back-to-back frames delivered in one chunk', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    const expected = [
      { id: '1', type: 'a' },
      { id: '2', type: 'b', value: 123 },
      { id: '3', type: 'c', list: [1, 2, 3] },
    ];
    decoder.push(Buffer.concat(expected.map((m) => encodeMessage(m))));

    expect(messages).toEqual(expected);
    expect(errors).toHaveLength(0);
    expect(decoder.hasPartialFrame()).toBe(false);
  });

  it('decodes frames with byte-by-byte split headers and bodies', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    const expected = [
      { id: 'split_1', text: 'hello' },
      { id: 'split_2', text: 'world 🌍' },
    ];
    const stream = Buffer.concat(expected.map((m) => encodeMessage(m)));

    for (let i = 0; i < stream.length; i++) {
      decoder.push(stream.subarray(i, i + 1));
      if (i < stream.length - 1 && messages.length === 0) {
        expect(decoder.hasPartialFrame()).toBe(true);
      }
    }

    expect(messages).toEqual(expected);
    expect(errors).toHaveLength(0);
    expect(decoder.hasPartialFrame()).toBe(false);
  });

  it('handles multi-chunk payloads with trailing bytes from the next frame in the final chunk', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    const msg1 = { id: 'm1', data: 'x'.repeat(200) };
    const msg2 = { id: 'm2', data: 'y'.repeat(120) };
    const msg3 = { id: 'm3', data: 'z'.repeat(80) };
    const combined = Buffer.concat([encodeMessage(msg1), encodeMessage(msg2), encodeMessage(msg3)]);

    // Cut across boundaries so each chunk mixes tail of one frame with head of the next
    const cutPoints = [2, 3, 50, 120, encodeMessage(msg1).length + 2, encodeMessage(msg1).length + 30, combined.length];
    let prev = 0;
    for (const cut of cutPoints) {
      decoder.push(combined.subarray(prev, cut));
      prev = cut;
    }

    expect(messages).toEqual([msg1, msg2, msg3]);
    expect(errors).toHaveLength(0);
    expect(decoder.hasPartialFrame()).toBe(false);
  });

  it('compacts internal chunk queue across sustained misaligned streaming without losing frames', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    const count = 150;
    const expected = Array.from({ length: count }, (_, i) => ({ id: `seq_${i}`, n: i }));
    const stream = Buffer.concat(expected.map((m) => encodeMessage(m)));

    // Push 7-byte chunks so bufferedBytes stays non-zero across >64 consumed chunks
    for (let offset = 0; offset < stream.length; offset += 7) {
      decoder.push(stream.subarray(offset, Math.min(stream.length, offset + 7)));
    }

    expect(messages).toEqual(expected);
    expect(errors).toHaveLength(0);
    expect(decoder.hasPartialFrame()).toBe(false);
  });

  it('reports zero-length body and malformed JSON as non-fatal errors and continues decoding', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    const zeroFrame = frameRaw(Buffer.alloc(0));
    const badJsonFrame = frameRaw(Buffer.from('{not valid json', 'utf8'));
    const goodMsg = { id: 'ok', type: 'hello' };
    const goodFrame = encodeMessage(goodMsg);

    decoder.push(Buffer.concat([zeroFrame, badJsonFrame, goodFrame]));

    expect(errors).toHaveLength(2);
    expect(errors[0]).toBeInstanceOf(SyntaxError);
    expect(errors[1]).toBeInstanceOf(SyntaxError);
    expect(messages).toEqual([goodMsg]);
    expect(decoder.isFatal()).toBe(false);
    expect(decoder.hasPartialFrame()).toBe(false);
  });

  it('fails closed on oversized frames (including split headers), resets queue, and ignores subsequent pushes', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );

    const oversized = frameRaw(Buffer.from('ignored-trailing-data'), MAX_INCOMING + 1);
    // Split the 4-byte oversized header across two chunks
    decoder.push(oversized.subarray(0, 2));
    expect(decoder.hasPartialFrame()).toBe(true);
    expect(decoder.isFatal()).toBe(false);

    decoder.push(oversized.subarray(2));
    expect(decoder.isFatal()).toBe(true);
    expect(decoder.fatalError()).toBeInstanceOf(FatalProtocolError);
    expect(decoder.hasPartialFrame()).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(FatalProtocolError);
    expect(errors[0]!.message).toBe(
      `Incoming frame length ${MAX_INCOMING + 1} exceeds the ${MAX_INCOMING}-byte limit; protocol state is unrecoverable`,
    );

    // Subsequent valid frames must be ignored
    decoder.push(encodeMessage({ id: 'after_fatal', type: 'hello' }));
    expect(messages).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(decoder.hasPartialFrame()).toBe(false);
  });

  it('advances queue state before invoking onMessage so callbacks observe clean framing state', () => {
    let sawPartialInCallback = true;
    const decoder = new MessageDecoder(
      () => {
        sawPartialInCallback = decoder.hasPartialFrame();
      },
      (err) => {
        throw err;
      },
    );

    decoder.push(encodeMessage({ id: 'state_check' }));
    expect(sawPartialInCallback).toBe(false);
  });

  it('decodes a 16 MiB payload in 64 KiB chunks in linear time', () => {
    const payloadBytes = 16 * 1024 * 1024;
    const chunkSize = 64 * 1024;
    const prefix = '{"type":"blob","data":"';
    const suffix = '"}';
    const fillerLen = payloadBytes - prefix.length - suffix.length;
    const frame = frameRaw(Buffer.from(prefix + 'a'.repeat(fillerLen) + suffix, 'utf8'));

    const chunks: Buffer[] = [];
    for (let offset = 0; offset < frame.length; offset += chunkSize) {
      chunks.push(frame.subarray(offset, Math.min(frame.length, offset + chunkSize)));
    }

    let decoded: { type?: string; data?: string } | undefined;
    const decoder = new MessageDecoder(
      (msg) => {
        decoded = msg as { type?: string; data?: string };
      },
      (err) => {
        throw err;
      },
    );

    const start = performance.now();
    for (const chunk of chunks) {
      decoder.push(chunk);
    }
    const elapsedMs = performance.now() - start;

    expect(decoded?.type).toBe('blob');
    expect(decoded?.data?.length).toBe(fillerLen);
    expect(decoder.hasPartialFrame()).toBe(false);
    // Baseline quadratic concatenation took ~841 ms median; linear chunk queue completes in <100 ms.
    expect(elapsedMs).toBeLessThan(500);
  });
});
