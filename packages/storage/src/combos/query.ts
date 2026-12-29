import type {
  NormalizedComboFeature,
  NormalizedComboTemplate,
} from '@moxfield-companion/contracts';
import { compareStrings, incompleteData, type ComboRecipe } from '@moxfield-companion/domain';
import { inArray } from 'drizzle-orm';
import type { DbExecutor } from '../db.js';
import {
  comboCards,
  comboExternalReports,
  comboRecords,
  type ComboCardRow,
  type ComboRecordRow,
} from '../schema.js';

/**
 * Read-side helpers for offline combo matching (PLAN.md §11.1): candidate
 * variants are found by oracle-id intersection against the deck's cards,
 * then assembled into domain ComboRecipes for the pure matcher. All reads
 * run against the active dataset's content rows only.
 */

function parseStoredJson<T>(text: string, label: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw incompleteData(`corrupt stored JSON in ${label}: ${(error as Error).message}`);
  }
}

/**
 * Variant ids whose cards intersect the given oracle ids. This is the
 * superset of every possibly-relevant combo (a complete combo must contain
 * only deck cards, so it certainly shares at least one).
 */
export function candidateComboVariantIds(db: DbExecutor, oracleIds: readonly string[]): string[] {
  const ids = [...new Set(oracleIds)].sort(compareStrings);
  const found = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = db
      .select({ variantId: comboCards.variantId })
      .from(comboCards)
      .where(inArray(comboCards.oracleId, chunk))
      .all();
    for (const row of rows) {
      found.add(row.variantId);
    }
  }
  return [...found].sort(compareStrings);
}

/**
 * Reduced domain recipe for one stored variant. Shared by the matcher path
 * and the rich readiness projection: cards with a null oracle id surface
 * through `unverifiableCardCount` and force the `unresolved` match state
 * downstream — never a silent pass.
 */
export function recipeFromRow(record: ComboRecordRow, cards: ComboCardRow[]): ComboRecipe {
  const templates = parseStoredJson<NormalizedComboTemplate[]>(record.requiresJson, 'requiresJson');
  const produces = parseStoredJson<NormalizedComboFeature[]>(record.producesJson, 'producesJson');
  return {
    id: record.id,
    comboId: record.comboId,
    status: record.status,
    required: cards.map((card) => ({
      oracleId: card.oracleId ?? '',
      name: card.cardName,
      quantity: card.quantity,
      zoneLocations: parseStoredJson<string[]>(card.zoneLocationsJson, 'zoneLocationsJson'),
      mustBeCommander: card.mustBeCommander,
    })),
    templates: templates.map((template) => ({
      templateId: template.templateId,
      name: template.name,
      scryfallQuery: template.scryfallQuery,
      quantity: template.quantity,
    })),
    outcomes: produces.map((feature) => feature.name),
    manaNeeded: record.manaNeeded,
    manaValueNeeded: record.manaValueNeeded,
    prerequisites: [record.easyPrerequisites, record.notablePrerequisites].filter(
      (text): text is string => text !== null && text.trim() !== '',
    ),
    description: record.description ?? '',
    sourceUrl: record.sourceUrl,
    commanderLegal: record.commanderLegal,
    unverifiableCardCount: cards.filter((card) => card.oracleId === null).length,
  };
}

/**
 * Load the given variants as domain recipes. Cards with a null oracle id
 * surface through `unverifiableCardCount` and force the `unresolved` match
 * state downstream — never a silent pass.
 */
export function loadComboRecipes(db: DbExecutor, variantIds: readonly string[]): ComboRecipe[] {
  const ids = [...new Set(variantIds)].sort(compareStrings);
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
  const recipes: ComboRecipe[] = [];
  for (const id of ids) {
    const record = records.get(id);
    if (record === undefined) {
      continue;
    }
    const cards = (cardsByVariant.get(id) ?? []).sort((a, b) => a.cardIndex - b.cardIndex);
    recipes.push(recipeFromRow(record, cards));
  }
  recipes.sort((a, b) => {
    const byCombo = compareStrings(a.comboId, b.comboId);
    return byCombo !== 0 ? byCombo : compareStrings(a.id, b.id);
  });
  return recipes;
}

export interface ExternalReportKey {
  deckId: string;
  functionalHash: string;
  catalogVersionId: string;
  providerVersion: string;
}

export function externalReportId(key: ExternalReportKey): string {
  return ['combos-external', key.providerVersion, key.catalogVersionId, key.functionalHash].join(
    ':',
  );
}

export interface ExternalReportRecord {
  responseJson: string;
  requestJson: string;
  fetchedAt: string;
}

export function saveExternalComboReport(
  db: DbExecutor,
  key: ExternalReportKey,
  record: ExternalReportRecord,
): void {
  db.insert(comboExternalReports)
    .values({
      id: externalReportId(key),
      deckId: key.deckId,
      functionalHash: key.functionalHash,
      catalogVersionId: key.catalogVersionId,
      providerVersion: key.providerVersion,
      responseJson: record.responseJson,
      requestJson: record.requestJson,
      fetchedAt: record.fetchedAt,
    })
    .onConflictDoUpdate({
      target: comboExternalReports.id,
      set: {
        responseJson: record.responseJson,
        requestJson: record.requestJson,
        fetchedAt: record.fetchedAt,
      },
    })
    .run();
}

export function loadExternalComboReport(
  db: DbExecutor,
  key: ExternalReportKey,
): ExternalReportRecord | null {
  const row = db
    .select()
    .from(comboExternalReports)
    .where(inArray(comboExternalReports.id, [externalReportId(key)]))
    .get();
  if (row === undefined) {
    return null;
  }
  return {
    responseJson: row.responseJson,
    requestJson: row.requestJson,
    fetchedAt: row.fetchedAt,
  };
}
