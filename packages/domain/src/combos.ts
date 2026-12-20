import { compareStrings } from './hashing.js';
import { nameKey } from './naming.js';

/**
 * Combo discovery (PLAN.md §11.1). A combo recipe is an exact-card recipe
 * imported from an external provider (Commander Spellbook) or curated
 * locally. Matching is a pure deck-content check: a complete set of cards in
 * a deck is NOT proof that the combo is executable at a given time, and
 * template requirements (Scryfall-query slots) cannot be verified from a
 * list at all — both limits surface in the match state instead of being
 * papered over.
 */
export interface ComboRequiredCard {
  /** Scryfall oracle id; the same key the catalog and deck revisions use. */
  oracleId: string;
  name: string;
  quantity: number;
  /** Provider zone codes (B/C/E/G/H/L); display data for the report. */
  zoneLocations: string[];
  /** True when the card only works from the command zone. */
  mustBeCommander: boolean;
}

export interface ComboTemplateRequirement {
  templateId: number;
  name: string;
  /** Scryfall query describing the required card class, when provided. */
  scryfallQuery: string | null;
  quantity: number;
}

export interface ComboFeatureProduced {
  featureId: number;
  name: string;
  quantity: number;
}

/**
 * PLAN.md §11.1's ComboRecipe shape, grounded in the live Spellbook variant
 * payload: every variant is one concrete recipe; `templates` are the
 * requirement slots a decklist match cannot verify locally.
 */
export interface ComboRecipe {
  /** Provider variant id (unique per recipe). */
  id: string;
  /** Provider combo id (the site-stable identifier behind variants). */
  comboId: string;
  status: string;
  required: ComboRequiredCard[];
  templates: ComboTemplateRequirement[];
  /** Human-readable outcomes/features the combo produces. */
  outcomes: string[];
  manaNeeded: string | null;
  manaValueNeeded: number | null;
  prerequisites: string[];
  description: string;
  sourceUrl: string;
  /** legalities.commander corroboration from the provider; display only. */
  commanderLegal: boolean | null;
  /**
   * Required cards the provider could not pin to a Scryfall oracle id.
   * Any count above zero makes the recipe unverifiable from a decklist
   * match: presence of those cards can be neither proven nor refuted.
   */
  unverifiableCardCount: number;
}

/**
 * The deck surface matching runs against: commanders plus mainboard only
 * (PLAN.md §11.1), with the unresolved slots carried along so an
 * unresolvable slot can never silently fail a combo piece check.
 */
export interface ComboDeckSnapshot {
  commanders: readonly string[];
  /** oracleId → total quantity across commanders ∪ mainboard. */
  cards: ReadonlyMap<string, number>;
  unresolvedSlotCount: number;
  /** Display names of unresolved slots, matched with nameKey. */
  unresolvedNames: readonly string[];
}

/**
 * Match classes (PLAN.md §11.1): complete, missing-one, missing-many,
 * unresolved — plus template-dependent for recipes whose card pieces are
 * all present but whose template requirements a list match cannot verify.
 */
export type ComboMatchState =
  'complete' | 'missing-one' | 'missing-many' | 'template-dependent' | 'unresolved';

export interface ComboMissingPiece {
  name: string;
  oracleId: string;
  mustBeCommander: boolean;
}

export interface ComboMatch {
  recipe: ComboRecipe;
  state: ComboMatchState;
  missing: ComboMissingPiece[];
  /** Echoed when state is template-dependent (or missing with templates). */
  templates: ComboTemplateRequirement[];
  /** True when a missing piece's name may hide inside an unresolved slot. */
  possiblyInUnresolvedSlot: boolean;
  warnings: string[];
}

export interface ComboMatchReport {
  matches: ComboMatch[];
  completeCount: number;
  /** Recipes whose pieces are present but templates could not be verified. */
  templateDependentCount: number;
  missingOneCount: number;
  missingManyCount: number;
  unresolvedCount: number;
}

