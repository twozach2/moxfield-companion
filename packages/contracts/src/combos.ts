import type { ComboMatchState, ComboRecipe } from '@moxfield-companion/domain';

/**
 * Combo discovery contracts (PLAN.md §11, M7). Normalized Spellbook shapes
 * live here so providers (normalize), storage (persist) and the CLI (report)
 * share one definition; the zod schemas that produce them live in the
 * providers package against the live payload.
 */

export interface NormalizedComboUse {
  cardId: number;
  cardName: string;
  /** Null when the provider could not pin the card to an oracle id. */
  oracleId: string | null;
  quantity: number;
  zoneLocations: string[];
  mustBeCommander: boolean;
  usedFace: number | null;
  battlefieldCardState: string | null;
  exileCardState: string | null;
  libraryCardState: string | null;
  graveyardCardState: string | null;
}

export interface NormalizedComboTemplate {
  templateId: number;
  name: string;
  scryfallQuery: string | null;
  quantity: number;
  zoneLocations: string[];
  mustBeCommander: boolean;
}

export interface NormalizedComboFeature {
  featureId: number;
  name: string;
  uncountable: boolean | null;
  status: string | null;
  quantity: number;
}

export interface NormalizedComboVariant {
  id: string;
  /** Site-stable combo id (first dash segment of the variant id). */
  comboId: string;
  status: string;
  uses: NormalizedComboUse[];
  requires: NormalizedComboTemplate[];
  produces: NormalizedComboFeature[];
  ofIds: number[];
  includesIds: number[];
  identity: string | null;
  manaNeeded: string | null;
  manaValueNeeded: number | null;
  easyPrerequisites: string | null;
  notablePrerequisites: string | null;
  description: string | null;
  notes: string | null;
  popularity: number | null;
  salt: string | null;
  saltVoteCount: number | null;
  spoiler: boolean;
  bracketTag: string | null;
  commanderLegal: boolean | null;
}

export interface NormalizedComboAlias {
  id: string;
  variantId: string | null;
}

/**
 * Convert a normalized provider variant into the domain recipe shape (pure;
 * shared by the dataset-backed CLI path and the opt-in external path).
 */
export function comboRecipeFromNormalized(variant: NormalizedComboVariant): ComboRecipe {
  return {
    id: variant.id,
    comboId: variant.comboId,
    status: variant.status,
    required: variant.uses.map((use) => ({
      oracleId: use.oracleId ?? '',
      name: use.cardName,
      quantity: use.quantity,
      zoneLocations: use.zoneLocations,
      mustBeCommander: use.mustBeCommander,
    })),
    templates: variant.requires.map((template) => ({
      templateId: template.templateId,
      name: template.name,
      scryfallQuery: template.scryfallQuery,
      quantity: template.quantity,
    })),
    outcomes: variant.produces.map((feature) => feature.name),
    manaNeeded: variant.manaNeeded,
    manaValueNeeded: variant.manaValueNeeded,
    prerequisites: [variant.easyPrerequisites, variant.notablePrerequisites].filter(
      (text): text is string => text !== null && text.trim() !== '',
    ),
    description: variant.description ?? '',
    sourceUrl: `https://commanderspellbook.com/combo/${variant.comboId}/`,
    commanderLegal: variant.commanderLegal,
    unverifiableCardCount: variant.uses.filter((use) => use.oracleId === null).length,
  };
}

export interface CombosSyncReport {
  schemaVersion: 1;
  command: 'combos-sync';
  ok: boolean;
  datasetId: string;
  source: string;
  version: string;
  datasetTimestamp: string;
  digest: string;
  variantCount: number;
  aliasCount: number;
  /** False when this exact dataset digest was already active (no rewrite). */
  promoted: boolean;
  /** Required cards the provider could not pin to an oracle id. */
  unverifiableCardCount: number;
  warnings: string[];
}

/** One listed combo match in a deck report. */
export interface CombosDeckMatch {
  comboId: string;
  variantId: string;
  state: ComboMatchState;
  status: string;
  /** Missing piece display names. */
  missing: string[];
  /** Human-readable outcomes/features produced. */
  outcomes: string[];
  manaNeeded: string | null;
  commanderLegal: boolean | null;
  sourceUrl: string;
  /** Variants of this combo included in the report (dedupe helper). */
  variantCount: number;
  /**
   * 'external-provider' when the provider's own engine verified the match
   * (estimate-bracket relevant flag) — notably how template-dependent
   * combos get promoted to complete under --external.
   */
  verifiedBy?: 'external-provider';
  /** Draw-coverage points for complete matches (null when not computed). */
  coveragePoints: Array<{ cardsSeen: number; probability: number }> | null;
}

export interface CombosDeckReport {
  schemaVersion: 1;
  command: 'combos-deck';
  ok: boolean;
  deckId: string;
  deckName: string;
  revisionId: string | null;
  functionalHash: string | null;
  dataset: { id: string; version: string; timestamp: string } | null;
  cards: { commanders: number; mainboard: number; unresolvedSlots: number };
  summary: {
    complete: number;
    templateDependent: number;
    missingOne: number;
    missingMany: number;
    unresolved: number;
  };
  complete: CombosDeckMatch[];
  templateDependent: CombosDeckMatch[];
  missingOne: CombosDeckMatch[];
  unresolved: CombosDeckMatch[];
  warnings: string[];
  /**
   * Present only with --external (explicit opt-in, PLAN.md §11): the
   * provider's own relevance classification of the deck's combos.
   */
  external?: {
    cached: boolean;
    fetchedAt: string;
    providerVersion: string;
    bracketTag: string | null;
    relevantCount: number;
  } | null;
}

export interface CombosStatusReport {
  schemaVersion: 1;
  command: 'combos-status';
  ok: boolean;
  dataset: {
    id: string;
    version: string;
    timestamp: string;
    variantCount: number;
    importedAt: string;
  } | null;
  historyCount: number;
  warnings: string[];
}
