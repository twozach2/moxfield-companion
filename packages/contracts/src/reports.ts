import { z } from 'zod';
import { REPORT_SCHEMA_VERSION } from './version.js';
import { finishSchema, boardSchema, visibilitySchema } from './normalized.js';
import { auditReportSchema } from './audit.js';

export const importWarningSchema = z.strictObject({
  line: z.number().int().positive().nullable(),
  message: z.string().min(1),
});

/** Version of the import report, independent of other CLI reports. */
export const IMPORT_REPORT_SCHEMA_VERSION = 2;

export const deckImportOutcomeSchema = z.strictObject({
  localKey: z.string().min(1),
  name: z.string().min(1),
  /** Whether the final snapshot was new or reused; see change for the effect on current content. */
  status: z.enum(['imported', 'unchanged', 'placeholder', 'failed']),
  deckId: z.string().min(1).nullable(),
  /** The resulting current revision, when a snapshot was applied. */
  revisionId: z.string().min(1).nullable(),
  /** Hash-based comparison to the pre-import current snapshot, not an exact card diff. */
  change: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('initial'), previousRevisionId: z.null() }),
      z.strictObject({
        kind: z.enum(['functional_hash_changed', 'printing_only', 'unchanged']),
        previousRevisionId: z.string().min(1),
      }),
    ])
    .nullable(),
  revisionCount: z.number().int().nonnegative(),
  cardCount: z.number().int().nonnegative(),
  /** Number of distinct printing slots without a resolved card identity, not number of copies. */
  unresolvedCount: z.number().int().nonnegative(),
  warnings: z.array(importWarningSchema),
  error: z.string().min(1).nullable(),
});

export const importReportSchema = z.strictObject({
  schemaVersion: z.literal(IMPORT_REPORT_SCHEMA_VERSION),
  command: z.literal('import'),
  /** No import failures; not a deck audit or qualification decision. */
  ok: z.boolean(),
  dryRun: z.boolean(),
  manifestPath: z.string().min(1).nullable(),
  sourcePath: z.string().min(1).nullable(),
  expectedDeckCount: z.number().int().positive().nullable(),
  deckCount: z.number().int().nonnegative(),
  importedCount: z.number().int().nonnegative(),
  unchangedCount: z.number().int().nonnegative(),
  placeholderCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  decks: z.array(deckImportOutcomeSchema),
  warnings: z.array(importWarningSchema),
});

export const deckSummarySchema = z.strictObject({
  deckId: z.string().min(1),
  externalId: z.string().min(1),
  name: z.string().min(1),
  format: z.string().min(1).nullable(),
  visibility: visibilitySchema,
  status: z.enum(['active', 'placeholder', 'archived', 'not_seen']),
  buildStatus: z.enum(['planned', 'built', 'archived', 'unknown']),
  targetBracket: z.number().int().min(1).max(5).nullable(),
  familyId: z.string().min(1).nullable(),
  mainCount: z.number().int().nonnegative(),
  totalQuantity: z.number().int().nonnegative(),
  unresolvedCount: z.number().int().nonnegative(),
  revisionCount: z.number().int().nonnegative(),
  currentRevisionId: z.string().min(1).nullable(),
  currentRevisionObservedAt: z.iso.datetime({ offset: true }).nullable(),
  lastSeenAt: z.iso.datetime({ offset: true }).nullable(),
});

export const decksListReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('decks-list'),
  ok: z.boolean(),
  decks: z.array(deckSummarySchema),
  warnings: z.array(z.string()),
});

export const deckCardLineSchema = z.strictObject({
  board: boardSchema,
  quantity: z.number().int().positive(),
  rawName: z.string().min(1),
  setCode: z.string().min(1).nullable(),
  collectorNumber: z.string().min(1).nullable(),
  finish: finishSchema,
  language: z.string().min(1).nullable(),
  oracleId: z.string().min(1).nullable(),
  printingId: z.string().min(1).nullable(),
  unresolved: z.boolean(),
});

