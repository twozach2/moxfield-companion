import {
  BOARD_ORDER,
  MAIN_COUNT_BOARDS,
  compareStrings,
  functionalCardId,
  functionalSlotKey,
  printingSlotKey,
  type Board,
  type Finish,
  type NormalizedCardSlot,
} from '@moxfield-companion/domain';

export interface SlotSummary {
  board: Board;
  quantity: number;
  rawName: string;
  functionalId: string;
  unresolved: boolean;
  setCode: string | null;
  collectorNumber: string | null;
  finish: Finish;
  language: string | null;
}

export interface QuantityChange {
  board: Board;
  rawName: string;
  functionalId: string;
  unresolved: boolean;
  before: number;
  after: number;
  printingBefore: string | null;
  printingAfter: string | null;
}

export interface PrintingChange {
  board: Board;
  rawName: string;
  functionalId: string;
  unresolved: boolean;
  before: string;
  after: string;
}

export interface BoardTotals {
  board: Board;
  distinct: number;
  quantity: number;
}

export interface RevisionDiff {
  functional: {
    added: SlotSummary[];
    removed: SlotSummary[];
    quantityChanged: QuantityChange[];
  };
  printingChanges: PrintingChange[];
  totalsBefore: BoardTotals[];
  totalsAfter: BoardTotals[];
  mainCountBefore: number;
  mainCountAfter: number;
  summary: {
    functionalChangeCount: number;
    cosmeticChangeCount: number;
  };
}

/** Human-readable printing description, e.g. "STA 22 (foil)". */
export function printingLabel(
  slot: Pick<NormalizedCardSlot, 'setCode' | 'collectorNumber' | 'finish' | 'language'>,
): string {
  const parts: string[] = [];
  if (slot.setCode !== null || slot.collectorNumber !== null) {
    parts.push(`${slot.setCode ?? '(set?)'} ${slot.collectorNumber ?? '(no number)'}`.trim());
  }
  if (slot.finish !== 'unknown') {
    parts.push(`(${slot.finish})`);
  }
  if (slot.language !== null) {
    parts.push(`[${slot.language}]`);
  }
  if (parts.length === 0) {
    return '(unspecified printing)';
  }
  return parts.join(' ');
}

function toSummary(slot: NormalizedCardSlot): SlotSummary {
  return {
    board: slot.board,
    quantity: slot.quantity,
    rawName: slot.rawName,
    functionalId: functionalCardId(slot),
    unresolved: slot.oracleId === null,
    setCode: slot.setCode,
    collectorNumber: slot.collectorNumber,
    finish: slot.finish,
    language: slot.language,
  };
}

function summarySort(a: SlotSummary, b: SlotSummary): number {
  return (
    BOARD_ORDER.indexOf(a.board) - BOARD_ORDER.indexOf(b.board) ||
    compareStrings(a.functionalId, b.functionalId) ||
    compareStrings(a.rawName, b.rawName)
  );
}

function groupByFunctional(
  slots: readonly NormalizedCardSlot[],
): Map<string, NormalizedCardSlot[]> {
  const groups = new Map<string, NormalizedCardSlot[]>();
  for (const slot of slots) {
    const key = functionalSlotKey(slot);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [slot]);
    } else {
      group.push(slot);
    }
  }
  return groups;
}

