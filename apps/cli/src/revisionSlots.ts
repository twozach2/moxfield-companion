import type { NormalizedCardSlot } from '@moxfield-companion/domain';
import type { DeckCardRow } from '@moxfield-companion/storage';

/** Convert a persisted revision card to the shape used by canonical deck diffs. */
export function rowToSlot(row: DeckCardRow): NormalizedCardSlot {
  let tags: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.tagsJson);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((tag): tag is string => typeof tag === 'string');
    }
  } catch {
    tags = [];
  }
  return {
    board: row.board as NormalizedCardSlot['board'],
    quantity: row.quantity,
    rawName: row.rawName,
    canonicalName: row.canonicalName,
    oracleId: row.oracleId,
    printingId: row.printingId,
    sourceCardId: row.sourceCardId,
    setCode: row.setCode,
    collectorNumber: row.collectorNumber,
    finish: row.finish as NormalizedCardSlot['finish'],
    language: row.language,
    tags,
  };
}
