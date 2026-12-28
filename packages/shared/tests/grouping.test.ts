import { describe, expect, it } from 'vitest';
import type { MediaItem } from '../src/types.ts';
import { countGroupedMediaItems, groupMediaItems } from '../src/index.ts';

function makeItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'item-1',
    tabId: 1,
    kind: 'hls',
    url: 'https://example.com/stream.m3u8',
    title: 'Sample Stream',
    pageUrl: 'https://example.com/watch',
    qualities: [],
    audioTracks: [],
    subtitles: [],
    source: 'network',
    hasVideo: true,
    hasAudio: true,
    detectedAt: 1,
    ...overrides,
  };
}

describe('Shared media grouping helpers', () => {
  it('groups mediasite items by groupId and leaves standalone items in otherItems', () => {
    const msPrimary = makeItem({
      id: 'ms-1',
      source: 'mediasite',
      groupId: 'pres-abc',
      url: 'https://mediasite.edu/cam.m3u8',
    });
    const msSecondary = makeItem({
      id: 'ms-2',
      source: 'mediasite',
      groupId: 'pres-abc',
      url: 'https://mediasite.edu/slides.m3u8',
    });
    const msUngrouped = makeItem({
      id: 'ms-3',
      source: 'mediasite',
      url: 'https://mediasite.edu/single.m3u8',
    });
    const networkWithGroup = makeItem({
      id: 'net-1',
      source: 'network',
      groupId: 'not-mediasite',
      url: 'https://cdn.example.com/video.mp4',
    });

    const { mediasiteGroups, otherItems } = groupMediaItems([msPrimary, msSecondary, msUngrouped, networkWithGroup]);

    expect(mediasiteGroups.size).toBe(1);
    expect(mediasiteGroups.get('pres-abc')).toEqual([msPrimary, msSecondary]);
    expect(otherItems).toEqual([msUngrouped, networkWithGroup]);
    expect(countGroupedMediaItems([msPrimary, msSecondary, msUngrouped, networkWithGroup])).toBe(3);
  });

  it('returns 0 for empty input', () => {
    const { mediasiteGroups, otherItems } = groupMediaItems([]);
    expect(mediasiteGroups.size).toBe(0);
    expect(otherItems).toEqual([]);
    expect(countGroupedMediaItems([])).toBe(0);
  });
});
