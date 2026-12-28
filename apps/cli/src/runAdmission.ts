import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type {
  DeckReadinessRecord,
  GauntletCollectionMode,
  GauntletPackManifest,
  GauntletReadinessReview,
  ReadinessEvidenceInput,
} from '@moxfield-companion/contracts';
import { invalidInput } from '@moxfield-companion/domain';
import { evaluateRunAdmission, type RunAdmissionDecision } from '@moxfield-companion/analysis';
import {
  countDeckMatchingRecipes,
  focalRuntimeVersion,
  GAUNTLET_PINNED_ENGINE_BUILD,
  loadReadinessEvidence,
  loadReadinessReviewArtifacts,
  parsePilotRecipes,
  readinessEnvironment,
  resolveEngineLocation,
  resourcesTreeDigest,
  SIMULATION_ADAPTER_VERSION,
  type GauntletDeckInput,
  type LoadedReviewArtifact,
  type PilotRecipes,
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
   * The adapter identity the enqueue binds in the experiment key: the
   * focal adapter's composite runtime identity for focal arms (null when
   * no focal launcher identity is available), or the simulation adapter
   * version for the default arm. Qualified admission fences the reviewed
   * adapter pin against exactly this identity (QUAL-SCR-007).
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

/** The focal adapter's recipe-byte bound: a nonempty TSV no larger than 16 KiB. */
const MAX_RECIPES_BYTES = 16 * 1024;

/** A requested custom recipe binding, validated before any collection work. */
export interface RequestedPilotRecipes {
  file: string;
  digest: string;
  recipes: PilotRecipes;
}

/**
 * Loads and validates the requested custom recipe file the same way the
 * focal adapter and the Java launcher will: byte bounds (nonempty, ≤16 KiB,
 * mirroring the adapter's readRecipes) and the strict executable binding
 * syntax (mirroring ManaLoopRecipe.loadFile). Returns null when no custom
 * recipes were requested. Called before any handle is opened so a garbage
 * binding refuses at enqueue time, never at Java worker startup.
 */
export function loadRequestedPilotRecipes(
  focalArm: 'stock' | 'custom' | null,
  recipesFile: string | null,
): RequestedPilotRecipes | null {
  if (focalArm !== 'custom' || recipesFile === null) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(recipesFile);
  } catch {
    throw invalidInput('the focal recipe file must be a nonempty TSV no larger than 16 KiB');
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RECIPES_BYTES) {
    throw invalidInput('the focal recipe file must be a nonempty TSV no larger than 16 KiB');
  }
  const recipes = parsePilotRecipes(fs.readFileSync(recipesFile, 'utf8'));
  const digest = fileSha256(recipesFile);
  if (digest === null) {
    throw invalidInput('the focal recipe file must be a nonempty TSV no larger than 16 KiB');
  }
  return { file: recipesFile, digest, recipes };
}

/**
 * The enqueue refusal a custom recipe binding incurs for one focal deck:
 * at least one supplied row must match the deck the way the Java
 * launcher's selectPlans filters rows (mainboard pieces, commander-board
 * support allowances). Null when the binding is applicable.
 */
export function pilotRecipesRefusal(
  requested: RequestedPilotRecipes,
  deck: GauntletDeckInput,
): string | null {
  const matching = countDeckMatchingRecipes(requested.recipes, {
    mainboard: new Set(
      deck.slots.filter((slot) => slot.board === 'mainboard').map((slot) => slot.rawName),
    ),
    commanders: new Set(
      deck.slots.filter((slot) => slot.board === 'commanders').map((slot) => slot.rawName),
    ),
  });
  if (matching > 0) {
    return null;
  }
  return `no supplied recipe matches the focal mainboard (${requested.file})`;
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
  // The adapter identity admission binds is the one the enqueue actually
  // binds in the experiment key: the focal composite for focal arms, the
  // simulation adapter version for the default arm. A review pinning one
  // can never silently admit work on the other (QUAL-SCR-007).
  const adapterVersion =
    input.focalArm === null
      ? SIMULATION_ADAPTER_VERSION
      : launcherSha256 === null || engineJarSha256 === null || resourcesDigest === null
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
    reviewedRecipesDigest: inputs.evidence.identity?.recipesDigest ?? null,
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
