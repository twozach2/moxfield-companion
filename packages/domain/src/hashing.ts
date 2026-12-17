import { createHash } from 'node:crypto';
import { boardIndex, type NormalizedCardSlot } from './types.js';
import { nameKey } from './naming.js';

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** Deterministic ordering helper (code-unit order; never locale-dependent). */
export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Deterministic JSON serialization with recursively sorted object keys.
 * Arrays keep their order; callers must sort collections before hashing.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => compareStrings(a, b));
  const fields = entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${fields.join(',')}}`;
}

/**
 * Functional identity: resolved oracle id, or a normalized name key for
 * cards whose identity has not been resolved against a catalog yet.
 */
export function functionalCardId(slot: Pick<NormalizedCardSlot, 'oracleId' | 'rawName'>): string {
  return slot.oracleId ?? `unresolved:${nameKey(slot.rawName)}`;
}

/** Identity used for aggregation and functional diffs: board + functional id. */
export function functionalSlotKey(slot: NormalizedCardSlot): string {
  return `${slot.board}|${functionalCardId(slot)}`;
}

/** Full printing identity: functional identity plus edition-level details. */
export function printingSlotKey(slot: NormalizedCardSlot): string {
  return [
    slot.board,
    functionalCardId(slot),
    slot.setCode ?? '',
    slot.collectorNumber ?? '',
    slot.finish,
    slot.language ?? '',
    slot.printingId ?? '',
    slot.sourceCardId ?? '',
  ].join('|');
}

function slotRecord(slot: NormalizedCardSlot, includePrinting: boolean): Record<string, unknown> {
  const record: Record<string, unknown> = {
    board: slot.board,
    id: functionalCardId(slot),
    quantity: slot.quantity,
  };
  if (includePrinting) {
    record.printing = {
      setCode: slot.setCode,
      collectorNumber: slot.collectorNumber,
      finish: slot.finish,
      language: slot.language,
      printingId: slot.printingId,
      sourceCardId: slot.sourceCardId,
    };
  }
  return record;
}

export function compareSlots(a: NormalizedCardSlot, b: NormalizedCardSlot): number {
  const boardDiff = boardIndex(a.board) - boardIndex(b.board);
  if (boardDiff !== 0) return boardDiff;
  const idDiff = compareStrings(functionalCardId(a), functionalCardId(b));
  if (idDiff !== 0) return idDiff;
  for (const field of ['setCode', 'collectorNumber', 'finish', 'language'] as const) {
    const av = a[field] ?? '';
    const bv = b[field] ?? '';
    if (av !== bv) return compareStrings(av, bv);
  }
  return 0;
}

export interface DeckHashes {
  /** Content identity including exact printings; used for revision deduplication. */
  printingHash: string;
  /** Content identity at functional (oracle) level; stable across cosmetic swaps. */
  functionalHash: string;
}

/**
 * Compute deck-level content hashes (PLAN.md §6.3).
 * Observed timestamps, prices and metadata are intentionally excluded.
 */
export function computeDeckHashes(slots: readonly NormalizedCardSlot[]): DeckHashes {
  const sorted = [...slots].sort(compareSlots);
  return {
    functionalHash: sha256Hex(stableStringify(sorted.map((s) => slotRecord(s, false)))),
    printingHash: sha256Hex(stableStringify(sorted.map((s) => slotRecord(s, true)))),
  };
}
