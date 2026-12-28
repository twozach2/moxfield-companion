import type { ReadinessCandidateRecord } from '@moxfield-companion/contracts';
import {
  incompleteData,
  type ComboMatchReport,
  type ComboRecipe,
} from '@moxfield-companion/domain';
import { inArray } from 'drizzle-orm';
import type { DbExecutor } from '../db.js';
import { comboCards, comboRecords, type ComboCardRow, type ComboRecordRow } from '../schema.js';
import { recipeFromRow } from './query.js';

/**
 * Rich local candidate projection (qualification milestone): the full
 * dataset metadata readiness and the classifier/binder need — stable
 * feature IDs, template constraints with zones, per-card zone/state
 * conditions — instead of the reduced matcher projection that drops some
 * of them. Read-only over the active dataset's content rows; matching runs
 * downstream against the shared domain recipes returned alongside.
 */

/** The stored candidate shape before match results are joined in. */
export type StoredReadinessCandidate = Omit<
  ReadinessCandidateRecord,
  'matchState' | 'missing' | 'possiblyInUnresolvedSlot'
>;

export interface ReadinessCandidateProjection {
  /** Domain recipe for the shared pure matcher (same parsing rules). */
  recipe: ComboRecipe;
  /** Rich stored metadata; match fields are joined by the caller. */
  stored: StoredReadinessCandidate;
}

function parseStoredJson<T>(text: string, label: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw incompleteData(`corrupt stored JSON in ${label}: ${(error as Error).message}`);
  }
}

function cardStates(
  row: ComboCardRow,
): ReadinessCandidateRecord['requiredCards'][number]['cardStates'] {
  const parsed = parseStoredJson<{
    battlefield?: string | null;
    exile?: string | null;
    library?: string | null;
    graveyard?: string | null;
  }>(row.cardStatesJson, 'cardStatesJson');
  const states = {
    battlefield: parsed.battlefield ?? null,
    exile: parsed.exile ?? null,
    library: parsed.library ?? null,
    graveyard: parsed.graveyard ?? null,
  };
  return Object.values(states).every((value) => value === null) ? null : states;
}

/**
 * Loads the given variants with their full stored metadata plus the domain
 * recipes for matching. Order follows the caller's ids; consumers apply
 * their own deterministic sort.
 */
export function loadReadinessCandidates(
  db: DbExecutor,
  variantIds: readonly string[],
): ReadinessCandidateProjection[] {
  const ids = [...new Set(variantIds)];
  if (ids.length === 0) {
    return [];
  }
  const records = new Map<string, ComboRecordRow>();
  for (let i = 0; i < ids.length; i += 500) {
    for (const row of db
      .select()
      .from(comboRecords)
      .where(inArray(comboRecords.id, ids.slice(i, i + 500)))
      .all()) {
      records.set(row.id, row);
    }
  }
  const cardsByVariant = new Map<string, ComboCardRow[]>();
  for (let i = 0; i < ids.length; i += 500) {
    for (const row of db
      .select()
      .from(comboCards)
      .where(inArray(comboCards.variantId, ids.slice(i, i + 500)))
      .all()) {
      const bucket = cardsByVariant.get(row.variantId);
      if (bucket === undefined) {
        cardsByVariant.set(row.variantId, [row]);
      } else {
        bucket.push(row);
      }
    }
  }
  const projections: ReadinessCandidateProjection[] = [];
  for (const id of ids) {
    const record = records.get(id);
    if (record === undefined) {
      continue;
    }
    const cards = (cardsByVariant.get(id) ?? []).sort((a, b) => a.cardIndex - b.cardIndex);
    projections.push({
      recipe: recipeFromRow(record, cards),
      stored: {
        variantId: record.id,
        comboId: record.comboId,
        status: record.status,
        requiredCards: cards.map((card) => ({
          oracleId: card.oracleId,
          name: card.cardName,
          quantity: card.quantity,
          zoneLocations: parseStoredJson<string[]>(card.zoneLocationsJson, 'zoneLocationsJson'),
          mustBeCommander: card.mustBeCommander,
          cardStates: cardStates(card),
          usedFace: card.usedFace,
        })),
        templates: parseStoredJson<ReadinessCandidateRecord['templates']>(
          record.requiresJson,
          'requiresJson',
        ),
        features: parseStoredJson<ReadinessCandidateRecord['features']>(
          record.producesJson,
          'producesJson',
        ),
        ofIds: parseStoredJson<number[]>(record.ofJson, 'ofJson'),
        includesIds: parseStoredJson<number[]>(record.includesJson, 'includesJson'),
        manaNeeded: record.manaNeeded,
        manaValueNeeded: record.manaValueNeeded,
        prerequisites: [record.easyPrerequisites, record.notablePrerequisites].filter(
          (text): text is string => text !== null && text.trim() !== '',
        ),
        description: record.description ?? '',
        sourceUrl: record.sourceUrl,
        commanderLegal: record.commanderLegal,
        identity: record.identity,
        unverifiableCardCount: cards.filter((card) => card.oracleId === null).length,
        warnings: [],
      },
    });
  }
  return projections;
}

/**
 * Joins match results into the stored projections to produce the full
 * report-ready candidate inventory. Every projected id was fed to the
 * matcher, so a missing match result is a caller bug and fails loudly
 * rather than mislabeling a candidate as matched.
 */
export function joinReadinessCandidates(
  projections: readonly ReadinessCandidateProjection[],
  matches: ComboMatchReport,
): ReadinessCandidateRecord[] {
  const byVariant = new Map(matches.matches.map((match) => [match.recipe.id, match]));
  return projections.map(({ stored }) => {
    const match = byVariant.get(stored.variantId);
    if (match === undefined) {
      throw incompleteData(
        `candidate ${stored.variantId} has no match result; the candidate query and matcher input diverged`,
      );
    }
    return {
      ...stored,
      matchState: match.state,
      // The domain matcher records an unpinnable piece as an empty oracle id;
      // the report projection keeps that honest as null (unknown), never ''.
      missing: match.missing.map((piece) => ({
        name: piece.name,
        oracleId: piece.oracleId === '' ? null : piece.oracleId,
        mustBeCommander: piece.mustBeCommander,
      })),
      possiblyInUnresolvedSlot: match.possiblyInUnresolvedSlot,
      warnings: match.warnings,
    };
  });
}