/**
 * Piece coverage by draw count (PLAN.md §11.2): the exact probability that
 * every drawn (non-commander) piece has at least one copy within the first
 * `cardsSeen` cards of a shuffled library of `librarySize` cards. This is a
 * draw-coverage number, NOT an execution probability: tutors, sequencing,
 * interaction, mana and opponents are excluded until modeled.
 */
export interface ComboCoveragePoint {
  cardsSeen: number;
  /** 0..1, rounded to 6 decimals. */
  probability: number;
}

export interface ComboCoverage {
  comboId: string;
  recipeId: string;
  /** Pieces that must be drawn (commander-satisfied pieces are excluded). */
  drawnPieces: Array<{ name: string; oracleId: string; copies: number }>;
  librarySize: number;
  points: ComboCoveragePoint[];
}

const MAX_COVERAGE_PIECES = 12;

function bigBinomial(n: bigint, k: bigint): bigint {
  if (k < 0n || k > n) {
    return 0n;
  }
  const take = k > n - k ? n - k : k;
  let result = 1n;
  for (let i = 1n; i <= take; i += 1n) {
    result = (result * (n - take + i)) / i;
  }
  return result;
}

/**
 * Exact inclusion-exclusion over "no copy of these pieces in the window":
 * P(every piece appears ≥1 time in the first s of N) =
 *   Σ_T (-1)^|T| · C(N − m_T, s) / C(N, s),
 * where m_T is the total number of copies of the pieces in T. BigInt keeps
 * the ratio exact; the scaled division loses at most 1 unit in 10^12 per
 * term, far below the reported 6-decimal precision.
 */
export function pieceCoverageProbability(
  pieces: ReadonlyArray<{ copies: number }>,
  librarySize: number,
  cardsSeen: number,
): number | null {
  const n = BigInt(librarySize);
  const s = BigInt(cardsSeen);
  if (pieces.length === 0) {
    return null;
  }
  if (cardsSeen <= 0 || librarySize <= 0) {
    return null;
  }
  if (cardsSeen >= librarySize) {
    return 1;
  }
  const copies = pieces.map((piece) => BigInt(piece.copies));
  const denominator = bigBinomial(n, s);
  if (denominator === 0n) {
    return null;
  }
  const scale = 1_000_000_000_000n;
  let signed = 0n;
  const total = 1 << copies.length;
  for (let mask = 0; mask < total; mask += 1) {
    let excluded = 0n;
    let bits = 0;
    for (const [index, copy] of copies.entries()) {
      if ((mask & (1 << index)) !== 0) {
        excluded += copy;
        bits += 1;
      }
    }
    const term = (bigBinomial(n - excluded, s) * scale) / denominator;
    signed += bits % 2 === 0 ? term : -term;
  }
  const clamped = signed < 0n ? 0n : signed > scale ? scale : signed;
  return Number(clamped) / Number(scale);
}

/**
 * Match every recipe against a deck snapshot. Deterministic: matches are
 * ordered by combo id then variant id (code-unit order), never by insertion
 * order of the dataset.
 */
