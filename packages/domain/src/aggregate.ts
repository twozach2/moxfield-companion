import { compareStrings, printingSlotKey } from './hashing.js';
import type { NormalizedCardSlot } from './types.js';

/**
 * Merge slots that are identical at the full printing identity level within
 * the same board, summing quantities (PLAN.md §16.1 "quantity aggregation").
 * Distinct printings of the same card are never merged here; that is an
 * audit-level (functional) concern, not a storage-level one.
 */
export function aggregateSlots(slots: readonly NormalizedCardSlot[]): NormalizedCardSlot[] {
  const byKey = new Map<string, NormalizedCardSlot>();
  for (const slot of slots) {
    const key = printingSlotKey(slot);
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { ...slot, tags: [...slot.tags] });
      continue;
    }
    existing.quantity += slot.quantity;
    if (existing.canonicalName === null && slot.canonicalName !== null) {
      existing.canonicalName = slot.canonicalName;
    }
    const mergedTags = new Set([...existing.tags, ...slot.tags]);
    existing.tags = [...mergedTags].sort(compareStrings);
  }
  return [...byKey.values()];
}
