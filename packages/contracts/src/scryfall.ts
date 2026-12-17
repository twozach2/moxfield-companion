import { z } from 'zod';

/**
 * Scryfall bulk-data record shapes (PLAN.md §8.1). Only the fields consumed
 * by the catalog are declared; unknown upstream fields are stripped. These
 * schemas validate a downloaded bulk file before it is promoted (fail-closed:
 * any invalid record aborts the whole import).
 */
const ORACLE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const colorLetterSchema = z.enum(['W', 'U', 'B', 'R', 'G']);

export const scryfallCardFaceSchema = z.object({
  name: z.string().min(1),
  oracle_id: z.string().regex(ORACLE_ID_PATTERN).nullish(),
  color_identity: z.array(colorLetterSchema).nullish(),
  type_line: z.string().nullish(),
  mana_cost: z.string().nullish(),
  oracle_text: z.string().nullish(),
});

export const scryfallOracleCardSchema = z.object({
  oracle_id: z.string().regex(ORACLE_ID_PATTERN),
  name: z.string().min(1),
  cmc: z.number(),
  color_identity: z.array(colorLetterSchema),
  type_line: z.string().nullish(),
  oracle_text: z.string().nullish(),
  layout: z.string().nullish(),
  card_faces: z.array(scryfallCardFaceSchema).nullish(),
  legalities: z.record(z.string(), z.string()).nullish(),
  released_at: z.string().nullish(),
  game_changer: z.boolean().nullish(),
  game_changer_category: z.string().nullish(),
});

export const scryfallPrintingSchema = z.object({
  id: z.string().regex(ORACLE_ID_PATTERN),
  // Reversible-card printings carry their oracle id only on the card faces
  // (observed in the 2026-12-17 bulk distribution); the importer derives it
  // and fails closed when neither level has one.
  oracle_id: z.string().regex(ORACLE_ID_PATTERN).nullish(),
  card_faces: z.array(scryfallCardFaceSchema).nullish(),
  name: z.string().min(1),
  set: z.string().min(1),
  collector_number: z.string().min(1),
  lang: z.string().min(1),
  layout: z.string().nullish(),
  released_at: z.string().nullish(),
  digital: z.boolean().nullish(),
});

export type ScryfallCardFace = z.infer<typeof scryfallCardFaceSchema>;
export type ScryfallOracleCard = z.infer<typeof scryfallOracleCardSchema>;
export type ScryfallPrinting = z.infer<typeof scryfallPrintingSchema>;