export function matchComboRecipes(
  recipes: readonly ComboRecipe[],
  snapshot: ComboDeckSnapshot,
): ComboMatchReport {
  const commanderSet = new Set(snapshot.commanders);
  const unresolvedNameKeys = new Set([...snapshot.unresolvedNames].map((name) => nameKey(name)));
  const matches: ComboMatch[] = [];
  for (const recipe of recipes) {
    const warnings: string[] = [];
    if (recipe.required.length === 0) {
      warnings.push('recipe has no required cards');
    }
    const missing: ComboMissingPiece[] = [];
    for (const card of recipe.required) {
      const satisfied = card.mustBeCommander
        ? commanderSet.has(card.oracleId)
        : (snapshot.cards.get(card.oracleId) ?? 0) >= card.quantity;
      if (!satisfied) {
        missing.push({
          name: card.name,
          oracleId: card.oracleId,
          mustBeCommander: card.mustBeCommander,
        });
      }
    }
    const possiblyInUnresolvedSlot =
      missing.length > 0 && missing.some((piece) => unresolvedNameKeys.has(nameKey(piece.name)));
    let state: ComboMatchState;
    if (recipe.unverifiableCardCount > 0) {
      state = 'unresolved';
      warnings.push(
        `${recipe.unverifiableCardCount} required card(s) have no oracle id in the provider dataset`,
      );
    } else if (warnings.length > 0) {
      state = 'unresolved';
    } else if (missing.length === 0 && recipe.templates.length === 0) {
      state = 'complete';
    } else if (missing.length === 0) {
      state = 'template-dependent';
      warnings.push(
        `${recipe.templates.length} template requirement(s) cannot be verified from a decklist`,
      );
    } else if (possiblyInUnresolvedSlot) {
      state = 'unresolved';
      warnings.push(
        'a missing piece may be present as an unresolved deck slot; resolve the catalog and re-run',
      );
    } else {
      state = missing.length === 1 ? 'missing-one' : 'missing-many';
    }
    matches.push({
      recipe,
      state,
      missing,
      templates: recipe.templates,
      possiblyInUnresolvedSlot,
      warnings,
    });
  }
  matches.sort((a, b) => {
    const byCombo = compareStrings(a.recipe.comboId, b.recipe.comboId);
    return byCombo !== 0 ? byCombo : compareStrings(a.recipe.id, b.recipe.id);
  });
  const report: ComboMatchReport = {
    matches,
    completeCount: 0,
    templateDependentCount: 0,
    missingOneCount: 0,
    missingManyCount: 0,
    unresolvedCount: 0,
  };
  for (const match of matches) {
    if (match.state === 'complete') {
      report.completeCount += 1;
    } else if (match.state === 'template-dependent') {
      report.templateDependentCount += 1;
    } else if (match.state === 'missing-one') {
      report.missingOneCount += 1;
    } else if (match.state === 'missing-many') {
      report.missingManyCount += 1;
    } else {
      report.unresolvedCount += 1;
    }
  }
  return report;
}

/**
 * Draw-coverage curve for one complete match. Returns null when the combo
 * has no drawn pieces (everything sits in the command zone), too many
 * pieces to enumerate honestly, or the snapshot does not actually contain
 * the pieces (coverage is only meaningful for complete matches).
 */
export function comboPieceCoverage(
  recipe: ComboRecipe,
  snapshot: ComboDeckSnapshot,
  options: { librarySize: number; cardsSeenPoints?: readonly number[] },
): ComboCoverage | null {
  const cardsSeenPoints = options.cardsSeenPoints ?? [7, 9, 13, 17, 21];
  if (recipe.unverifiableCardCount > 0) {
    return null;
  }
  const commanderSet = new Set(snapshot.commanders);
  const drawnPieces: ComboCoverage['drawnPieces'] = [];
  for (const card of recipe.required) {
    if (card.mustBeCommander && commanderSet.has(card.oracleId)) {
      continue;
    }
    const copies = snapshot.cards.get(card.oracleId) ?? 0;
    if (copies < card.quantity) {
      return null;
    }
    drawnPieces.push({ name: card.name, oracleId: card.oracleId, copies });
  }
  if (drawnPieces.length === 0) {
    return null;
  }
  if (drawnPieces.length > MAX_COVERAGE_PIECES) {
    return null;
  }
  const points: ComboCoveragePoint[] = [];
  for (const cardsSeen of [...cardsSeenPoints].sort((a, b) => a - b)) {
    const probability = pieceCoverageProbability(
      drawnPieces.map((piece) => ({ copies: piece.copies })),
      options.librarySize,
      cardsSeen,
    );
    if (probability === null) {
      return null;
    }
    points.push({ cardsSeen, probability: Math.round(probability * 1_000_000) / 1_000_000 });
  }
  return {
    comboId: recipe.comboId,
    recipeId: recipe.id,
    drawnPieces,
    librarySize: options.librarySize,
    points,
  };
}
