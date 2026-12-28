import type {
  DeckReadinessRecord,
  GauntletCollectionMode,
  GauntletPackManifest,
  GauntletReadinessReview,
  ReadinessEvidenceInput,
} from '@moxfield-companion/contracts';
import { evaluateRunAdmission, type RunAdmissionDecision } from '@moxfield-companion/analysis';
import {
  loadReadinessEvidence,
  loadReadinessReviewArtifacts,
  readinessEnvironment,
  type LoadedReviewArtifact,
} from '@moxfield-companion/simulation';
import {
  getRevision,
  getRevisionCards,
  type DatabaseHandle,
  type DeckRow,
} from '@moxfield-companion/storage';
import { evaluateDeckEligibility, type DeckEligibilityDecision } from './deckEligibility.js';
import { evaluateDeckReadiness } from './readinessService.js';
import type { LoadedRuleset } from './rulesets.js';

/**
 * Collection admission (qualification milestone, VAL-QUAL-012): the shared
 * read-side evaluation behind `gauntlet preview` and the explicit
 * qualified-enqueue preflight. Opens no database itself, writes nothing,
 * starts no engine: callers hand in a read-only (or writer, for enqueue)
 * handle plus the requested identities, and receive per-deck eligibility,
 * exact-revision readiness, the active review artifact, the pure admission
 * verdict and the actual-pod facts the verdict rechecked.
 */

/** Frozen-pod facts resolved from the pack manifest against the archive. */
export interface PodContext {
  /** Opponent deck id -> canonical mainboard card names of its pinned revision. */
  opponentMainboards: Map<string, string[]>;
  /** Deck id -> scenario slugs whose pinned opponents include that deck. */
  mirrorScenarios: Map<string, string[]>;
  /** Unique pinned opponent snapshots (deterministic deck-id order). */
  opponents: Array<{
    deckId: string;
    deckName: string;
    revisionId: string;
    functionalHash: string;
  }>;
  /**
   * Pinned snapshots the archive can no longer reproduce (missing or
   * hash-mismatched revision). Qualified collections refuse; exploratory
   * collections surface the warning and keep the existing enqueue-time
   * load behavior.
   */
  snapshotWarnings: string[];
}

export function buildPodContext(
  handle: DatabaseHandle,
  manifest: GauntletPackManifest,
  deckNames: ReadonlyMap<string, string>,
): PodContext {
  const opponentMainboards = new Map<string, string[]>();
  const snapshotWarnings: string[] = [];
  const seen = new Map<string, { revisionId: string; functionalHash: string }>();
  for (const scenario of manifest.scenarios) {
    for (const ref of scenario.opponents) {
      const existing = seen.get(ref.deckId);
      if (existing !== undefined) {
        if (
          existing.revisionId !== ref.revisionId ||
          existing.functionalHash !== ref.functionalHash
        ) {
          snapshotWarnings.push(
            `pack pins deck ${ref.deckId} at two different snapshots; recreate the pack so one pod is frozen`,
          );
        }
        continue;
      }
      seen.set(ref.deckId, { revisionId: ref.revisionId, functionalHash: ref.functionalHash });
      const revision = getRevision(handle.db, ref.revisionId);
      if (revision === undefined || revision.deckId !== ref.deckId) {
        snapshotWarnings.push(
          `pinned opponent snapshot is unreproducible: deck ${ref.deckId} revision ${ref.revisionId} is missing from this archive`,
        );
        opponentMainboards.set(ref.deckId, []);
        continue;
      }
      if (revision.functionalHash !== ref.functionalHash) {
        snapshotWarnings.push(
          `pinned opponent snapshot changed: deck ${ref.deckId} revision ${ref.revisionId} now hashes ${revision.functionalHash}, the pack froze ${ref.functionalHash}`,
        );
      }
      opponentMainboards.set(
        ref.deckId,
        getRevisionCards(handle.db, ref.revisionId)
          .filter((row) => row.board === 'mainboard')
          .map((row) => row.canonicalName ?? row.rawName),
      );
    }
  }
  const mirrorScenarios = new Map<string, string[]>();
  const opponents: PodContext['opponents'] = [];
  for (const [deckId, pin] of [...seen.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  )) {
    opponents.push({
      deckId,
      deckName: deckNames.get(deckId) ?? deckId,
      revisionId: pin.revisionId,
      functionalHash: pin.functionalHash,
    });
  }
  for (const scenario of manifest.scenarios) {
    for (const ref of scenario.opponents) {
      const list = mirrorScenarios.get(ref.deckId) ?? [];
      if (!list.includes(scenario.slug)) {
        list.push(scenario.slug);
      }
      mirrorScenarios.set(ref.deckId, list);
    }
  }
  return { opponentMainboards, mirrorScenarios, opponents, snapshotWarnings };
}

