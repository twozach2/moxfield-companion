import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type {
  DeckReadinessRecord,
  GauntletCollectionMode,
  GauntletPackManifest,
  GauntletReadinessReview,
  ReadinessEvidenceInput,
} from '@moxfield-companion/contracts';
import { evaluateRunAdmission, type RunAdmissionDecision } from '@moxfield-companion/analysis';
import {
  focalRuntimeVersion,
  GAUNTLET_PINNED_ENGINE_BUILD,
  loadReadinessEvidence,
  loadReadinessReviewArtifacts,
  readinessEnvironment,
  resolveEngineLocation,
  resourcesTreeDigest,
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
  /** sha256 of the requested engine jar's bytes; null when unavailable. */
  requestedEngineJarSha256: string | null;
  /** Identity of the requested install's resources tree; null when unavailable. */
  requestedResourcesDigest: string | null;
  /** Requested focal adapter composite; null when unavailable/not focal. */
  requestedAdapterVersion: string | null;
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

/** The requested install's runtime identities, resolved once per invocation. */
export interface RequestedRuntimeIdentities {
  /** Engine build stamp, or null when unreadable. */
  engineStamp: string | null;
  /** Whether the requested engine's build stamp matches the pinned build. */
  engineBuildMatchesPin: boolean;
  /** sha256 of the requested engine desktop jar's bytes; null when unreadable. */
  engineJarSha256: string | null;
  /** Identity of the requested install's resources tree; null when unreadable. */
  resourcesDigest: string | null;
  /** sha256 of the requested focal launcher jar; null when not requested/unreadable. */
  launcherSha256: string | null;
  /** sha256 of the requested recipes file; null when not requested/unreadable. */
  recipesDigest: string | null;
  /**
   * The requested focal adapter's composite runtime identity; null when no
   * focal launcher identity is available or no focal arm is requested.
   */
  adapterVersion: string | null;
}

/** sha256 of a file's bytes, or null when it cannot be read. */
function fileSha256(filePath: string): string | null {
  try {
    const hash = createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/** The pinned install's build stamp, or null when unreadable. */
function readBuildStamp(home: string): string | null {
  try {
    return fs.readFileSync(`${home}/build.txt`, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * Resolves the requested runtime identities exactly as the focal adapter
 * and the durable ledger later bind them: engine location, build stamp,
 * desktop-jar bytes, resources-tree identity and (for focal arms) the
 * launcher/recipe bytes and the composite adapter identity. Unavailable
 * identities stay null so qualified admission refuses precisely instead
 * of assuming a match. The resources-tree digest is the expensive one
 * (every resource file is hashed), so it is bound only when a qualified
 * admission will actually fence on it.
 */
export function resolveRequestedRuntimeIdentities(input: {
  forgeHome?: string;
  forgeJar?: string;
  focalArm: 'stock' | 'custom' | null;
  launcherJar: string | null;
  recipesFile: string | null;
  /** Whether a qualified admission will fence on the requested bytes. */
  bindQualifiedIdentities: boolean;
}): RequestedRuntimeIdentities {
  // Same engine resolution (and the same refusal) the write path hits
  // through its adapter construction: no FORGE_HOME, no planned run.
  const engine = resolveEngineLocation({
    forgeHome: input.forgeHome,
    forgeJar: input.forgeJar,
  });
  const engineStamp = readBuildStamp(engine.home);
  const engineJarSha256 = input.bindQualifiedIdentities ? fileSha256(engine.jar) : null;
  let resourcesDigest: string | null = null;
  if (input.bindQualifiedIdentities) {
    try {
      resourcesDigest = resourcesTreeDigest(`${engine.home}/res`);
    } catch {
      resourcesDigest = null;
    }
  }
  const launcherSha256 =
    input.focalArm === null || input.launcherJar === null ? null : fileSha256(input.launcherJar);
  const recipesDigest =
    input.focalArm === 'custom' && input.recipesFile !== null
      ? fileSha256(input.recipesFile)
      : null;
  const adapterVersion =
    input.focalArm === null ||
    launcherSha256 === null ||
    engineJarSha256 === null ||
    resourcesDigest === null
      ? null
      : focalRuntimeVersion(engineJarSha256, launcherSha256, resourcesDigest);
  return {
    engineStamp,
    engineBuildMatchesPin: engineStamp !== null && engineStamp === GAUNTLET_PINNED_ENGINE_BUILD,
    engineJarSha256,
    resourcesDigest,
    launcherSha256,
    recipesDigest,
    adapterVersion,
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
    requestedEngineJarSha256: options.requestedEngineJarSha256,
    requestedResourcesDigest: options.requestedResourcesDigest,
    requestedAdapterVersion: options.requestedAdapterVersion,
    reviewedEngineJarSha256: inputs.evidence.identity?.engineJarSha256 ?? null,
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
