import { z } from 'zod';

/**
 * Candidate Moxfield contracts from community documentation (PLAN.md §2.2,
 * reference [R1]). These are NOT verified against the live service and exist
 * so the adapter can be built and tested offline; when Moxfield confirms the
 * real shapes, update these schemas and the fixtures together. Unknown
 * fields are tolerated; violations of the required core surface raise
 * SchemaMismatch upstream so drift is quarantined, never guessed around.
 */

export const moxfieldVisibilitySchema = z.enum(['public', 'unlisted', 'private']);

export const deckSummaryEntrySchema = z.looseObject({
  deckId: z.string().min(1),
  name: z.string().min(1),
  format: z.string().min(1).nullable().optional(),
  privacyType: moxfieldVisibilitySchema.optional(),
  updatedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  bracketValue: z.number().int().min(1).max(5).nullable().optional(),
});

export const discoveryEnvelopeSchema = z.looseObject({
  data: z.array(deckSummaryEntrySchema),
  pagination: z
    .looseObject({
      total: z.number().int().nonnegative().optional(),
      hasNextPage: z.boolean().optional(),
      page: z.number().int().positive().optional(),
      pageSize: z.number().int().positive().optional(),
    })
    .optional(),
});

export const cardEntrySchema = z.looseObject({
  quantity: z.number().int().positive(),
  card: z.looseObject({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    setCode: z.string().min(1).nullable().optional(),
    collectorNumber: z.string().min(1).nullable().optional(),
    scryfallId: z.string().min(1).nullable().optional(),
    oracleId: z.string().min(1).nullable().optional(),
    finish: z.enum(['nonfoil', 'foil', 'etched']).nullable().optional(),
    foil: z.boolean().nullable().optional(),
    language: z.string().min(1).nullable().optional(),
  }),
});

export const boardValueSchema = z.union([
  z.array(cardEntrySchema),
  z.record(z.string(), cardEntrySchema),
]);

export const deckDetailSchema = z.looseObject({
  name: z.string().min(1),
  format: z.string().min(1).nullable().optional(),
  mainBoard: boardValueSchema,
  commanders: boardValueSchema.optional(),
  sideBoard: boardValueSchema.optional(),
  maybeBoard: boardValueSchema.optional(),
  companions: boardValueSchema.optional(),
  privacyType: moxfieldVisibilitySchema.optional(),
  updatedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  bracketValue: z.number().int().min(1).max(5).nullable().optional(),
  bracketEstimate: z.number().int().min(1).max(5).nullable().optional(),
});

export type MoxfieldDeckSummary = z.infer<typeof deckSummaryEntrySchema>;
export type MoxfieldDeckDetail = z.infer<typeof deckDetailSchema>;
export type MoxfieldCardEntry = z.infer<typeof cardEntrySchema>;