export const deckShowReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('deck-show'),
  ok: z.boolean(),
  deck: deckSummarySchema,
  revision: z
    .strictObject({
      revisionId: z.string().min(1),
      observedAt: z.iso.datetime({ offset: true }),
      sourceUpdatedAt: z.iso.datetime({ offset: true }).nullable(),
      functionalHash: z.string().regex(/^[0-9a-f]{64}$/),
      printingHash: z.string().regex(/^[0-9a-f]{64}$/),
      completeness: z.enum(['complete', 'partial']),
    })
    .nullable(),
  totals: z.array(
    z.strictObject({
      board: boardSchema,
      distinct: z.number().int().nonnegative(),
      quantity: z.number().int().nonnegative(),
    }),
  ),
  cards: z.array(deckCardLineSchema),
  warnings: z.array(z.string()),
});

export const slotSummarySchema = z.strictObject({
  board: boardSchema,
  quantity: z.number().int().positive(),
  rawName: z.string().min(1),
  functionalId: z.string().min(1),
  unresolved: z.boolean(),
  setCode: z.string().min(1).nullable(),
  collectorNumber: z.string().min(1).nullable(),
  finish: finishSchema,
  language: z.string().min(1).nullable(),
});

export const quantityChangeSchema = z.strictObject({
  board: boardSchema,
  rawName: z.string().min(1),
  functionalId: z.string().min(1),
  unresolved: z.boolean(),
  before: z.number().int().nonnegative(),
  after: z.number().int().nonnegative(),
  printingBefore: z.string().min(1).nullable(),
  printingAfter: z.string().min(1).nullable(),
});

export const printingChangeSchema = z.strictObject({
  board: boardSchema,
  rawName: z.string().min(1),
  functionalId: z.string().min(1),
  unresolved: z.boolean(),
  before: z.string().min(1),
  after: z.string().min(1),
});

export const deckDiffReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('deck-diff'),
  ok: z.boolean(),
  deckId: z.string().min(1),
  from: z.strictObject({
    revisionId: z.string().min(1),
    observedAt: z.iso.datetime({ offset: true }),
  }),
  to: z.strictObject({
    revisionId: z.string().min(1),
    observedAt: z.iso.datetime({ offset: true }),
  }),
  functional: z.strictObject({
    added: z.array(slotSummarySchema),
    removed: z.array(slotSummarySchema),
    quantityChanged: z.array(quantityChangeSchema),
  }),
  printingChanges: z.array(printingChangeSchema),
  totalsBefore: z.array(
    z.strictObject({
      board: boardSchema,
      distinct: z.number().int().nonnegative(),
      quantity: z.number().int().nonnegative(),
    }),
  ),
  totalsAfter: z.array(
    z.strictObject({
      board: boardSchema,
      distinct: z.number().int().nonnegative(),
      quantity: z.number().int().nonnegative(),
    }),
  ),
  mainCountBefore: z.number().int().nonnegative(),
  mainCountAfter: z.number().int().nonnegative(),
  summary: z.strictObject({
    functionalChangeCount: z.number().int().nonnegative(),
    cosmeticChangeCount: z.number().int().nonnegative(),
  }),
});

export const exportReceiptSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('export'),
  ok: z.boolean(),
  outPath: z.string().min(1).nullable(),
  deckCount: z.number().int().nonnegative(),
  revisionCount: z.number().int().nonnegative(),
  coverage: z.strictObject({
    expectedCount: z.number().int().positive().nullable(),
    exportedCount: z.number().int().nonnegative(),
    missingCount: z.number().int().nonnegative().nullable(),
  }),
  warnings: z.array(z.string()),
});

