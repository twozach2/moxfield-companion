import { z } from 'zod';
import type {
  NormalizedComboAlias,
  NormalizedComboFeature,
  NormalizedComboTemplate,
  NormalizedComboUse,
  NormalizedComboVariant,
} from '@moxfield-companion/contracts';

/**
 * Commander Spellbook bulk-dataset contracts (PLAN.md §11, M7), verified
 * against the live bulk document on 2026-12-20 (version 7.7.2,
 * https://json.commanderspellbook.com/variants.json.gz, 133,864 variants):
 * the document is `{ timestamp, version, variants[], aliases[] }` and each
 * variant carries `uses` cards keyed by Scryfall oracle id. Unknown fields
 * are tolerated; violations of the required core surface raise
 * SchemaMismatch upstream so provider drift is quarantined, never guessed
 * around. Variant-level `status` is a provider string ("OK" on the live
 * dataset); zone codes are B/C/E/G/H/L and are stored verbatim. Normalized
 * shapes are the shared contracts in @moxfield-companion/contracts.
 */

export const spellbookMetaSchema = z.looseObject({
  timestamp: z.string().min(1),
  version: z.string().min(1),
});

export const spellbookCardSchema = z.looseObject({
  id: z.number().int(),
  name: z.string().min(1),
  /** Nullable on some provider rows; the importer counts these honestly. */
  oracleId: z.string().min(1).nullable().optional(),
});

export const spellbookUseSchema = z.looseObject({
  card: spellbookCardSchema,
  quantity: z.number().int().nullable().optional(),
  zoneLocations: z.array(z.string()).nullable().optional(),
  mustBeCommander: z.boolean().nullable().optional(),
  usedFace: z.number().int().nullable().optional(),
  battlefieldCardState: z.string().nullable().optional(),
  exileCardState: z.string().nullable().optional(),
  libraryCardState: z.string().nullable().optional(),
  graveyardCardState: z.string().nullable().optional(),
});

export const spellbookTemplateSchema = z.looseObject({
  template: z.looseObject({
    id: z.number().int(),
    name: z.string().min(1),
    scryfallQuery: z.string().nullable().optional(),
  }),
  quantity: z.number().int().nullable().optional(),
  zoneLocations: z.array(z.string()).nullable().optional(),
  mustBeCommander: z.boolean().nullable().optional(),
});

export const spellbookFeatureSchema = z.looseObject({
  feature: z.looseObject({
    id: z.number().int(),
    name: z.string().min(1),
    uncountable: z.boolean().nullable().optional(),
    status: z.string().nullable().optional(),
  }),
  quantity: z.number().int().nullable().optional(),
});

export const spellbookVariantSchema = z.looseObject({
  id: z.string().min(1),
  status: z.string().min(1),
  uses: z.array(spellbookUseSchema),
  requires: z.array(spellbookTemplateSchema).optional(),
  produces: z.array(spellbookFeatureSchema).optional(),
  of: z.array(z.object({ id: z.number().int() })).optional(),
  includes: z.array(z.object({ id: z.number().int() })).optional(),
  identity: z.string().optional(),
  manaNeeded: z.string().nullable().optional(),
  manaValueNeeded: z.number().int().nullable().optional(),
  easyPrerequisites: z.string().nullable().optional(),
  notablePrerequisites: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  popularity: z.number().int().nullable().optional(),
  salt: z.union([z.number(), z.string()]).nullable().optional(),
  saltVoteCount: z.number().int().nullable().optional(),
  spoiler: z.boolean().nullable().optional(),
  bracketTag: z.string().nullable().optional(),
  legalities: z.looseObject({ commander: z.boolean().nullable().optional() }).nullable().optional(),
});

export const spellbookAliasSchema = z.looseObject({
  id: z.string().min(1),
  variant: z.string().nullable().optional(),
});

export const spellbookBulkDocumentSchema = z.looseObject({
  timestamp: z.string().min(1),
  version: z.string().min(1),
  variants: z.array(spellbookVariantSchema),
  aliases: z.array(spellbookAliasSchema).optional(),
});

export type SpellbookVariantInput = z.infer<typeof spellbookVariantSchema>;
export type SpellbookAliasInput = z.infer<typeof spellbookAliasSchema>;
export type {
  NormalizedComboUse,
  NormalizedComboTemplate,
  NormalizedComboFeature,
  NormalizedComboVariant,
  NormalizedComboAlias,
};
