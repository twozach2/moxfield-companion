import type { DeckReadinessRecord, GauntletReadinessReport } from '@moxfield-companion/contracts';
import { computeDeckReadiness } from '@moxfield-companion/analysis';
import {
  applyReadinessReviews,
  loadReadinessEvidence,
  loadReadinessReviewArtifacts,
  readinessEnvironment,
} from '@moxfield-companion/simulation';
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
  const inventory = loadDeckCandidateInventory(handle, deck, selection.requestedRevisionId);
  const reviewApplications = applyReadinessReviews(
    handle.db,
    deck.id,
    inventory.revisionId,
    reviewArtifacts,
  );
  return computeDeckReadiness({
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
}