function multiset(keys: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function computeTotals(slots: readonly NormalizedCardSlot[]): BoardTotals[] {
  const byBoard = new Map<Board, { distinct: number; quantity: number }>();
  for (const slot of slots) {
    const entry = byBoard.get(slot.board) ?? { distinct: 0, quantity: 0 };
    entry.distinct += 1;
    entry.quantity += slot.quantity;
    byBoard.set(slot.board, entry);
  }
  return BOARD_ORDER.filter((board) => byBoard.has(board)).map((board) => ({
    board,
    distinct: byBoard.get(board)!.distinct,
    quantity: byBoard.get(board)!.quantity,
  }));
}

function mainCount(slots: readonly NormalizedCardSlot[]): number {
  return slots
    .filter((slot) => MAIN_COUNT_BOARDS.includes(slot.board))
    .reduce((sum, slot) => sum + slot.quantity, 0);
}

/**
 * Deterministic two-revision diff (PLAN.md §13.1 "Quantity and printing
 * diffs"). Functional changes are identity-level (added/removed cards,
 * quantity changes); printing changes keep the functional identity fixed and
 * only swap editions, finishes or languages.
 */
export function diffRevisionSlots(
  before: readonly NormalizedCardSlot[],
  after: readonly NormalizedCardSlot[],
): RevisionDiff {
  const beforeGroups = groupByFunctional(before);
  const afterGroups = groupByFunctional(after);
  const keys = [...new Set([...beforeGroups.keys(), ...afterGroups.keys()])].sort(compareStrings);

  const added: SlotSummary[] = [];
  const removed: SlotSummary[] = [];
  const quantityChanged: QuantityChange[] = [];
  const printingChanges: PrintingChange[] = [];

  for (const key of keys) {
    const beforeGroup = beforeGroups.get(key) ?? [];
    const afterGroup = afterGroups.get(key) ?? [];
    if (beforeGroup.length === 0) {
      added.push(...afterGroup.map(toSummary));
      continue;
    }
    if (afterGroup.length === 0) {
      removed.push(...beforeGroup.map(toSummary));
      continue;
    }
    const quantityBefore = beforeGroup.reduce((sum, slot) => sum + slot.quantity, 0);
    const quantityAfter = afterGroup.reduce((sum, slot) => sum + slot.quantity, 0);
    const representative = afterGroup[0] ?? beforeGroup[0]!;
    if (quantityBefore !== quantityAfter) {
      quantityChanged.push({
        board: representative.board,
        rawName: representative.rawName,
        functionalId: functionalCardId(representative),
        unresolved: representative.oracleId === null,
        before: quantityBefore,
        after: quantityAfter,
        printingBefore: beforeGroup.length === 1 ? printingLabel(beforeGroup[0]!) : null,
        printingAfter: afterGroup.length === 1 ? printingLabel(afterGroup[0]!) : null,
      });
      continue;
    }
    // Same functional identity and quantity: compare printing multisets.
    // Equal total quantities imply equal removed/added copy counts, so every
    // change pairs into a before -> after printing swap (deterministically
    // ordered within the identity).
    const beforeCounts = multiset(beforeGroup.map(printingSlotKey));
    const afterCounts = multiset(afterGroup.map(printingSlotKey));
    const sampleFor = new Map<string, NormalizedCardSlot>();
    for (const slot of [...beforeGroup, ...afterGroup]) {
      sampleFor.set(printingSlotKey(slot), slot);
    }
    const removedKeys: string[] = [];
    const addedKeys: string[] = [];
    for (const [printingKey, count] of beforeCounts) {
      const delta = count - (afterCounts.get(printingKey) ?? 0);
      for (let i = 0; i < delta; i++) {
        removedKeys.push(printingKey);
      }
    }
    for (const [printingKey, count] of afterCounts) {
      const delta = count - (beforeCounts.get(printingKey) ?? 0);
      for (let i = 0; i < delta; i++) {
        addedKeys.push(printingKey);
      }
    }
    removedKeys.sort(compareStrings);
    addedKeys.sort(compareStrings);
    const pairs = Math.min(removedKeys.length, addedKeys.length);
    for (let i = 0; i < pairs; i++) {
      printingChanges.push({
        board: representative.board,
        rawName: representative.rawName,
        functionalId: functionalCardId(representative),
        unresolved: representative.oracleId === null,
        before: printingLabel(sampleFor.get(removedKeys[i]!)!),
        after: printingLabel(sampleFor.get(addedKeys[i]!)!),
      });
    }
  }

  added.sort(summarySort);
  removed.sort(summarySort);
  quantityChanged.sort(
    (a, b) =>
      BOARD_ORDER.indexOf(a.board) - BOARD_ORDER.indexOf(b.board) ||
      compareStrings(a.functionalId, b.functionalId),
  );
  printingChanges.sort(
    (a, b) =>
      BOARD_ORDER.indexOf(a.board) - BOARD_ORDER.indexOf(b.board) ||
      compareStrings(a.functionalId, b.functionalId) ||
      compareStrings(a.before, b.before) ||
      compareStrings(a.after, b.after),
  );

  const functionalChangeCount = added.length + removed.length + quantityChanged.length;
  return {
    functional: { added, removed, quantityChanged },
    printingChanges,
    totalsBefore: computeTotals(before),
    totalsAfter: computeTotals(after),
    mainCountBefore: mainCount(before),
    mainCountAfter: mainCount(after),
    summary: {
      functionalChangeCount,
      cosmeticChangeCount: printingChanges.length,
    },
  };
}
