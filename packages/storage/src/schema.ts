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

/**
 * Card catalog (PLAN.md §8.1): Scryfall bulk files are validated offline and
 * atomically promoted inside a single transaction; a failed import leaves the
 * previous active version's data untouched. Content tables always hold the
 * active version's rows; catalog_versions keeps the promotion history.
 */
export const catalogVersions = sqliteTable(
  'catalog_versions',
  {
    /** Deterministic: `catalog:<source>:<digest prefix>`. */
    id: text('id').primaryKey(),
    source: text('source').notNull(),
    /** Bulk dataset kind this version was promoted from: oracle | printings | combined. */
    kind: text('kind').notNull(),
    digest: text('digest').notNull(),
    cardCount: integer('card_count').notNull().default(0),
    nameCount: integer('name_count').notNull().default(0),
    printingCount: integer('printing_count').notNull().default(0),
    /** active | superseded | failed */
    status: text('status').notNull(),
    importedAt: text('imported_at').notNull(),
  },
  (t) => [
    uniqueIndex('catalog_versions_source_kind_digest_uq').on(t.source, t.kind, t.digest),
    index('catalog_versions_status_idx').on(t.status),
  ],
);

export const catalogCards = sqliteTable(
  'catalog_cards',
  {
    oracleId: text('oracle_id').primaryKey(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    manaValue: text('mana_value'),
    colorIdentityJson: text('color_identity_json').notNull().default('[]'),
    typeLine: text('type_line'),
    layout: text('layout'),
    oracleText: text('oracle_text'),
    /** Ordered faces: [{name, oracleId, colorIdentity, manaValue, typeLine}]. */
    facesJson: text('faces_json').notNull().default('[]'),
    /** `legalities.commander` corroboration only; the ruleset file decides. */
    commanderLegality: text('commander_legality'),
    /** Scryfall bulk `game_changer`/`game_changer_category`; cross-check data. */
    scryfallGameChanger: integer('scryfall_game_changer', { mode: 'boolean' }),
    scryfallGameChangerCategory: text('scryfall_game_changer_category'),
    releasedAt: text('released_at'),
  },
  (t) => [index('catalog_cards_name_key_idx').on(t.nameKey)],
);

/**
 * Deterministic name index for resolution: canonical card names, individual
 * face names (MDFC/split/modal), and printing-level aliases (renamed
 * Secret Lair printings keep their alias with the printing that defines it).
 */
export const catalogNames = sqliteTable(
  'catalog_names',
  {
    nameKey: text('name_key').primaryKey(),
    oracleId: text('oracle_id')
      .notNull()
      .references(() => catalogCards.oracleId, { onDelete: 'cascade' }),
    /** canonical | face | alias */
    kind: text('kind').notNull(),
    printingId: text('printing_id'),
  },
  (t) => [
    index('catalog_names_oracle_idx').on(t.oracleId),
    index('catalog_names_kind_idx').on(t.kind),
  ],
);

export const catalogPrintings = sqliteTable(
  'catalog_printings',
  {
    id: text('id').primaryKey(),
    oracleId: text('oracle_id')
      .notNull()
      .references(() => catalogCards.oracleId, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    setCode: text('set_code').notNull(),
    collectorNumber: text('collector_number').notNull(),
    language: text('language').notNull().default('en'),
    releasedAt: text('released_at'),
    digital: integer('digital', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    index('catalog_printings_oracle_idx').on(t.oracleId),
    index('catalog_printings_name_key_idx').on(t.nameKey),
    index('catalog_printings_set_collector_idx').on(t.setCode, t.collectorNumber),
  ],
);

/**
 * Commander Gauntlet benchmark storage (GAUNTLET-PLAN.md §7). Packs and
 * scenarios are immutable, versioned manifests; a run records what actually
 * executed; each trial is one simulated game and is the unit of analysis.
 */
export const benchmarkPacks = sqliteTable(
  'benchmark_packs',
  {
    /** Deterministic manifest id (`pack:<slug>:<digest prefix>`), not a row id. */
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    /** sha256 over the manifest's canonical JSON; identity of the pack content. */
    digest: text('digest').notNull(),
    scenarioCount: integer('scenario_count').notNull().default(0),
    seatPolicy: text('seat_policy').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [uniqueIndex('benchmark_packs_digest_uq').on(t.digest)],
);

export const benchmarkScenarios = sqliteTable(
  'benchmark_scenarios',
  {
    id: text('id').primaryKey(),
    packId: text('pack_id')
      .notNull()
      .references(() => benchmarkPacks.id, { onDelete: 'cascade' }),
    /** Stable slug within the pack (e.g. `aggro-1`); duplicated only across packs. */
    slug: text('slug').notNull(),
    /** aggro | midrange | control | combo | stax | graveyard. */
    archetype: text('archetype').notNull(),
    /** Three opponent deck ids from the local archive, in manifest order. */
    opponentDeckIdsJson: text('opponent_deck_ids_json').notNull(),
    /** Opponent snapshot identity: [{deckId, revisionId, functionalHash}]. */
    opponentsJson: text('opponents_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('benchmark_scenarios_pack_slug_uq').on(t.packId, t.slug),
    index('benchmark_scenarios_pack_idx').on(t.packId),
    index('benchmark_scenarios_archetype_idx').on(t.archetype),
  ],
);

/** Synchronous reference benchmarks only. Competitive matches do not use this ledger. */
export const gauntletRuns = sqliteTable(
  'gauntlet_runs',
  {
    id: text('id').primaryKey(),
    packId: text('pack_id')
      .notNull()
      .references(() => benchmarkPacks.id, { onDelete: 'restrict' }),
    /** Focal deck under test; null only if a later phase supports --all runs. */
    focalDeckId: text('focal_deck_id').references(() => decks.id, { onDelete: 'set null' }),
    focalRevisionId: text('focal_revision_id').references(() => deckRevisions.id, {
      onDelete: 'set null',
    }),
    /** Functional hash snapshot of the focal deck at run start. */
    focalFunctionalHash: text('focal_functional_hash'),
    requestedGamesPerArchetype: integer('requested_games_per_archetype').notNull(),
    /** Digest binding the run to its exact inputs (GAUNTLET-PLAN.md §7.5). */
    configDigest: text('config_digest').notNull(),
    engineBuild: text('engine_build').notNull(),
    engineHome: text('engine_home').notNull(),
    /** Ruleset id + draft allowance captured at run start. */
    rulesProfileJson: text('rules_profile_json').notNull().default('{}'),
    seatPolicy: text('seat_policy').notNull(),
    /**
     * Versioned compatibility identity over everything but the allocation
     * size (remediation brief §4.2); null for pre-remediation legacy runs.
     */
    experimentKey: text('experiment_key'),
    /** certified | historical_pilot; null legacy rows read as historical_pilot. */
    evidenceClass: text('evidence_class'),
    /** Per-game adapter wall-clock watchdog; the engine clock flag is never used. */
    timeLimitPerGameMs: integer('time_limit_per_game_ms'),
    /** running | complete | partial | failed | canceled. */
    status: text('status').notNull(),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    errorCode: text('error_code'),
    message: text('message'),
  },
  (t) => [
    index('gauntlet_runs_pack_idx').on(t.packId),
    index('gauntlet_runs_status_idx').on(t.status),
  ],
);

export const gauntletTrials = sqliteTable(
  'gauntlet_trials',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => gauntletRuns.id, { onDelete: 'cascade' }),
    scenarioId: text('scenario_id')
      .notNull()
      .references(() => benchmarkScenarios.id, { onDelete: 'restrict' }),
    /** Zero-based game index within the scenario; unique per (run, scenario). */
    trialIndex: integer('trial_index').notNull(),
    /** Seat order this trial ran: [{seat, deckId, revisionId, functionalHash}]. */
    seatsJson: text('seats_json').notNull(),
    /** 1-based seat occupied by the focal deck; null for legacy trials. */
    focalSeat: integer('focal_seat'),
    /**
     * Seat-schedule version that assigned this trial's slot
     * (`trial-balanced-24-v2` for certified rows; null = legacy
     * `balanced-24-v1` batch-indexed rotation).
     */
    scheduleVersion: text('schedule_version'),
    /**
     * Why the game ended as observed: natural | engine_clock |
     * adapter_watchdog | engine_crash | unknown. Null for legacy trials,
     * whose classification predates the distinction.
     */
    endReason: text('end_reason'),
    /**
     * Comma-joined quality restrictions: legacy_pilot (pre-remediation
     * scheduling/clock semantics), suspect_engine_clock (near-cap duration
     * under the pre-classification parser). Null = no restriction.
     */
    qualityFlags: text('quality_flags'),
    /** win | loss | draw | timeout | error. */
    outcome: text('outcome').notNull(),
    /** Same enum from the focal deck's perspective. */
    focalOutcome: text('focal_outcome'),
    winnerSeat: integer('winner_seat'),
    turns: integer('turns'),
    durationMs: integer('duration_ms'),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    message: text('message'),
  },
  (t) => [
    uniqueIndex('gauntlet_trials_position_uq').on(t.runId, t.scenarioId, t.trialIndex),
    index('gauntlet_trials_run_idx').on(t.runId),
    index('gauntlet_trials_scenario_idx').on(t.scenarioId),
    index('gauntlet_trials_outcome_idx').on(t.outcome),
  ],
);

export const gauntletBatches = sqliteTable(
  'gauntlet_batches',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => gauntletRuns.id, { onDelete: 'cascade' }),
    scenarioId: text('scenario_id')
      .notNull()
      .references(() => benchmarkScenarios.id, { onDelete: 'restrict' }),
    /** Zero-based batch ordinal within the scenario. */
    batchIndex: integer('batch_index').notNull(),
    /** running | complete | failed. */
    status: text('status').notNull(),
    requestedGames: integer('requested_games').notNull(),
    completedGames: integer('completed_games').notNull().default(0),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    errorCode: text('error_code'),
    message: text('message'),
  },
  (t) => [
    uniqueIndex('gauntlet_batches_position_uq').on(t.runId, t.scenarioId, t.batchIndex),
    index('gauntlet_batches_run_idx').on(t.runId),
  ],
);

/**
 * Durable reference experiment (remediation brief §4): one immutable compatibility
 * identity plus the user's current allocation target. Created or extended
 * by `gauntlet enqueue`/`gauntlet extend`; executed by the global worker
 * pool. The experiment key hashes everything EXCEPT the allocation size, so
 * extending 100 → 1,000 games keeps one identity and its recorded slots.
 */
export const gauntletExperiments = sqliteTable(
  'gauntlet_experiments',
  {
    id: text('id').primaryKey(),
    packId: text('pack_id')
      .notNull()
      .references(() => benchmarkPacks.id, { onDelete: 'restrict' }),
    packDigest: text('pack_digest').notNull(),
    focalDeckId: text('focal_deck_id').references(() => decks.id, { onDelete: 'set null' }),
    focalRevisionId: text('focal_revision_id').references(() => deckRevisions.id, {
      onDelete: 'set null',
    }),
    focalFunctionalHash: text('focal_functional_hash').notNull(),
    engineBuild: text('engine_build').notNull(),
    engineHome: text('engine_home').notNull(),
    seatPolicy: text('seat_policy').notNull(),
    timeLimitPerGameMs: integer('time_limit_per_game_ms'),
    rulesProfileJson: text('rules_profile_json').notNull().default('{}'),
    adapterVersion: text('adapter_version').notNull(),
    /**
     * AI pilot configuration (ADR-0010): the engine profile name
     * ('default' = no -a flag) and Monte-Carlo refinement ('off'|'on'|'max')
     * this era was played with. The worker refuses to drain an experiment
     * whose stored pilot differs from its own runtime configuration.
     */
    pilotProfile: text('pilot_profile').notNull().default('default'),
    pilotMc: text('pilot_mc').notNull().default('off'),
    /**
     * Explicit collection mode recorded at enqueue: 'qualified' (admitted
     * under the readiness/preflight gates before any work committed) or
     * 'exploratory' (visibly preliminary, never qualification evidence).
     * The mode is part of the experiment key, so an exploratory enqueue
     * can never extend or relabel a qualified experiment. Null = ledger-era
     * experiment created before collection modes existed; read projections
     * derive its effective label nonmutatively instead of pretending it
     * proves qualification.
     */
    collectionMode: text('collection_mode'),
    /** Allocation-independent compatibility identity; one row per key. */
    experimentKey: text('experiment_key').notNull(),
    /** Requested slot count per scenario; extendable without re-identifying. */
    targetGamesPerArchetype: integer('target_games_per_archetype').notNull(),
    /** Higher runs first; the tiebreak is fewest resolved slots (coverage). */
    priority: integer('priority').notNull().default(0),
    /** active | paused | canceled. */
    status: text('status').notNull().default('active'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('gauntlet_experiments_key_uq').on(t.experimentKey),
    index('gauntlet_experiments_status_idx').on(t.status, t.priority),
    index('gauntlet_experiments_deck_idx').on(t.focalDeckId),
  ],
);

/**
 * Durable trial slots (remediation brief §4.3): the atomic unit of
 * scheduled work. Each slot pins its seat permutation before execution, so
 * restarts, pauses, and extensions never reshuffle the seat schedule.
 * State machine: pending → leased → resolved; a crashed or expired lease
 * returns unresolved slots to pending (bounded by attempts); a slot that
 * exhausts its retry budget parks in `failed`.
 */
export const gauntletExperimentSlots = sqliteTable(
  'gauntlet_experiment_slots',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id')
      .notNull()
      .references(() => gauntletExperiments.id, { onDelete: 'cascade' }),
    scenarioId: text('scenario_id')
      .notNull()
      .references(() => benchmarkScenarios.id, { onDelete: 'restrict' }),
    /** Zero-based slot index within the scenario; unique per experiment. */
    slotIndex: integer('slot_index').notNull(),
    /** Pod-role order (0 = focal): role at seat i+1, JSON array. */
    seatOrderJson: text('seat_order_json').notNull(),
    /** 1-based seat occupied by the focal deck under seatOrderJson. */
    focalSeat: integer('focal_seat').notNull(),
    /** pending | leased | resolved | failed. */
    state: text('state').notNull().default('pending'),
    outcome: text('outcome'),
    focalOutcome: text('focal_outcome'),
    winnerSeat: integer('winner_seat'),
    turns: integer('turns'),
    durationMs: integer('duration_ms'),
    /** natural | engine_clock | adapter_watchdog | engine_crash | unknown. */
    endReason: text('end_reason'),
    message: text('message'),
    /** Lease/execution attempts; bounded retry budget for infrastructure. */
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    resolvedAt: text('resolved_at'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('gauntlet_experiment_slots_position_uq').on(
      t.experimentId,
      t.scenarioId,
      t.slotIndex,
    ),
    index('gauntlet_experiment_slots_state_idx').on(t.state),
    index('gauntlet_experiment_slots_experiment_idx').on(t.experimentId, t.state),
    index('gauntlet_experiment_slots_group_idx').on(
      t.experimentId,
      t.scenarioId,
      t.seatOrderJson,
      t.state,
    ),
  ],
);

/**
 * Batch leases (remediation brief §4.3): proof that one worker owns one
 * engine batch over a specific slot set. Atomic claims prevent two workers
 * from executing the same slot; heartbeats extend expiry while the worker
 * lives, and an expired lease hands its unresolved slots back to pending.
 */
export const gauntletBatchLeases = sqliteTable(
  'gauntlet_batch_leases',
  {
    id: text('id').primaryKey(),
    experimentId: text('experiment_id')
      .notNull()
      .references(() => gauntletExperiments.id, { onDelete: 'cascade' }),
    scenarioId: text('scenario_id').notNull(),
    /** Claimed slot ids in engine play order. */
    slotIdsJson: text('slot_ids_json').notNull(),
    workerId: text('worker_id').notNull(),
    attempt: integer('attempt').notNull().default(1),
    /** active | completed | expired | aborted. */
    state: text('state').notNull().default('active'),
    claimedAt: text('claimed_at').notNull(),
    heartbeatAt: text('heartbeat_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    finishedAt: text('finished_at'),
  },
  (t) => [
    index('gauntlet_batch_leases_state_idx').on(t.state, t.expiresAt),
    index('gauntlet_batch_leases_worker_idx').on(t.workerId),
  ],
);

/**
 * Combo dataset (PLAN.md §11, M7): Commander Spellbook's bulk variant
 * document is imported atomically like the card catalog — content tables
 * (combo_records, combo_cards, combo_aliases) always hold the active
 * dataset's rows, and combo_datasets keeps the promotion history. Matching
 * then runs entirely offline; no deck data is ever sent anywhere.
 */
export const comboDatasets = sqliteTable(
  'combo_datasets',
  {
    /** Deterministic: `combos:<source>:<digest prefix>`. */
    id: text('id').primaryKey(),
    source: text('source').notNull(),
    /** Provider build version embedded in the bulk document. */
    version: text('version').notNull(),
    /** Build timestamp embedded in the bulk document. */
    datasetTimestamp: text('dataset_timestamp').notNull(),
    /** sha256 of the exact downloaded file (compressed or not). */
    digest: text('digest').notNull(),
    variantCount: integer('variant_count').notNull().default(0),
    aliasCount: integer('alias_count').notNull().default(0),
    /** active | superseded */
    status: text('status').notNull(),
    sourceUrl: text('source_url').notNull(),
    importedAt: text('imported_at').notNull(),
  },
  (t) => [
    uniqueIndex('combo_datasets_source_version_digest_uq').on(t.source, t.version, t.digest),
    index('combo_datasets_status_idx').on(t.status),
  ],
);

export const comboRecords = sqliteTable(
  'combo_records',
  {
    /** Provider variant id (unique within the active dataset). */
    id: text('id').primaryKey(),
    datasetId: text('dataset_id')
      .notNull()
      .references(() => comboDatasets.id, { onDelete: 'cascade' }),
    /** Site-stable combo id (first dash segment of the variant id). */
    comboId: text('combo_id').notNull(),
    status: text('status').notNull(),
    identity: text('identity'),
    manaNeeded: text('mana_needed'),
    manaValueNeeded: integer('mana_value_needed'),
    easyPrerequisites: text('easy_prerequisites'),
    notablePrerequisites: text('notable_prerequisites'),
    description: text('description'),
    notes: text('notes'),
    popularity: integer('popularity'),
    salt: text('salt'),
    saltVoteCount: integer('salt_vote_count'),
    spoiler: integer('spoiler', { mode: 'boolean' }).notNull().default(false),
    bracketTag: text('bracket_tag'),
    /** legalities.commander corroboration; the ruleset file still decides. */
    commanderLegal: integer('commander_legal', { mode: 'boolean' }),
    sourceUrl: text('source_url').notNull(),
    /** Normalized [{featureId, name, uncountable, status, quantity}]. */
    producesJson: text('produces_json').notNull().default('[]'),
    /** Normalized template slots [{templateId, name, scryfallQuery, quantity}]. */
    requiresJson: text('requires_json').notNull().default('[]'),
    ofJson: text('of_json').notNull().default('[]'),
    includesJson: text('includes_json').notNull().default('[]'),
  },
  (t) => [
    index('combo_records_combo_idx').on(t.comboId),
    index('combo_records_dataset_idx').on(t.datasetId),
  ],
);

export const comboCards = sqliteTable(
  'combo_cards',
  {
    /** Deterministic: `<variantId>#<index>`. */
    id: text('id').primaryKey(),
    variantId: text('variant_id')
      .notNull()
      .references(() => comboRecords.id, { onDelete: 'cascade' }),
    /** Null when the provider could not pin the card to an oracle id. */
    oracleId: text('oracle_id'),
    cardName: text('card_name').notNull(),
    quantity: integer('quantity').notNull().default(1),
    zoneLocationsJson: text('zone_locations_json').notNull().default('[]'),
    mustBeCommander: integer('must_be_commander', { mode: 'boolean' }).notNull().default(false),
    usedFace: integer('used_face'),
    /** Zone-state conditions [{battlefield, exile, library, graveyard}]. */
    cardStatesJson: text('card_states_json').notNull().default('[]'),
    cardIndex: integer('card_index').notNull(),
  },
  (t) => [
    index('combo_cards_oracle_idx').on(t.oracleId),
    index('combo_cards_variant_idx').on(t.variantId),
  ],
);

export const comboAliases = sqliteTable(
  'combo_aliases',
  {
    id: text('id').primaryKey(),
    /** Null for orphan aliases in the provider data. */
    variantId: text('variant_id').references(() => comboRecords.id, { onDelete: 'cascade' }),
  },
  (t) => [index('combo_aliases_variant_idx').on(t.variantId)],
);

/**
 * Cache for opt-in external analysis (Spellbook estimate-bracket). Keyed by
 * the deck revision's functional hash, the active catalog version and the
 * provider version, per PLAN.md §11's caching rule. The cached payload holds
 * what was SENT (card names + quantities only) so the disclosure is auditable.
 */
export const comboExternalReports = sqliteTable(
  'combo_external_reports',
  {
    id: text('id').primaryKey(),
    deckId: text('deck_id').notNull(),
    functionalHash: text('functional_hash').notNull(),
    catalogVersionId: text('catalog_version_id').notNull(),
    providerVersion: text('provider_version').notNull(),
    /** Normalized response payload from the provider. */
    responseJson: text('response_json').notNull(),
    /** The minimal card list that was disclosed, as JSON. */
    requestJson: text('request_json').notNull(),
    fetchedAt: text('fetched_at').notNull(),
  },
  (t) => [
    index('combo_external_reports_deck_idx').on(t.deckId),
    index('combo_external_reports_hash_idx').on(t.functionalHash),
  ],
);

export type CatalogVersionRow = typeof catalogVersions.$inferSelect;
export type CatalogCardRow = typeof catalogCards.$inferSelect;
export type CatalogNameRow = typeof catalogNames.$inferSelect;
export type CatalogPrintingRow = typeof catalogPrintings.$inferSelect;

export type DeckRow = typeof decks.$inferSelect;
export type DeckMetadataRow = typeof deckMetadata.$inferSelect;
export type DeckRevisionRow = typeof deckRevisions.$inferSelect;
export type DeckCardRow = typeof deckCards.$inferSelect;
export type DeckObservationRow = typeof deckObservations.$inferSelect;
export type BenchmarkPackRow = typeof benchmarkPacks.$inferSelect;
export type BenchmarkScenarioRow = typeof benchmarkScenarios.$inferSelect;
export type GauntletRunRow = typeof gauntletRuns.$inferSelect;
export type GauntletTrialRow = typeof gauntletTrials.$inferSelect;
export type GauntletBatchRow = typeof gauntletBatches.$inferSelect;
export type GauntletExperimentRow = typeof gauntletExperiments.$inferSelect;
export type GauntletExperimentSlotRow = typeof gauntletExperimentSlots.$inferSelect;
export type GauntletBatchLeaseRow = typeof gauntletBatchLeases.$inferSelect;
export type ComboDatasetRow = typeof comboDatasets.$inferSelect;
export type ComboRecordRow = typeof comboRecords.$inferSelect;
export type ComboCardRow = typeof comboCards.$inferSelect;
export type ComboAliasRow = typeof comboAliases.$inferSelect;
export type ComboExternalReportRow = typeof comboExternalReports.$inferSelect;

export type SyncRunRow = typeof syncRuns.$inferSelect;
export type SyncItemRow = typeof syncItems.$inferSelect;
