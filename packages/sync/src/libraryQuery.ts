import { BOARD_ORDER, notFound } from '@moxfield-companion/domain';
import type { DeckSummary } from '@moxfield-companion/contracts';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import type {
  DeckCardRow,
  DeckObservationRow,
  DeckRevisionRow,
  DeckRow,
} from '@moxfield-companion/storage';
import {
  countRevisionsByDeck,
  findDeck,
  getDeckMetadata,
  getRevision,
  getRevisionCards,
  getRevisionCardsForRevisions,
  listDeckMetadata,
  listDecks,
  listObservations,
  listRevisionsChronologically,
  listRevisionsByIds,
} from '@moxfield-companion/storage';

/** Resolve a CLI --id reference: deck UUID, "import:<key>", or local key. */
export function resolveDeckRow(handle: DatabaseHandle, ref: string): DeckRow | undefined {
  const byId = findDeck(handle.db, { deckId: ref });
  if (byId !== undefined) {
    return byId;
  }
  const importPrefixed = ref.startsWith('import:') ? ref.slice('import:'.length) : null;
  const direct = findDeck(handle.db, { source: 'import', externalId: importPrefixed ?? ref });
  if (direct !== undefined) {
    return direct;
  }
  return undefined;
}

export function resolveRevisionRef(
  handle: DatabaseHandle,
  deckId: string,
  ref: string,
): DeckRevisionRow {
  const revisions = listRevisionsChronologically(handle.db, deckId);
  const exact = revisions.find((revision) => revision.id === ref);
  if (exact !== undefined) {
    return exact;
  }
  // Integer refs always mean the 1-based ordinal: a short numeric string like
  // "1" would otherwise accidentally prefix-match a random revision UUID and
  // silently resolve to the wrong revision.
  const ordinal = Number.parseInt(ref, 10);
  if (
    /^\d+$/.test(ref) &&
    Number.isInteger(ordinal) &&
    ordinal >= 1 &&
    ordinal <= revisions.length
  ) {
    return revisions[ordinal - 1]!;
  }
  const prefixed = revisions.filter((revision) => revision.id.startsWith(ref));
  if (prefixed.length === 1) {
    return prefixed[0]!;
  }
  throw notFound(
    `revision "${ref}" not found for deck ${deckId} (use a revision id, unique id prefix, or 1-based ordinal)`,
  );
}

export interface DeckDetail {
  deck: DeckRow;
  metadata: ReturnType<typeof getDeckMetadata>;
  revision: DeckRevisionRow | null;
  cards: DeckCardRow[];
  warnings: string[];
  revisionCount: number;
}

function summaryFor(
  deck: DeckRow,
  revision: DeckRevisionRow | null,
  cards: DeckCardRow[],
  metadata: ReturnType<typeof getDeckMetadata>,
  revisionCount: number,
): DeckSummary {
  const mainCount = cards
    .filter((card) => card.board === 'commanders' || card.board === 'mainboard')
    .reduce((sum, card) => sum + card.quantity, 0);
  const totalQuantity = cards.reduce((sum, card) => sum + card.quantity, 0);
  return {
    deckId: deck.id,
    externalId: deck.externalId,
    name: deck.name,
    format: deck.format,
    visibility: deck.visibility as DeckSummary['visibility'],
    status: deck.status as DeckSummary['status'],
    buildStatus: (metadata?.buildStatus ?? 'unknown') as DeckSummary['buildStatus'],
    targetBracket: metadata?.targetBracket ?? null,
    familyId: metadata?.familyId ?? null,
    mainCount,
    totalQuantity,
    unresolvedCount: cards.filter((card) => card.oracleId === null).length,
    revisionCount,
    currentRevisionId: deck.currentRevisionId,
    currentRevisionObservedAt: revision?.observedAt ?? null,
    lastSeenAt: deck.lastSeenAt,
  };
}

