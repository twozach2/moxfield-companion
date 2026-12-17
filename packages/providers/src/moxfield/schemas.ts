import { z } from 'zod';

/**
 * Moxfield contracts verified against the live API on 2026-12-17 with the
 * approved User-Agent (ADR-0006): deck detail is `GET /v3/decks/all/{publicId}`,
 * author-scoped discovery is `GET /v2/decks/search?authorUserNames=...`.
 * Field names follow the live payloads: card fields are snake_case, boards
 * are an object keyed by board name, each holding `{ count, cards }` where
 * `cards` is keyed by the deck-instance card id. Unknown fields are
 * tolerated; violations of the required core surface raise SchemaMismatch
 * upstream so drift is quarantined, never guessed around.
 */

export const moxfieldVisibilitySchema = z.enum(['public', 'unlisted', 'private']);

export const moxfieldCardSchema = z.looseObject({
  id: z.string().min(1),
  uniqueCardId: z.string().min(1).optional(),
  name: z.string().min(1),
  scryfall_id: z.string().min(1).nullable().optional(),
  set: z.string().min(1).nullable().optional(),
  set_name: z.string().min(1).nullable().optional(),
  cn: z.string().min(1).nullable().optional(),
  lang: z.string().min(1).nullable().optional(),
  layout: z.string().min(1).nullable().optional(),
  // Empty type lines occur in live payloads (some faces carry no type);
  // empty string is legitimate.
  type_line: z.string().nullable().optional(),
  // Empty on lands and on faces without rules text; empty string is legitimate.
  oracle_text: z.string().nullable().optional(),
  // Empty on lands; empty string is legitimate.
  mana_cost: z.string().nullable().optional(),
  cmc: z.number().nonnegative().nullable().optional(),
  colors: z.array(z.string().min(1)).optional(),
  color_identity: z.array(z.string().min(1)).optional(),
});

export const moxfieldBoardEntrySchema = z.looseObject({
  quantity: z.number().int().positive(),
  boardType: z.string().min(1).optional(),
  finish: z.string().min(1).optional(),
  isFoil: z.boolean().optional(),
  isAlter: z.boolean().optional(),
  isProxy: z.boolean().optional(),
  card: moxfieldCardSchema,
});

export const moxfieldBoardSchema = z.looseObject({
  count: z.number().int().nonnegative().optional(),
  cards: z.record(z.string(), moxfieldBoardEntrySchema),
});

export const deckSummaryEntrySchema = z.looseObject({
  id: z.string().min(1).optional(),
  publicId: z.string().min(1),
  name: z.string().min(1),
  format: z.string().min(1).nullable().optional(),
  visibility: moxfieldVisibilitySchema.optional(),
  createdAtUtc: z.iso.datetime({ offset: true }).nullable().optional(),
  lastUpdatedAtUtc: z.iso.datetime({ offset: true }).nullable().optional(),
  mainboardCount: z.number().int().nonnegative().optional(),
  sideboardCount: z.number().int().nonnegative().optional(),
  maybeboardCount: z.number().int().nonnegative().optional(),
});

export const discoveryEnvelopeSchema = z.looseObject({
  data: z.array(deckSummaryEntrySchema),
  pageNumber: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().optional(),
  totalResults: z.number().int().nonnegative().optional(),
  totalPages: z.number().int().nonnegative().optional(),
});

export const deckDetailSchema = z.looseObject({
  id: z.string().min(1).optional(),
  publicId: z.string().min(1).optional(),
  name: z.string().min(1),
  format: z.string().min(1).nullable().optional(),
  visibility: moxfieldVisibilitySchema.optional(),
  createdAtUtc: z.iso.datetime({ offset: true }).nullable().optional(),
  lastUpdatedAtUtc: z.iso.datetime({ offset: true }).nullable().optional(),
  version: z.number().int().nonnegative().optional(),
  bracket: z.number().int().min(0).max(5).nullable().optional(),
  autoBracket: z.number().int().min(0).max(5).nullable().optional(),
  ignoreBrackets: z.boolean().optional(),
  colors: z.array(z.string().min(1)).optional(),
  colorIdentity: z.array(z.string().min(1)).optional(),
  boards: z.record(z.string(), moxfieldBoardSchema),
});

export type MoxfieldDeckSummary = z.infer<typeof deckSummaryEntrySchema>;
export type MoxfieldDeckDetail = z.infer<typeof deckDetailSchema>;
export type MoxfieldBoardEntry = z.infer<typeof moxfieldBoardEntrySchema>;
export type MoxfieldCardEntry = z.infer<typeof moxfieldCardSchema>;
