import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const decks = sqliteTable(
  'decks',
  {
    id: text('id').primaryKey(),
    source: text('source').notNull(),
    externalId: text('external_id').notNull(),
    name: text('name').notNull(),
    visibility: text('visibility').notNull(),
    format: text('format'),
    sourceUrl: text('source_url'),
    status: text('status').notNull().default('active'),
    /**
     * Current committed revision pointer, maintained transactionally by the
     * ingest service. Deliberately not an FK: the circular reference
     * (revisions -> decks) is enforced by the service instead.
     */
    currentRevisionId: text('current_revision_id'),
    lastSeenAt: text('last_seen_at'),
    lastSuccessAt: text('last_success_at'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('decks_source_external_uq').on(t.source, t.externalId),
    index('decks_format_status_idx').on(t.format, t.status),
  ],
);

export const deckMetadata = sqliteTable('deck_metadata', {
  deckId: text('deck_id')
    .primaryKey()
    .references(() => decks.id, { onDelete: 'cascade' }),
  familyId: text('family_id'),
  labelsJson: text('labels_json').notNull().default('[]'),
  targetBracket: integer('target_bracket'),
  buildStatus: text('build_status').notNull().default('unknown'),
  budgetCents: integer('budget_cents'),
  notes: text('notes'),
  updatedAt: text('updated_at').notNull(),
});

export const deckRevisions = sqliteTable(
  'deck_revisions',
  {
    id: text('id').primaryKey(),
    deckId: text('deck_id')
      .notNull()
      .references(() => decks.id, { onDelete: 'cascade' }),
    /** Full content hash (printing level); revision deduplication key. */
    contentHash: text('content_hash').notNull(),
    functionalHash: text('functional_hash').notNull(),
    printingHash: text('printing_hash').notNull(),
    sourceUpdatedAt: text('source_updated_at'),
    observedAt: text('observed_at').notNull(),
    normalizationVersion: text('normalization_version').notNull(),
    rawRef: text('raw_ref'),
    completeness: text('completeness').notNull().default('complete'),
  },
  (t) => [
    uniqueIndex('deck_revisions_content_uq').on(t.deckId, t.contentHash, t.normalizationVersion),
    index('deck_revisions_deck_observed_idx').on(t.deckId, t.observedAt),
    index('deck_revisions_functional_idx').on(t.functionalHash),
  ],
);

export const deckCards = sqliteTable(
  'deck_cards',
  {
    id: text('id').primaryKey(),
    revisionId: text('revision_id')
      .notNull()
      .references(() => deckRevisions.id, { onDelete: 'cascade' }),
    board: text('board').notNull(),
    quantity: integer('quantity').notNull(),
    oracleId: text('oracle_id'),
    printingId: text('printing_id'),
    rawName: text('raw_name').notNull(),
    canonicalName: text('canonical_name'),
    setCode: text('set_code'),
    collectorNumber: text('collector_number'),
    finish: text('finish').notNull().default('unknown'),
    language: text('language'),
    sourceCardId: text('source_card_id'),
    tagsJson: text('tags_json').notNull().default('[]'),
  },
  (t) => [
    check('deck_cards_quantity_positive', sql`${t.quantity} > 0`),
    index('deck_cards_revision_idx').on(t.revisionId),
    index('deck_cards_oracle_revision_idx').on(t.oracleId, t.revisionId),
    index('deck_cards_printing_idx').on(t.printingId),
  ],
);

export const deckObservations = sqliteTable(
  'deck_observations',
  {
    /**
     * Deterministic id over (deck, revision, observedAt, source) so repeated
     * imports of the same snapshot never duplicate chronology entries.
     */
    id: text('id').primaryKey(),
    deckId: text('deck_id')
      .notNull()
      .references(() => decks.id, { onDelete: 'cascade' }),
    revisionId: text('revision_id').references(() => deckRevisions.id, { onDelete: 'cascade' }),
    observedAt: text('observed_at').notNull(),
    source: text('source').notNull(),
    warningsJson: text('warnings_json').notNull().default('[]'),
  },
  (t) => [index('deck_observations_deck_observed_idx').on(t.deckId, t.observedAt)],
);

/** Local key/value facts (e.g. expectedDeckCount reconciliation target). */
export const librarySettings = sqliteTable('library_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const syncRuns = sqliteTable(
  'sync_runs',
  {
    id: text('id').primaryKey(),
    source: text('source').notNull(),
    /** running | complete | partial | blocked | failed (PLAN.md §7.2). */
    status: text('status').notNull(),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    errorCode: text('error_code'),
    discoveredCount: integer('discovered_count').notNull().default(0),
    fetchedCount: integer('fetched_count').notNull().default(0),
    unchangedCount: integer('unchanged_count').notNull().default(0),
    skippedCount: integer('skipped_count').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    notSeenCount: integer('not_seen_count').notNull().default(0),
    warningsJson: text('warnings_json').notNull().default('[]'),
  },
  (t) => [index('sync_runs_source_started_idx').on(t.source, t.startedAt)],
);

export const syncItems = sqliteTable(
  'sync_items',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => syncRuns.id, { onDelete: 'cascade' }),
    deckId: text('deck_id'),
    externalId: text('external_id').notNull(),
    /** fetched | unchanged | skipped | failed | not_seen */
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(1),
    errorCode: text('error_code'),
    message: text('message'),
    observedAt: text('observed_at').notNull(),
  },
  (t) => [index('sync_items_run_idx').on(t.runId), index('sync_items_deck_idx').on(t.deckId)],
);

export type DeckRow = typeof decks.$inferSelect;
export type DeckMetadataRow = typeof deckMetadata.$inferSelect;
export type DeckRevisionRow = typeof deckRevisions.$inferSelect;
export type DeckCardRow = typeof deckCards.$inferSelect;
export type DeckObservationRow = typeof deckObservations.$inferSelect;
export type SyncRunRow = typeof syncRuns.$inferSelect;
export type SyncItemRow = typeof syncItems.$inferSelect;
