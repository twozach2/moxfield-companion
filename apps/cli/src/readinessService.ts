import type {
  DeckReadinessRecord,
  GauntletReadinessReport,
  GauntletReadinessReview,
  ReadinessReviewApplicationInput,
} from '@moxfield-companion/contracts';
import { computeDeckReadiness } from '@moxfield-companion/analysis';
import {
  applyReadinessReviews,
  loadReadinessEvidence,
  loadReadinessReviewArtifacts,
  readinessEnvironment,
  type LoadedReviewArtifact,
} from '@moxfield-companion/simulation';
import { compareStrings } from '@moxfield-companion/domain';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  loadDeckCandidateInventory,
  type ReadinessDeckSelection,
} from './deckCandidateInventory.js';

/**
 * Readiness assembly service (qualification milestone): orchestrates the
 * read-only readiness pipeline for the thin `gauntlet readiness` command —
 * exact-revision resolution, rich candidate projection + matching, explicit
 * review-artifact application, real fixture-evidence loading and the pure
 * readiness reducer. Opens no database itself (the caller owns the genuine
 * read-only handle), starts no engine, contacts no provider, enqueues
 * nothing, and never reviews or mutates anything.
 */

export type { ReadinessDeckSelection };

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
  const decks: DeckReadinessRecord[] = selections.map(
    (selection) =>
      evaluateDeckReadiness(handle, selection, reviews.artifacts, evidence, environment).record,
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

/** One deck's readiness record plus the review artifact admission binds. */
export interface DeckReadinessEvaluation {
  record: DeckReadinessRecord;
  /** The applied (active) review artifact; null when no review applied. */
  activeReview: GauntletReadinessReview | null;
}

/**
 * Builds one deck's readiness record and resolves the active review
 * artifact exactly as the reducer does (applicable reviews sorted by
 * review id, then source file; lowest wins) so the run preflight binds
 * admission to the same review the readiness record displays as applied.
 */
export function evaluateDeckReadiness(
  handle: DatabaseHandle,
  selection: ReadinessDeckSelection,
  reviewArtifacts: readonly LoadedReviewArtifact[],
  evidence: ReturnType<typeof loadReadinessEvidence>,
  environment: ReturnType<typeof readinessEnvironment>,
): DeckReadinessEvaluation {
  const { deck } = selection;
  const inventory = loadDeckCandidateInventory(handle, deck, selection.requestedRevisionId);
  const reviewApplications = applyReadinessReviews(
    handle.db,
    deck.id,
    inventory.revisionId,
    reviewArtifacts,
  );
  const record = computeDeckReadiness({
    deckId: deck.id,
    deckName: deck.name,
    revisionId: inventory.revisionId,
    functionalHash: inventory.functionalHash,
    mainboardCardNames: inventory.mainboardCardNames,
    dataset: inventory.dataset,
    candidates: inventory.candidates,
    reviewApplications,
    evidence,
    environment,
  });
  const applicable = reviewApplications
    .filter(
      (
        application,
      ): application is ReadinessReviewApplicationInput & {
        artifact: GauntletReadinessReview;
      } => application.state === 'applicable' && application.artifact !== null,
    )
    .sort(
      (a, b) =>
        compareStrings(a.artifact.reviewId, b.artifact.reviewId) ||
        compareStrings(a.sourceFile, b.sourceFile),
    );
  return { record, activeReview: applicable[0]?.artifact ?? null };
}