export const doctorReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('doctor'),
  ok: z.boolean(),
  databasePath: z.string().min(1),
  databaseReady: z.boolean(),
  migrationsApplied: z.boolean(),
  deckCount: z.number().int().nonnegative(),
  expectedDeckCount: z.number().int().positive().nullable(),
  /** 'not-loaded' | 'draft' | 'reviewed' (PLAN.md §10.1). */
  rulesetStatus: z.string().min(1),
  rulesetId: z.string().min(1).nullable(),
  /** False while the ruleset is a draft awaiting human review. */
  rulesetVerified: z.boolean().nullable(),
  catalogVersionId: z.string().min(1).nullable(),
  providers: z.strictObject({
    moxfield: z.enum(['disabled', 'blocked', 'approved']),
    scryfall: z.literal('disabled'),
    spellbook: z.literal('disabled'),
    mcp: z.literal('disabled'),
  }),
  /** Populated only for `doctor --live` (one approved smoke request). */
  live: z
    .strictObject({
      attempted: z.boolean(),
      ok: z.boolean(),
      outcome: z.string().min(1),
      message: z.string().min(1),
    })
    .nullable(),
  warnings: z.array(z.string()),
});

export const syncReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('sync'),
  ok: z.boolean(),
  status: z.enum(['complete', 'partial', 'blocked', 'failed']),
  dryRun: z.boolean(),
  source: z.string().min(1),
  runId: z.string().min(1).nullable(),
  pagesFetched: z.number().int().nonnegative(),
  discoveredCount: z.number().int().nonnegative(),
  fetchedCount: z.number().int().nonnegative(),
  unchangedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  notSeenCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});

export const catalogImportReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('catalog-import'),
  ok: z.boolean(),
  versionId: z.string().min(1),
  source: z.string().min(1),
  digest: z.string().min(1),
  cardCount: z.number().int().nonnegative(),
  nameCount: z.number().int().nonnegative(),
  printingCount: z.number().int().nonnegative(),
  /** Distinct display names claimed by more than one oracle card. */
  ambiguousNameCount: z.number().int().nonnegative(),
  /** Printings of cards excluded as non-deck-content (e.g. tokens). */
  excludedPrintingCount: z.number().int().nonnegative(),
  /** False when this exact version was already active (no rewrite). */
  promoted: z.boolean(),
  warnings: z.array(z.string()),
});

export const catalogStatusReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('catalog-status'),
  ok: z.boolean(),
  activeVersion: z
    .strictObject({
      id: z.string().min(1),
      source: z.string().min(1),
      kind: z.string().min(1),
      digest: z.string().min(1),
      cardCount: z.number().int().nonnegative(),
      nameCount: z.number().int().nonnegative(),
      printingCount: z.number().int().nonnegative(),
      importedAt: z.iso.datetime({ offset: true }),
    })
    .nullable(),
  historyCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});

export const auditCollectionReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('audit-all'),
  ok: z.boolean(),
  rulesetId: z.string().min(1),
  rulesetStatus: z.string().min(1),
  bracket: z.number().int().min(1).max(5).nullable(),
  deckCount: z.number().int().nonnegative(),
  okCount: z.number().int().nonnegative(),
  flaggedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  decks: z.array(auditReportSchema),
  warnings: z.array(z.string()),
});

export type ImportWarning = z.infer<typeof importWarningSchema>;
export type DeckImportOutcome = z.infer<typeof deckImportOutcomeSchema>;
export type ImportReport = z.infer<typeof importReportSchema>;
export type DeckSummary = z.infer<typeof deckSummarySchema>;
export type DecksListReport = z.infer<typeof decksListReportSchema>;
export type DeckShowReport = z.infer<typeof deckShowReportSchema>;
export type DeckDiffReport = z.infer<typeof deckDiffReportSchema>;
export type ExportReceipt = z.infer<typeof exportReceiptSchema>;
export type DoctorReport = z.infer<typeof doctorReportSchema>;
export type SyncReport = z.infer<typeof syncReportSchema>;
export type CatalogImportReport = z.infer<typeof catalogImportReportSchema>;
export type CatalogStatusReport = z.infer<typeof catalogStatusReportSchema>;
export type AuditCollectionReport = z.infer<typeof auditCollectionReportSchema>;
