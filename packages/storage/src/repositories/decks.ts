import { and, eq } from 'drizzle-orm';
import { newId } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import type { DeckMetadataRow, DeckRow } from '../schema.js';
import { deckMetadata, decks } from '../schema.js';

export type DeckLookup = { deckId: string } | { source: string; externalId: string };

export function findDeck(db: DbExecutor, key: DeckLookup): DeckRow | undefined {
  if ('deckId' in key) {
    return db.select().from(decks).where(eq(decks.id, key.deckId)).get();
  }
  return db
    .select()
    .from(decks)
    .where(and(eq(decks.source, key.source), eq(decks.externalId, key.externalId)))
    .get();
}

export interface UpsertDeckInput {
  source: string;
  externalId: string;
  name: string;
  format: string | null;
  visibility: string;
  sourceUrl: string | null;
  lastSeenAt: string;
}

/** Upsert on (source, external_id). Local metadata tables are untouched. */
export function upsertDeck(db: DbExecutor, input: UpsertDeckInput): DeckRow {
  const existing = findDeck(db, { source: input.source, externalId: input.externalId });
  if (existing) {
    db.update(decks)
      .set({
        name: input.name,
        format: input.format,
        visibility: input.visibility,
        sourceUrl: input.sourceUrl,
        lastSeenAt: input.lastSeenAt,
      })
      .where(eq(decks.id, existing.id))
      .run();
    return { ...existing, ...input };
  }
  const row: DeckRow = {
    id: newId(),
    source: input.source,
    externalId: input.externalId,
    name: input.name,
    visibility: input.visibility,
    format: input.format,
    sourceUrl: input.sourceUrl,
    status: 'active',
    currentRevisionId: null,
    lastSeenAt: input.lastSeenAt,
    lastSuccessAt: null,
    createdAt: new Date().toISOString(),
  };
  db.insert(decks).values(row).run();
  return row;
}

export function setDeckCurrentRevision(
  db: DbExecutor,
  deckId: string,
  currentRevisionId: string | null,
  lastSuccessAt: string | null,
): void {
  db.update(decks).set({ currentRevisionId, lastSuccessAt }).where(eq(decks.id, deckId)).run();
}

export function setDeckStatus(db: DbExecutor, deckId: string, status: string): void {
  db.update(decks).set({ status }).where(eq(decks.id, deckId)).run();
}

export function listDecks(db: DbExecutor): DeckRow[] {
  return db.select().from(decks).all();
}

export interface DeckMetadataInput {
  familyId: string | null;
  targetBracket: number | null;
  buildStatus: string;
  budgetCents: number | null;
  notes: string | null;
  labels: string[];
}

/**
 * Manifest imports replace these user-declared fields; upstream sync must
 * never call this (PLAN.md §6.2: local data is not overwritten by sync).
 */
export function upsertDeckMetadata(
  db: DbExecutor,
  deckId: string,
  metadata: DeckMetadataInput,
): DeckMetadataRow {
  const row: DeckMetadataRow = {
    deckId,
    familyId: metadata.familyId,
    labelsJson: JSON.stringify(metadata.labels),
    targetBracket: metadata.targetBracket,
    buildStatus: metadata.buildStatus,
    budgetCents: metadata.budgetCents,
    notes: metadata.notes,
    updatedAt: new Date().toISOString(),
  };
  db.insert(deckMetadata)
    .values(row)
    .onConflictDoUpdate({ target: deckMetadata.deckId, set: row })
    .run();
  return row;
}

export function getDeckMetadata(db: DbExecutor, deckId: string): DeckMetadataRow | undefined {
  return db.select().from(deckMetadata).where(eq(deckMetadata.deckId, deckId)).get();
}

/**
 * All local metadata rows in one statement (the table is keyed by deck id and
 * only holds rows for decks that declared metadata); enables set-based
 * library summaries instead of a `getDeckMetadata` call per deck.
 */
export function listDeckMetadata(db: DbExecutor): DeckMetadataRow[] {
  return db.select().from(deckMetadata).all();
}