export interface CollectionAdmissionOptions {
  mode: GauntletCollectionMode;
  loaded: LoadedRuleset;
  manifest: GauntletPackManifest;
  packDigest: string;
  /** Eligibility fence overrides requested for exploration (display/eval). */
  allowDraft: boolean;
  allowBracketMismatch: boolean;
  focalArm: 'stock' | 'custom' | null;
  requestedLauncherSha256: string | null;
  requestedRecipesDigest: string | null;
  /** Whether the requested engine's build stamp matches the pinned build. */
  requestedEngineBuildMatchesPin: boolean;
}

/** One deck's collection admission: eligibility + readiness + preflight. */
export interface DeckCollectionAdmission {
  eligibility: DeckEligibilityDecision;
  readiness: DeckReadinessRecord;
  activeReview: GauntletReadinessReview | null;
  admission: RunAdmissionDecision;
  mirrorScenarios: string[];
  /** Aggregated non-gating observations (fence warnings, binding limits). */
  warnings: string[];
}

/** Preloaded local review/evidence inputs shared across one invocation. */
export interface AdmissionInputs {
  reviewArtifacts: LoadedReviewArtifact[];
  evidence: ReadinessEvidenceInput;
}

export function loadAdmissionInputs(reviewsDir: string, evidencePath: string): AdmissionInputs {
  return {
    reviewArtifacts: loadReadinessReviewArtifacts(reviewsDir).artifacts,
    evidence: loadReadinessEvidence(evidencePath),
  };
}

export function evaluateDeckCollectionAdmission(
  handle: DatabaseHandle,
  deckRow: DeckRow,
  pod: PodContext,
  inputs: AdmissionInputs,
  options: CollectionAdmissionOptions,
): DeckCollectionAdmission {
  const eligibility = evaluateDeckEligibility(
    handle,
    deckRow,
    options.loaded,
    options.manifest.bracket,
    {
      allowDraft: options.allowDraft,
      allowBracketMismatch: options.allowBracketMismatch,
      packId: options.manifest.packId,
    },
  );
  const { record, activeReview } = evaluateDeckReadiness(
    handle,
    { deck: deckRow, requestedRevisionId: null },
    inputs.reviewArtifacts,
    inputs.evidence,
    readinessEnvironment(),
  );
  const admission = evaluateRunAdmission({
    mode: options.mode,
    readiness: record,
    activeReview,
    focalArm: options.focalArm,
    requestedLauncherSha256: options.requestedLauncherSha256,
    requestedRecipesDigest: options.requestedRecipesDigest,
    requestedEngineBuildMatchesPin: options.requestedEngineBuildMatchesPin,
    mirrorScenarios: pod.mirrorScenarios.get(deckRow.id) ?? [],
    podOpponentMainboards: pod.opponentMainboards,
  });
  const warnings = [...eligibility.warnings, ...admission.warnings];
  return {
    eligibility,
    readiness: record,
    activeReview,
    admission,
    mirrorScenarios: pod.mirrorScenarios.get(deckRow.id) ?? [],
    warnings,
  };
}
