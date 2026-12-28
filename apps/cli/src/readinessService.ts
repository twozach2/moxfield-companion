import type {
  DeckReadinessRecord,
  GauntletReadinessReport,
  ReadinessCandidateRecord,
} from '@moxfield-companion/contracts';
import { computeDeckReadiness } from '@moxfield-companion/analysis';
import { matchComboRecipes } from '@moxfield-companion/domain';
import {
  applyReadinessReviews,
  loadReadinessEvidence,
  loadReadinessReviewArtifacts,
  readinessEnvironment,
  resolveReadinessRevision,
} from '@moxfield-companion/simulation';
import {
  buildDeckSurface,
  candidateComboVariantIds,
  comboDatasetStatus,
  getRevisionCards,
  joinReadinessCandidates,
  loadReadinessCandidates,
  resolveCatalogSlots,
  type DatabaseHandle,
  type DeckRow,
} from '@moxfield-companion/storage';

/**
 * Readiness assembly service (qualification milestone): orchestrates the
 * read-only readiness pipeline for the thin `gauntlet readiness` command —
 * exact-revision resolution, rich candidate projection + matching, explicit
 * review-artifact application, real fixture-evidence loading and the pure
 * readiness reducer. Opens no database itself (the caller owns the genuine
 * read-only handle), starts no engine, contacts no provider, enqueues
 * nothing, and never reviews or mutates anything.
 */

export interface ReadinessDeckSelection {
  deck: DeckRow;
  /** Explicit `--revision` (single-deck scope only); null selects current. */
  requestedRevisionId: string | null;
}

export interface ReadinessServiceOptions {
  /** Directory of explicit local review artifacts (read-only scan). */
  reviewsDir: string;
  /** Path to the real fixture-suite evidence artifact (read-only load). */
  evidencePath: string;
}

/**
 * Builds the readiness report for the given deck selections. Selections
 * arrive pre-resolved as deck rows; revision resolution (including unknown
 * and wrong-owner rejection) happens here per deck.
 */
export function buildReadinessReport(
  handle: DatabaseHandle,
  selections: readonly ReadinessDeckSelection[],
  options: ReadinessServiceOptions,
  scope: GauntletReadinessReport['scope'],
): GauntletReadinessReport {
  const evidence = loadReadinessEvidence(options.evidencePath);
  const reviews = loadReadinessReviewArtifacts(options.reviewsDir);
  const environment = readinessEnvironment();
  const warnings: string[] = [];
  if (reviews.warning !== null) {
    warnings.push(reviews.warning);
  }
  if (evidence.state === 'unavailable') {
    warnings.push(
      `fixture evidence unavailable: ${evidence.unavailableReason ?? 'not configured'}`,
    );
  }
  const decks: DeckReadinessRecord[] = selections.map((selection) =>
    buildDeckReadinessRecord(handle, selection, reviews.artifacts, evidence, environment),
  );
  decks.sort((a, b) => (a.deckId < b.deckId ? -1 : a.deckId > b.deckId ? 1 : 0));
  return {
    schemaVersion: 1,
    command: 'gauntlet-readiness',
    ok: true,
    scope,
    decks,
    warnings: [...new Set(warnings)].sort(),
  };
}

function buildDeckReadinessRecord(
  handle: DatabaseHandle,
  selection: ReadinessDeckSelection,
  reviewArtifacts: ReturnType<typeof loadReadinessReviewArtifacts>['artifacts'],
  evidence: ReturnType<typeof loadReadinessEvidence>,
  environment: ReturnType<typeof readinessEnvironment>,
): DeckReadinessRecord {
  const { deck } = selection;
  const revision = resolveReadinessRevision(handle.db, deck, selection.requestedRevisionId);
  const datasetRow = comboDatasetStatus(handle.db).activeDataset;
  const dataset =
    datasetRow === null
      ? null
      : {
          datasetId: datasetRow.id,
          source: datasetRow.source,
          version: datasetRow.version,
          digest: datasetRow.digest,
          variantCount: datasetRow.variantCount,
        };
  let candidates: ReadinessCandidateRecord[] = [];
  let mainboardCardNames: string[] = [];
  if (revision.revisionId !== null) {
    const cards = getRevisionCards(handle.db, revision.revisionId);
    const resolved = resolveCatalogSlots(
      handle.db,
      cards.map((row) => ({
        board: row.board,
        quantity: row.quantity,
        rawName: row.rawName,
        oracleId: row.oracleId,
        printingId: row.printingId,
        setCode: row.setCode,
        collectorNumber: row.collectorNumber,
        language: row.language,
      })),
    );
    const surface = buildDeckSurface(cards, resolved);
    mainboardCardNames = cards
      .filter((row) => row.board === 'mainboard')
      .map((row) => row.canonicalName ?? row.rawName);
    const candidateIds = candidateComboVariantIds(handle.db, [...surface.snapshot.cards.keys()]);
    const projections = loadReadinessCandidates(handle.db, candidateIds);
    const matches = matchComboRecipes(
      projections.map((projection) => projection.recipe),
      surface.snapshot,
    );
    candidates = joinReadinessCandidates(projections, matches);
  }
  const reviewApplications = applyReadinessReviews(
    handle.db,
    deck.id,
    revision.revisionId,
    reviewArtifacts,
  );
  return computeDeckReadiness({
    deckId: deck.id,
    deckName: deck.name,
    revisionId: revision.revisionId,
    functionalHash: revision.functionalHash,
    mainboardCardNames,
    dataset,
    candidates,
    reviewApplications,
    evidence,
    environment,
  });
}
