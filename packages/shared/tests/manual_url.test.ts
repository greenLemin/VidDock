import { describe, expect, it } from 'vitest';
import { parseManualUrls } from '../src/url.ts';

describe('parseManualUrls', () => {
  it('parses a single valid http/https URL', () => {
    const res = parseManualUrls('  https://cdn.example.com/video/master.m3u8?token=abc  ');
    expect(res.validUrls).toEqual(['https://cdn.example.com/video/master.m3u8?token=abc']);
    expect(res.invalidEntries).toEqual([]);
  });

  it('parses multi-line URLs, ignores blank lines, and deduplicates exact matches', () => {
    const input = [
      'https://cdn.example.com/a.m3u8',
      '',
      '  http://cdn.example.com/b.mp4  ',
      'https://cdn.example.com/a.m3u8',
      'https://cdn.example.com/c.mpd',
    ].join('\r\n');

    const res = parseManualUrls(input);
    expect(res.validUrls).toEqual([
      'https://cdn.example.com/a.m3u8',
      'http://cdn.example.com/b.mp4',
      'https://cdn.example.com/c.mpd',
    ]);
    expect(res.invalidEntries).toEqual([]);
  });

  it('rejects non-HTTP schemes with clear validation messages', () => {
    const input = [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'blob:https://example.com/1234',
      'data:video/mp4;base64,AAAA',
      'ftp://files.example.com/video.mp4',
    ].join('\n');

    const res = parseManualUrls(input);
    expect(res.validUrls).toEqual([]);
    expect(res.invalidEntries).toHaveLength(5);
    expect(res.invalidEntries[0]!.error).toMatch(/Unsupported URL scheme "javascript:"/i);
    expect(res.invalidEntries[1]!.error).toMatch(/Unsupported URL scheme "file:"/i);
    expect(res.invalidEntries[2]!.error).toMatch(/Unsupported URL scheme "blob:"/i);
    expect(res.invalidEntries[3]!.error).toMatch(/Unsupported URL scheme "data:"/i);
    expect(res.invalidEntries[4]!.error).toMatch(/Unsupported URL scheme "ftp:"/i);
  });

  it('separates valid URLs from malformed lines in a mixed batch', () => {
    const input = ['https://cdn.example.com/valid.m3u8', 'not a url at all', 'https://cdn.example.com/video.mp4'].join(
      '\n',
    );

    const res = parseManualUrls(input);
    expect(res.validUrls).toEqual(['https://cdn.example.com/valid.m3u8', 'https://cdn.example.com/video.mp4']);
    expect(res.invalidEntries).toHaveLength(1);
    expect(res.invalidEntries[0]!.raw).toBe('not a url at all');
    expect(res.invalidEntries[0]!.error).toMatch(/Invalid URL/i);
  });
});
