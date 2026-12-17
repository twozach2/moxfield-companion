/**
 * Core normalized domain types shared by every layer.
 * Mirrors PLAN.md §5.1; transport and provider concerns do not belong here.
 */

export type Visibility = 'public' | 'unlisted' | 'private' | 'unknown';

export type Finish = 'nonfoil' | 'foil' | 'etched' | 'unknown';

/**
 * Canonical board order used for hashing, storage ordering and display.
 * Identity boards (commanders, companions) come first; the remaining boards
 * follow the order used in PLAN.md §5.1.
 */
export const BOARD_ORDER = [
  'commanders',
  'companions',
  'mainboard',
  'sideboard',
  'maybeboard',
  'other',
] as const;

export type Board = (typeof BOARD_ORDER)[number];

export function boardIndex(board: Board): number {
  return BOARD_ORDER.indexOf(board);
}

/** Boards that count toward the standard Commander 100-card requirement (§9.1). */
export const MAIN_COUNT_BOARDS: readonly Board[] = ['commanders', 'mainboard'];

export interface NormalizedCardSlot {
  board: Board;
  quantity: number;
  rawName: string;
  canonicalName: string | null;
  oracleId: string | null;
  printingId: string | null;
  sourceCardId: string | null;
  setCode: string | null;
  collectorNumber: string | null;
  finish: Finish;
  language: string | null;
  tags: string[];
}

export interface NormalizedDeck {
  source: string;
  externalId: string;
  name: string;
  format: string | null;
  visibility: Visibility;
  sourceUpdatedAt: string | null;
  observedAt: string;
  declaredBracket: number | null;
  sourceBracketEstimate: number | null;
  slots: NormalizedCardSlot[];
  warnings: string[];
}

/**
 * not_seen = present in the local library but absent from the most recent
 * complete discovery scan (PLAN.md §7.2; set only after a full scan).
 */
export type DeckStatus = 'active' | 'placeholder' | 'archived' | 'not_seen';

export type BuildStatus = 'planned' | 'built' | 'archived' | 'unknown';

/**
 * Version of the normalization contract (canonicalization, hashing inputs).
 * Bump whenever canonicalization changes so stored revisions stay comparable.
 */
export const NORMALIZATION_VERSION = '1';
