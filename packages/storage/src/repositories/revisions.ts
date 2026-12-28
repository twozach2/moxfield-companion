import { eq, inArray, sql } from 'drizzle-orm';
import { newId } from '@moxfield-companion/domain';
import type { NormalizedCardSlot } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import type { DeckCardRow, DeckRevisionRow } from '../schema.js';
import { deckCards, deckObservations, deckRevisions } from '../schema.js';

export function findRevisionByContent(
  db: DbExecutor,
  deckId: string,
  contentHash: string,
  normalizationVersion: string,
): DeckRevisionRow | undefined {
  return db
    .select()
    .from(deckRevisions)
    .where(
      sql`${deckRevisions.deckId} = ${deckId} AND ${deckRevisions.contentHash} = ${contentHash}
          AND ${deckRevisions.normalizationVersion} = ${normalizationVersion}`,
    )
    .get();
}

export function getRevision(db: DbExecutor, revisionId: string): DeckRevisionRow | undefined {
  return db.select().from(deckRevisions).where(eq(deckRevisions.id, revisionId)).get();
}

export interface NewRevisionInput {
  id?: string;
  deckId: string;
  contentHash: string;
  functionalHash: string;
  printingHash: string;
  sourceUpdatedAt: string | null;
  observedAt: string;
  normalizationVersion: string;
  rawRef: string | null;
  completeness: string;
}

export function insertRevision(db: DbExecutor, input: NewRevisionInput): DeckRevisionRow {
  const row: DeckRevisionRow = {
    id: input.id ?? newId(),
    deckId: input.deckId,
    contentHash: input.contentHash,
    functionalHash: input.functionalHash,
    printingHash: input.printingHash,
    sourceUpdatedAt: input.sourceUpdatedAt,
    observedAt: input.observedAt,
    normalizationVersion: input.normalizationVersion,
    rawRef: input.rawRef,
    completeness: input.completeness,
  };
  db.insert(deckRevisions).values(row).run();
  return row;
}

export function insertRevisionCards(
  db: DbExecutor,
  revisionId: string,
  slots: readonly NormalizedCardSlot[],
): void {
  const rows: DeckCardRow[] = slots.map((slot) => ({
    id: newId(),
    revisionId,
    board: slot.board,
    quantity: slot.quantity,
    oracleId: slot.oracleId,
    printingId: slot.printingId,
    rawName: slot.rawName,
    canonicalName: slot.canonicalName,
    setCode: slot.setCode,
    collectorNumber: slot.collectorNumber,
    finish: slot.finish,
    language: slot.language,
    sourceCardId: slot.sourceCardId,
    tagsJson: JSON.stringify(slot.tags),
  }));
  if (rows.length > 0) {
    db.insert(deckCards).values(rows).run();
  }
}

/**
 * Revision cards in canonical insertion order (slots are inserted sorted, so
 * rowid order is deterministic).
 */
export function getRevisionCards(db: DbExecutor, revisionId: string): DeckCardRow[] {
  return db.select().from(deckCards).where(eq(deckCards.revisionId, revisionId)).all();
}

/** Revisions by id in one statement; the set-based alternative to getRevision loops. */
export function listRevisionsByIds(
  db: DbExecutor,
  revisionIds: readonly string[],
): DeckRevisionRow[] {
  if (revisionIds.length === 0) {
    return [];
  }
  return db
    .select()
    .from(deckRevisions)
    .where(inArray(deckRevisions.id, [...revisionIds]))
    .all();
}

/**
 * One grouped COUNT per deck: the set-based replacement for calling
 * `countRevisions` (or `listRevisionsChronologically().length`) per deck.
 */
export function countRevisionsByDeck(db: DbExecutor): Array<{ deckId: string; n: number }> {
  return db
    .select({ deckId: deckRevisions.deckId, n: sql<number>`COUNT(*)` })
    .from(deckRevisions)
    .groupBy(deckRevisions.deckId)
    .all();
}

/**
 * Cards for many revisions in one statement. Rows are returned in global
 * rowid order, which preserves each revision's canonical insertion order
 * (slots are inserted sorted), so grouping by revisionId in the caller
 * reproduces exactly what `getRevisionCards` returns per revision.
 */
export function getRevisionCardsForRevisions(
  db: DbExecutor,
  revisionIds: readonly string[],
): DeckCardRow[] {
  if (revisionIds.length === 0) {
    return [];
  }
  return db
    .select()
    .from(deckCards)
    .where(inArray(deckCards.revisionId, [...revisionIds]))
    .orderBy(sql`rowid`)
    .all();
}

/**
 * Revisions of a deck ordered chronologically by their first observation.
 * A revision that was reverted away from and later re-observed keeps its
 * original first-seen position (PLAN.md §6.3). When two revisions were first
 * observed within the same instant, the source's own version timestamp breaks
 * the tie so ordering never depends on generated ids.
 */
export function listRevisionsChronologically(
  db: DbExecutor,
  deckId: string,
): Array<DeckRevisionRow & { firstSeenAt: string }> {
  const rows = db
    .all<{
      id: string;
      deck_id: string;
      content_hash: string;
      functional_hash: string;
      printing_hash: string;
      source_updated_at: string | null;
      observed_at: string;
      normalization_version: string;
      raw_ref: string | null;
      completeness: string;
      first_seen_at: string;
    }>(
      sql`
      SELECT r.*,
             COALESCE((SELECT MIN(o.observed_at) FROM deck_observations o WHERE o.revision_id = r.id),
                      r.observed_at) AS first_seen_at
      FROM deck_revisions r
      WHERE r.deck_id = ${deckId}
      ORDER BY first_seen_at ASC, r.source_updated_at ASC NULLS LAST, r.observed_at ASC, r.id ASC
    `,
    )
    .map((row) => ({
      id: row.id,
      deckId: row.deck_id,
      contentHash: row.content_hash,
      functionalHash: row.functional_hash,
      printingHash: row.printing_hash,
      sourceUpdatedAt: row.source_updated_at,
      observedAt: row.observed_at,
      normalizationVersion: row.normalization_version,
      rawRef: row.raw_ref,
      completeness: row.completeness,
      firstSeenAt: row.first_seen_at,
    }));
  return rows;
}

export function countRevisions(db: DbExecutor, deckId: string): number {
  const row = db
    .select({ n: sql<number>`COUNT(*)` })
    .from(deckRevisions)
    .where(eq(deckRevisions.deckId, deckId))
    .get();
  return row?.n ?? 0;
}

/**
 * Most recent observation whose revision differs from the current one; this
 * is the natural "previous" side of a diff, even across reversions.
 */
export function findPreviousRevisionId(
  db: DbExecutor,
  deckId: string,
  currentRevisionId: string,
): string | undefined {
  const row = db
    .all<{ revision_id: string }>(
      sql`
      SELECT o.revision_id
      FROM deck_observations o
      WHERE o.deck_id = ${deckId}
        AND o.revision_id IS NOT NULL
        AND o.revision_id <> ${currentRevisionId}
      ORDER BY o.observed_at DESC, o.rowid DESC
      LIMIT 1
    `,
    )
    .at(0);
  return row?.revision_id;
}

export function revisionExists(db: DbExecutor, revisionId: string): boolean {
  return getRevision(db, revisionId) !== undefined;
}

export { deckObservations };
