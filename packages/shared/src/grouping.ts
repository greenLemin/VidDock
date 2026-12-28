import type { MediaItem } from './types.ts';

export interface GroupedMediaItems {
  mediasiteGroups: Map<string, MediaItem[]>;
  otherItems: MediaItem[];
}

/**
 * Partitions detected media items into Mediasite presentation groups (keyed by
 * `groupId`) and standalone items so background badge counting and popup card
 * rendering stay in sync.
 */
export function groupMediaItems(items: readonly MediaItem[]): GroupedMediaItems {
  const mediasiteGroups = new Map<string, MediaItem[]>();
  const otherItems: MediaItem[] = [];

  for (const item of items) {
    if (item.source === 'mediasite' && item.groupId) {
      const group = mediasiteGroups.get(item.groupId);
      if (group) {
        group.push(item);
      } else {
        mediasiteGroups.set(item.groupId, [item]);
      }
    } else {
      otherItems.push(item);
    }
  }

  return { mediasiteGroups, otherItems };
}

/** Returns the number of user-visible cards/presentations after grouping. */
export function countGroupedMediaItems(items: readonly MediaItem[]): number {
  const { mediasiteGroups, otherItems } = groupMediaItems(items);
  return mediasiteGroups.size + otherItems.length;
}
