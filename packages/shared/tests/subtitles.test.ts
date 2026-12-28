import { describe, expect, it } from 'vitest';
import type { SubtitleTrack } from '../src/types.ts';
import {
  convertSubtitleContent,
  matchPreferredSubtitleTrack,
  mergeVttSegments,
  normalizeVtt,
  parsePreferredSubtitleLanguages,
  stripVttHeader,
  vttToSrt,
} from '../src/subtitles.ts';

const tracks: SubtitleTrack[] = [
  { id: 'fr', label: 'French', language: 'fr-FR', url: 'https://cdn.example.com/fr.vtt', format: 'vtt' },
  {
    id: 'es-mx',
    label: 'Spanish (Mexico)',
    language: 'es-MX',
    url: 'https://cdn.example.com/es-mx.vtt',
    format: 'vtt',
  },
  { id: 'en-us', label: 'English (US)', language: 'en-US', url: 'https://cdn.example.com/en-us.vtt', format: 'vtt' },
  { id: 'en-gb', label: 'English (UK)', language: 'en-GB', url: 'https://cdn.example.com/en-gb.vtt', format: 'vtt' },
  { id: 'ja', label: 'Japanese (CC)', url: 'https://cdn.example.com/ja.vtt', format: 'vtt' },
];

describe('parsePreferredSubtitleLanguages', () => {
  it('parses, trims, normalizes underscores, lowercases, and deduplicates preserving priority order', () => {
    expect(parsePreferredSubtitleLanguages(' EN_US , es-MX , en-us , JA , , ')).toEqual(['en-us', 'es-mx', 'ja']);
  });

  it('accepts arrays and returns empty array for empty or undefined inputs', () => {
    expect(parsePreferredSubtitleLanguages(['FR', 'fr', '  de_DE  '])).toEqual(['fr', 'de-de']);
    expect(parsePreferredSubtitleLanguages(undefined)).toEqual([]);
    expect(parsePreferredSubtitleLanguages('')).toEqual([]);
  });
});

describe('matchPreferredSubtitleTrack', () => {
  it('matches exact BCP-47 tags before base-language prefix fallbacks', () => {
    expect(matchPreferredSubtitleTrack(tracks, ['en-GB'])?.id).toBe('en-gb');
    expect(matchPreferredSubtitleTrack(tracks, ['en-us'])?.id).toBe('en-us');
  });

  it('falls back to base language prefix when exact regional tag is absent', () => {
    expect(matchPreferredSubtitleTrack(tracks, ['en'])?.id).toBe('en-us');
    expect(matchPreferredSubtitleTrack(tracks, ['es'])?.id).toBe('es-mx');
    expect(matchPreferredSubtitleTrack(tracks, ['es-ES'])?.id).toBe('es-mx');
  });

  it('honors priority ordering across preferred languages', () => {
    expect(matchPreferredSubtitleTrack(tracks, ['de', 'es', 'en'])?.id).toBe('es-mx');
    expect(matchPreferredSubtitleTrack(tracks, ['ko', 'fr'])?.id).toBe('fr');
  });

  it('matches case-insensitive labels without false substring matches', () => {
    expect(matchPreferredSubtitleTrack(tracks, ['japanese'])?.id).toBe('ja');
    // "en" must NOT match "French" when no English track exists
    const frenchOnly: SubtitleTrack[] = [
      { id: 'fr-only', label: 'French', language: 'fr', url: 'https://cdn.example.com/fr.vtt', format: 'vtt' },
    ];
    expect(matchPreferredSubtitleTrack(frenchOnly, ['en'])).toBeUndefined();
  });

  it('returns undefined when preferred languages are empty or nothing matches', () => {
    expect(matchPreferredSubtitleTrack(tracks, [])).toBeUndefined();
    expect(matchPreferredSubtitleTrack(tracks, ['pt', 'it'])).toBeUndefined();
    expect(matchPreferredSubtitleTrack([], ['en'])).toBeUndefined();
  });
});

describe('VTT and SRT conversion utilities', () => {
  it('strips BOM and WebVTT headers including X-TIMESTAMP-MAP', () => {
    const seg =
      '\uFEFFWEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n00:00:01.000 --> 00:00:03.000\nHello';
    expect(stripVttHeader(seg)).toBe('00:00:01.000 --> 00:00:03.000\nHello');
  });

  it('merges multiple HLS VTT segments under a single WEBVTT header', () => {
    const merged = mergeVttSegments([
      'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nFirst cue',
      'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0\n\n00:00:02.000 --> 00:00:04.000\nSecond cue',
    ]);
    expect(merged).toBe(
      'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nFirst cue\n\n00:00:02.000 --> 00:00:04.000\nSecond cue\n',
    );
  });

  it('converts WebVTT edge cases cleanly to valid SRT', () => {
    const vtt = [
      '\uFEFFWEBVTT - Lecture Captions',
      'Kind: captions',
      'Language: en',
      '',
      'NOTE This comment block should be skipped',
      '',
      'STYLE',
      '::cue { color: white; }',
      '',
      'REGION',
      'id:bottom',
      '',
      'cue-1',
      '01:02.500 --> 01:05.000 align:start position:10%',
      '<v Prof. Smith>Welcome &amp; <i>hello</i> <00:01:03.000>world</v>',
      '',
      '1:02:03.400 --> 1:02:05.800 line:90%',
      '<c.yellow>Line 1</c>\r\nLine 2 &lt;ok&gt;',
      '',
      '00:03:00.000 --> 00:03:01.000',
      '   ',
    ].join('\r\n');

    const srt = vttToSrt(vtt);
    expect(srt).toBe(
      [
        '1',
        '00:01:02,500 --> 00:01:05,000',
        'Welcome & <i>hello</i> world',
        '',
        '2',
        '01:02:03,400 --> 01:02:05,800',
        'Line 1',
        'Line 2 <ok>',
        '',
      ].join('\n'),
    );
  });

  it('converts SRT to VTT and dispatches via convertSubtitleContent', () => {
    const srt = '1\n00:00:01,250 --> 00:00:03,500\nHello from SRT\n';
    expect(normalizeVtt(srt)).toBe('WEBVTT\n\n1\n00:00:01.250 --> 00:00:03.500\nHello from SRT\n');
    expect(convertSubtitleContent(srt, 'vtt')).toContain('WEBVTT');
    expect(convertSubtitleContent(srt, 'srt')).toBe('1\n00:00:01,250 --> 00:00:03,500\nHello from SRT\n');
  });
});
