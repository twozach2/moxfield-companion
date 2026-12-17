import { z } from 'zod';
import { EXPORT_SCHEMA_VERSION, LIBRARY_EXPORT_KIND } from './version.js';
import { cardSlotSchema, visibilitySchema } from './normalized.js';

export const deckRevisionExportSchema = z.strictObject({
  revisionId: z.string().min(1),
  functionalHash: z.string().regex(/^[0-9a-f]{64}$/),
  printingHash: z.string().regex(/^[0-9a-f]{64}$/),
  sourceUpdatedAt: z.iso.datetime({ offset: true }).nullable(),
  observedAt: z.iso.datetime({ offset: true }),
  normalizationVersion: z.string().min(1),
  completeness: z.enum(['complete', 'partial']),
  slots: z.array(cardSlotSchema),
});

export const deckObservationExportSchema = z.strictObject({
  /** Null for placeholder observations (deck seen, contents missing). */
  revisionId: z.string().min(1).nullable(),
  observedAt: z.iso.datetime({ offset: true }),
  source: z.string().min(1),
  warnings: z.array(z.string()),
});

export const deckMetadataExportSchema = z.strictObject({
  familyId: z.string().min(1).nullable(),
  targetBracket: z.number().int().min(1).max(5).nullable(),
  buildStatus: z.enum(['planned', 'built', 'archived', 'unknown']),
  budgetCents: z.number().int().nonnegative().nullable(),
  /** Private notes are excluded from exports by default (PLAN.md §13.3). */
  notes: z.string().min(1).nullable(),
  labels: z.array(z.string().min(1)),
});

export const deckExportSchema = z.strictObject({
  deckId: z.string().min(1),
  source: z.string().min(1),
  externalId: z.string().min(1),
  name: z.string().min(1),
  format: z.string().min(1).nullable(),
  visibility: visibilitySchema,
  sourceUrl: z.string().min(1).nullable(),
  status: z.enum(['active', 'placeholder', 'archived', 'not_seen']),
  metadata: deckMetadataExportSchema,
  revisions: z.array(deckRevisionExportSchema),
  observations: z.array(deckObservationExportSchema),
});

export const exportEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(EXPORT_SCHEMA_VERSION),
  kind: z.literal(LIBRARY_EXPORT_KIND),
  generatedAt: z.iso.datetime({ offset: true }),
  scope: z.string().min(1),
  engineVersion: z.string().min(1),
  coverage: z.strictObject({
    expectedCount: z.number().int().positive().nullable(),
    exportedCount: z.number().int().nonnegative(),
    missingCount: z.number().int().nonnegative().nullable(),
  }),
  rulesetId: z.string().min(1).nullable(),
  catalogVersion: z.string().min(1).nullable(),
  decks: z.array(deckExportSchema),
  warnings: z.array(z.string()),
});

export type DeckRevisionExport = z.infer<typeof deckRevisionExportSchema>;
export type DeckObservationExport = z.infer<typeof deckObservationExportSchema>;
export type DeckMetadataExport = z.infer<typeof deckMetadataExportSchema>;
export type DeckExport = z.infer<typeof deckExportSchema>;
export type LibraryExportEnvelope = z.infer<typeof exportEnvelopeSchema>;
