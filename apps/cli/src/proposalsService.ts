import type { BindingDecisionRecord, GauntletProposalsReport } from '@moxfield-companion/contracts';
import {
  classifyVariantFeatures,
  proposeFamilyBinding,
  type BindingDeckSurfaceInput,
} from '@moxfield-companion/analysis';
import { loadReadinessEvidence } from '@moxfield-companion/simulation';
import { compareStrings, notFound } from '@moxfield-companion/domain';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import { manaLoopCounterDamageFamily } from '@moxfield-companion/contracts';
import {
  loadDeckCandidateInventory,
  type ReadinessDeckSelection,
} from './deckCandidateInventory.js';

/**
 * Binding-proposal assembly service (qualification milestone): orchestrates
 * the read-only proposal pipeline for the thin `gauntlet proposals` command
 * — exact-revision resolution, rich candidate projection + matching, the
 * deterministic feature-ID classification, and the typed allowlisted
 * mana-loop-to-counter-damage binding family. Opens no database itself (the
 * caller owns the genuine read-only handle), starts no engine, contacts no
 * provider, writes no recipe, reviews nothing and enqueues nothing.
 */

export type { ReadinessDeckSelection };

export interface ProposalsServiceOptions {
  /** Path to the real fixture-suite evidence artifact (read-only load). */
  evidencePath: string;
}

/**
 * Builds the proposals report for the given deck selections. Selections
 * arrive pre-resolved as deck rows; revision resolution (including unknown
 * and wrong-owner rejection) happens here per deck. An optional variant id
 * narrows the inventory to exactly one candidate (unknown ids fail).
 */
export function buildProposalsReport(
  handle: DatabaseHandle,
  selections: readonly ReadinessDeckSelection[],
  options: ProposalsServiceOptions,
  scope: GauntletProposalsReport['scope'],
  requestedVariantId: string | null,
): GauntletProposalsReport {
  const family = manaLoopCounterDamageFamily();
  const evidence = loadReadinessEvidence(options.evidencePath);
  const warnings: string[] = [];
  if (evidence.state === 'unavailable') {
    warnings.push(
      `fixture evidence unavailable: ${evidence.unavailableReason ?? 'not configured'}`,
    );
  }
  const decks = selections.map((selection) =>
    buildDeckProposals(handle, selection, family, evidence, requestedVariantId),
  );
  decks.sort((a, b) => compareStrings(a.deckId, b.deckId));
  return {
    schemaVersion: 1,
    command: 'gauntlet-proposals',
    ok: true,
    scope,
    familyId: family.familyId,
    taxonomyVersion: family.taxonomyVersion,
    allowlistVersion: family.allowlistVersion,
    evidence: {
      state: evidence.state,
      unavailableReason: evidence.unavailableReason,
      identity:
        evidence.identity === null
          ? null
          : {
              engineBuild: evidence.identity.engineBuild,
              engineJarSha256: evidence.identity.engineJarSha256,
              launcherSha256: evidence.identity.launcherSha256,
              fixturesDigest: evidence.identity.fixturesDigest,
              recipesDigest: evidence.identity.recipesDigest,
            },
    },
    decks,
    warnings: [...new Set(warnings)].sort(compareStrings),
  };
}

function buildDeckProposals(
  handle: DatabaseHandle,
  selection: ReadinessDeckSelection,
  family: ReturnType<typeof manaLoopCounterDamageFamily>,
  evidence: ReturnType<typeof loadReadinessEvidence>,
  requestedVariantId: string | null,
): GauntletProposalsReport['decks'][number] {
  const { deck } = selection;
  const warnings: string[] = [];
  const inventory = loadDeckCandidateInventory(handle, deck, selection.requestedRevisionId);
  let candidates = inventory.candidates;
  if (requestedVariantId !== null) {
    const selected = candidates.find((candidate) => candidate.variantId === requestedVariantId);
    if (selected === undefined) {
      throw notFound(
        `variant ${requestedVariantId} is not a candidate of deck ${deck.id} at revision ${inventory.revisionId ?? '(none)'}`,
      );
    }
    candidates = [selected];
  }
  if (inventory.dataset === null) {
    warnings.push(
      'no active local combo dataset: candidate knowledge is unknown; run `companion combos sync` first (proposals never download)',
    );
  }
  const deckSurface: BindingDeckSurfaceInput = {
    deckId: deck.id,
    revisionId: inventory.revisionId ?? '',
    functionalHash: inventory.functionalHash ?? '',
    cards: inventory.slots.map((slot) => ({
      oracleId: slot.oracleId,
      name: slot.canonicalName,
      board: slot.board,
      quantity: slot.quantity,
    })),
    colors: [...new Set(inventory.slots.flatMap((slot) => [...slot.colorIdentity]))].sort(
      compareStrings,
    ),
  };
  const records: BindingDecisionRecord[] = candidates.map((candidate) => {
    const classification = classifyVariantFeatures(candidate);
    const attempt = proposeFamilyBinding({
      family,
      candidate,
      deck: deckSurface,
      evidence,
      datasetId: inventory.dataset === null ? 'unknown' : inventory.dataset.datasetId,
      datasetDigest: inventory.dataset === null ? 'unknown' : inventory.dataset.digest,
    });
    return {
      variantId: candidate.variantId,
      comboId: candidate.comboId,
      decision: attempt.decision,
      reasons: attempt.reasons,
      proposal: attempt.proposal,
      classification,
      candidate,
    };
  });
  records.sort(
    (a, b) => compareStrings(a.comboId, b.comboId) || compareStrings(a.variantId, b.variantId),
  );
  return {
    deckId: deck.id,
    deckName: deck.name,
    revisionId: inventory.revisionId,
    functionalHash: inventory.functionalHash,
    dataset: inventory.dataset,
    candidates: records,
    warnings: [...new Set(warnings)].sort(compareStrings),
  };
}