/** Read model for `decks list`: every deck with current-revision aggregates. */
export function getLibrarySummaries(
  handle: DatabaseHandle,
  filter: { format?: string } = {},
): DeckSummary[] {
  const rows = [...listDecks(handle.db)].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  // Set-based read model: a constant number of statements regardless of
  // library size. The per-deck summarizeDeck loop this replaces issued four
  // queries per deck (the classic N+1 shape); the query-count regression
  // test in libraryQuery.test.ts fails if per-row statements creep back in.
  const currentRevisionIds = [
    ...new Set(
      rows.map((deck) => deck.currentRevisionId).filter((id): id is string => id !== null),
    ),
  ];
  const metadataByDeckId = new Map(listDeckMetadata(handle.db).map((row) => [row.deckId, row]));
  const revisionById = new Map(
    listRevisionsByIds(handle.db, currentRevisionIds).map((row) => [row.id, row]),
  );
  const revisionCountByDeckId = new Map(
    countRevisionsByDeck(handle.db).map((row) => [row.deckId, row.n]),
  );
  const cardsByRevisionId = new Map<string, DeckCardRow[]>();
  for (const card of getRevisionCardsForRevisions(handle.db, currentRevisionIds)) {
    const bucket = cardsByRevisionId.get(card.revisionId);
    if (bucket === undefined) {
      cardsByRevisionId.set(card.revisionId, [card]);
    } else {
      bucket.push(card);
    }
  }
  const summaries: DeckSummary[] = [];
  for (const deck of rows) {
    if (filter.format !== undefined && deck.format !== filter.format) {
      continue;
    }
    const revision =
      deck.currentRevisionId !== null ? (revisionById.get(deck.currentRevisionId) ?? null) : null;
    const cards = revision !== null ? (cardsByRevisionId.get(revision.id) ?? []) : [];
    summaries.push(
      summaryFor(
        deck,
        revision,
        cards,
        metadataByDeckId.get(deck.id),
        revisionCountByDeckId.get(deck.id) ?? 0,
      ),
    );
  }
  return summaries;
}

/** Read model summary for one deck by row. */
export function summarizeDeck(handle: DatabaseHandle, deck: DeckRow): DeckSummary {
  const metadata = getDeckMetadata(handle.db, deck.id);
  const revision =
    deck.currentRevisionId !== null ? getRevision(handle.db, deck.currentRevisionId) : undefined;
  const cards = revision !== undefined ? getRevisionCards(handle.db, revision.id) : [];
  const revisionCount = listRevisionsChronologically(handle.db, deck.id).length;
  return summaryFor(deck, revision ?? null, cards, metadata, revisionCount);
}

/** Summary for a single deck id. */
export function getDeckSummary(handle: DatabaseHandle, deckId: string): DeckSummary {
  const deck = findDeck(handle.db, { deckId });
  if (deck === undefined) {
    throw notFound(`deck not found: ${deckId}`);
  }
  return summarizeDeck(handle, deck);
}

/** Read model for `deck show` (optionally a specific revision). */
export function getDeckDetail(
  handle: DatabaseHandle,
  deck: DeckRow,
  revisionRef?: string,
): DeckDetail {
  let revision: DeckRevisionRow | null;
  if (revisionRef !== undefined) {
    revision = resolveRevisionRef(handle, deck.id, revisionRef);
  } else {
    revision =
      deck.currentRevisionId !== null
        ? (getRevision(handle.db, deck.currentRevisionId) ?? null)
        : null;
  }
  const cards = revision !== null ? getRevisionCards(handle.db, revision.id) : [];
  const warnings = latestWarningsFor(handle, deck.id, revision?.id ?? null);
  const revisionCount = listRevisionsChronologically(handle.db, deck.id).length;
  return {
    deck,
    metadata: getDeckMetadata(handle.db, deck.id),
    revision,
    cards,
    warnings,
    revisionCount,
  };
}

function latestWarningsFor(
  handle: DatabaseHandle,
  deckId: string,
  revisionId: string | null,
): string[] {
  const matching: DeckObservationRow[] = listObservations(handle.db, deckId).filter(
    (observation) => observation.revisionId === revisionId,
  );
  const latest = matching.at(-1);
  if (latest === undefined) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(latest.warningsJson);
    if (Array.isArray(parsed)) {
      return parsed.filter((warning): warning is string => typeof warning === 'string');
    }
  } catch {
    // fall through
  }
  return [];
}

export function boardTotals(
  cards: DeckCardRow[],
): Array<{ board: string; distinct: number; quantity: number }> {
  const byBoard = new Map<string, { distinct: number; quantity: number }>();
  for (const card of cards) {
    const entry = byBoard.get(card.board) ?? { distinct: 0, quantity: 0 };
    entry.distinct += 1;
    entry.quantity += card.quantity;
    byBoard.set(card.board, entry);
  }
  return BOARD_ORDER.filter((board) => byBoard.has(board)).map((board) => ({
    board,
    distinct: byBoard.get(board)!.distinct,
    quantity: byBoard.get(board)!.quantity,
  }));
}
