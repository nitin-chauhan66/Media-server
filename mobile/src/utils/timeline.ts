import type { MediaItem } from '../types/media';
import {
  extractLocalDateKey,
  formatDayHeading,
  formatMonthBubble,
  getTodayReference,
} from './format';

export type TimelineRow =
  | {
      type: 'header';
      id: string;
      dateKey: string;
      title: string;
      itemIds: string[];
    }
  | {
      type: 'media';
      id: string;
      item: MediaItem;
      mediaIndex: number;
      dateKey: string;
    };

export interface ScrubberAnchor {
  rowIndex: number;
  dateKey: string;
  label: string;
}

export interface TimelineLayout {
  rows: TimelineRow[];
  anchors: ScrubberAnchor[];
  indexById: Map<string, number>;
}

export function buildTimelineLayout(items: MediaItem[]): TimelineLayout {
  const rows: TimelineRow[] = [];
  const anchors: ScrubberAnchor[] = [];
  const indexById = new Map<string, number>();
  const todayRef = getTodayReference();

  let currentDay = '';
  let currentHeader: Extract<TimelineRow, { type: 'header' }> | null = null;
  let lastMonthKey = '';

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const dateKey = extractLocalDateKey(item.taken_at || item.created_at);

    if (dateKey !== currentDay) {
      currentDay = dateKey;
      const rowIndex = rows.length;
      currentHeader = {
        type: 'header',
        id: `hdr:${dateKey}`,
        dateKey,
        title: formatDayHeading(dateKey, todayRef),
        itemIds: [],
      };
      rows.push(currentHeader);

      const monthKey = dateKey.slice(0, 7);
      if (monthKey !== lastMonthKey) {
        lastMonthKey = monthKey;
        anchors.push({
          rowIndex,
          dateKey,
          label: formatMonthBubble(dateKey),
        });
      }
    }

    currentHeader?.itemIds.push(item.id);
    indexById.set(item.id, i);
    rows.push({
      type: 'media',
      id: item.id,
      item,
      mediaIndex: i,
      dateKey,
    });
  }

  return { rows, anchors, indexById };
}
