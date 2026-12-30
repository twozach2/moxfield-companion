import type {
  GauntletCollectionMode,
  GauntletPackManifest,
  GauntletRunPreviewReport,
  GauntletRunPreviewPlanLine,
} from '@moxfield-companion/contracts';
import { GAUNTLET_RUN_PREVIEW_REPORT_VERSION } from '@moxfield-companion/contracts';
import {
  GAUNTLET_PINNED_ENGINE_BUILD,
  loadGauntletDeck,
  resolveEngineLocation,
} from '@moxfield-companion/simulation';
import { nextSeatCycleCount } from '@moxfield-companion/domain';
import {
  experimentProgress,
  listDecks,
  listExperimentsForDeck,
  type DatabaseHandle,
  type DeckRow,
} from '@moxfield-companion/storage';
import {
  buildPodContext,
  evaluateDeckCollectionAdmission,
  loadAdmissionInputs,
  loadRequestedPilotRecipes,
  pilotRecipesRefusal,
  resolveRequestedRuntimeIdentities,
  type PodContext,
  type RequestedRuntimeIdentities,
} from './runAdmission.js';
import type { LoadedRuleset } from './rulesets.js';

/**
 * Run preview service (qualification milestone, VAL-QUAL-012): assembles
 * the read-only `gauntlet preview` report. Everything here is inspection —
 * the archive opens through the caller's read-only handle, nothing is
 * enqueued, reviewed, classified or started, and no scratch directory,
 * journal or schema is touched. Estimates come only from measured
 * trailing-hour throughput of prior experiments of the same deck and pack.
 */

/** Subset of the resolved gauntlet config the preview needs. */
interface RunPreviewConfig {
  forgeHome: string;
  forgeJar: string;
  reviewsDir: string;
  readinessEvidencePath: string;
  timeLimitPerGameMs: number;
  aiProfile: string;
  aiMonteCarlo: 'off' | 'on' | 'max';
}

export interface RunPreviewRequest {
  mode: GauntletCollectionMode;
  scope: 'deck' | 'all';
  /** Focal decks the collection would run (already selector-resolved). */
  decks: readonly DeckRow[];
  requestedGames: number;
  manifest: GauntletPackManifest;
  packDigest: string;
  gauntlet: RunPreviewConfig;
  /** Loaded dated ruleset, resolved by the command exactly as enqueue does. */
  loaded: LoadedRuleset;
  /**
   * Whether the enqueue gate is enabled. The preview stays available with
   * the gate disabled; the displayed verdict still reports the refusal
   * enqueue would raise (QUAL-SCR-015).
   */
  gauntletEnabled: boolean;
  focalArm: 'stock' | 'custom' | null;
  launcherJar: string | null;
  recipesFile: string | null;
  /** Exploration fence overrides, evaluated exactly as enqueue would. */
  allowDraft: boolean;
  allowBracketMismatch: boolean;
}

/**
 * One prior experiment's measured trailing-hour throughput for this deck
 * and pack; the preview's only estimate source. No measured slots means
 * no estimate — never a modeled rate.
 */
function measuredThroughput(
  handle: DatabaseHandle,
  deckId: string,
  packId: string,
): { basis: string; slotsPerHour: number } | null {
  let best: { experimentId: string; slotsPerHour: number } | null = null;
  for (const experiment of listExperimentsForDeck(handle.db, deckId)) {
    if (experiment.packId !== packId) {
      continue;
    }
    const progress = experimentProgress(handle.db, experiment.id);
    const rate = progress?.resolvedLastHour ?? 0;
    if (rate > 0 && (best === null || rate > best.slotsPerHour)) {
      best = { experimentId: experiment.id, slotsPerHour: rate };
    }
  }
  return best === null
    ? null
    : {
        basis: `experiment ${best.experimentId.slice(0, 8)} resolved ${String(best.slotsPerHour)} slot(s) in the trailing hour`,
        slotsPerHour: best.slotsPerHour,
      };
}

function buildPlanLines(
  activeReview: ReturnType<typeof evaluateDeckCollectionAdmission>['activeReview'],
  readinessCandidates: GauntletRunPreviewReport['decks'][number]['readiness']['candidates'],
): GauntletRunPreviewPlanLine[] {
  const lines: GauntletRunPreviewPlanLine[] = [];
  const decided = new Set<string>();
  if (activeReview !== null) {
    for (const line of activeReview.candidates) {
      decided.add(line.variantId);
      const match = readinessCandidates.find((candidate) => candidate.variantId === line.variantId);
      lines.push({
        variantId: line.variantId,
        role: line.role,
        capability: line.classification?.capability ?? null,
        handlerFamily: line.classification?.handlerFamily ?? null,
        payoffFamily: line.classification?.payoffFamily ?? null,
        ambiguous: line.ambiguous,
        matchState: match?.matchState ?? null,
        citedFixtures: line.fixtures.reduce((sum, ref) => sum + ref.names.length, 0),
      });
    }
  }
  for (const candidate of readinessCandidates) {
    if (!decided.has(candidate.variantId)) {
      lines.push({
        variantId: candidate.variantId,
        role: 'undecided',
        capability: null,
        handlerFamily: null,
        payoffFamily: null,
        ambiguous: false,
        matchState: candidate.matchState,
        citedFixtures: 0,
      });
    }
  }
  return lines;
}

/** Runtime identities the preview can verify read-only, plus their warnings. */
type PreviewIdentities = RequestedRuntimeIdentities;

/**
 * The requested custom recipe binding as the preview sees it. Unlike
 * enqueue — which throws before any open — the preview stays inspectable:
 * a refused binding becomes a disclosure warning plus a per-deck refusal
 * reason in the combined verdict, exactly what enqueue would raise.
 */
type PreviewPilotRecipes =
  | { kind: 'none' }
  | { kind: 'error'; reason: string }
  | { kind: 'loaded'; recipes: ReturnType<typeof loadRequestedPilotRecipes> & object };

function resolvePreviewPilotRecipes(
  request: RunPreviewRequest,
  warnings: string[],
): PreviewPilotRecipes {
  if (request.focalArm !== 'custom' || request.recipesFile === null) {
    return { kind: 'none' };
  }
  try {
    const loaded = loadRequestedPilotRecipes('custom', request.recipesFile);
    return loaded === null ? { kind: 'none' } : { kind: 'loaded', recipes: loaded };
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : 'requested recipe binding is unreadable';
    warnings.push(`requested recipe binding would refuse at enqueue: ${reason}`);
    return { kind: 'error', reason };
  }
}

/**
 * Resolves the requested runtime identities the same way enqueue later
 * binds them: engine location + build stamp + desktop-jar bytes +
 * resources-tree identity, requested launcher/recipe file digests and the
 * composite adapter identity. Unavailable identities become disclosed
 * warnings, never silent wildcard matches; the expensive resources-tree
 * digest is bound only when a qualified admission will fence on it.
 */
function resolvePreviewIdentities(
  request: RunPreviewRequest,
  recipesDigest: string | null,
  warnings: string[],
): RequestedRuntimeIdentities {
  const { gauntlet } = request;
  const identities = resolveRequestedRuntimeIdentities({
    forgeHome: gauntlet.forgeHome || undefined,
    forgeJar: gauntlet.forgeJar || undefined,
    focalArm: request.focalArm,
    launcherJar: request.launcherJar,
    recipesDigest,
    bindQualifiedIdentities: request.mode === 'qualified',
  });
  if (identities.engineStamp === null) {
    warnings.push(
      `engine build stamp unreadable at ${gauntlet.forgeHome ?? '(unconfigured)'}/build.txt; the pinned-build identity cannot be confirmed from this install`,
    );
  } else if (!identities.engineBuildMatchesPin) {
    warnings.push(
      `engine build stamp "${identities.engineStamp}" is not the pinned "${GAUNTLET_PINNED_ENGINE_BUILD}"; qualified admission refuses and the focal launcher rejects this install`,
    );
  }
  if (request.focalArm !== null && identities.launcherSha256 === null) {
    warnings.push(
      `requested focal launcher cannot be read: ${request.launcherJar ?? '(none)'}; the launcher identity is unavailable`,
    );
  }
  return identities;
}

/** One deck's preview section: admission under the actual pod plus its estimate. */
function buildPreviewDeckSection(
  handle: DatabaseHandle,
  deckRow: DeckRow,
  request: RunPreviewRequest,
  pod: PodContext,
  inputs: ReturnType<typeof loadAdmissionInputs>,
  identities: PreviewIdentities,
  plannedSlots: number,
  recipes: PreviewPilotRecipes,
): GauntletRunPreviewReport['decks'][number] {
  const evaluated = evaluateDeckCollectionAdmission(handle, deckRow, pod, inputs, {
    mode: request.mode,
    loaded: request.loaded,
    manifest: request.manifest,
    packDigest: request.packDigest,
    allowDraft: request.allowDraft,
    allowBracketMismatch: request.allowBracketMismatch,
    focalArm: request.focalArm,
    requestedLauncherSha256: identities.launcherSha256,
    requestedRecipesDigest: identities.recipesDigest,
    requestedEngineJarSha256: identities.engineJarSha256,
    requestedResourcesDigest: identities.resourcesDigest,
    requestedAdapterVersion: identities.adapterVersion,
    requestedEngineBuildMatchesPin: identities.engineBuildMatchesPin,
  });
  // The displayed verdict combines every condition enqueue would refuse on
  // (QUAL-SCR-015) — not only the pure admission verdict, which never sees
  // the disabled gate, eligibility failures or unreproducible snapshots.
  const refusalReasons: string[] = [];
  if (!request.gauntletEnabled) {
    refusalReasons.push(
      'GAUNTLET_ENABLED=false: enqueue refuses to run the pinned engine locally; set GAUNTLET_ENABLED=true to allow it',
    );
  }
  if (!evaluated.eligibility.ok) {
    refusalReasons.push(evaluated.eligibility.reason ?? 'deck is ineligible');
  }
  if (recipes.kind === 'error') {
    refusalReasons.push(recipes.reason);
  } else if (recipes.kind === 'loaded') {
    const focalDeck = loadGauntletDeck(handle.db, deckRow.id);
    const refusal = pilotRecipesRefusal(recipes.recipes, focalDeck);
    if (refusal !== null) {
      refusalReasons.push(refusal);
    }
  }
  if (request.mode === 'qualified') {
    for (const warning of pod.snapshotWarnings) {
      refusalReasons.push(warning);
    }
    if (!evaluated.admission.admitted) {
      for (const blocker of evaluated.admission.blockers) {
        refusalReasons.push(`[${blocker.code}] ${blocker.detail}`);
      }
    }
  }
  const throughput = measuredThroughput(handle, deckRow.id, request.manifest.packId);
  return {
    deckId: deckRow.id,
    deckName: deckRow.name,
    revisionId: evaluated.readiness.revisionId,
    functionalHash: evaluated.readiness.functionalHash,
    eligibility: { ok: evaluated.eligibility.ok, reason: evaluated.eligibility.reason },
    warnings: evaluated.warnings,
    readiness: evaluated.readiness,
    planLines: buildPlanLines(evaluated.activeReview, evaluated.readiness.candidates),
    mirrorScenarios: evaluated.mirrorScenarios,
    collection: {
      enqueuesWork: refusalReasons.length === 0,
      refusalReasons,
    },
    admission: {
      mode: request.mode,
      admitted: evaluated.admission.admitted,
      status: evaluated.admission.effectiveStatus,
      blockers: evaluated.admission.blockers,
      podConditions: evaluated.admission.podConditions,
    },
    estimate: {
      measured: throughput !== null,
      basis: throughput?.basis ?? null,
      measuredSlotsPerHour: throughput?.slotsPerHour ?? null,
      etaHours:
        throughput === null ? null : Math.round((plannedSlots / throughput.slotsPerHour) * 10) / 10,
    },
  };
}

/** The launcher/policy/recipe pilot section (never the engine clock). */
function buildPreviewPilot(
  request: RunPreviewRequest,
  engine: ReturnType<typeof resolveEngineLocation>,
  identities: PreviewIdentities,
): GauntletRunPreviewReport['pilot'] {
  const { gauntlet } = request;
  return {
    focalArm: request.focalArm ?? 'default',
    // The adapter identity the enqueue binds: the composite focal runtime
    // derived from the same requested bytes qualified admission fences on
    // (null when unavailable), or the simulation adapter version for the
    // default arm — the same identity resolveRequestedRuntimeIdentities
    // returns, never a second derivation.
    adapterVersion: identities.adapterVersion,
    pilotProfile:
      request.focalArm === 'stock'
        ? 'focal:stock'
        : request.focalArm === 'custom'
          ? `focal:custom:${identities.recipesDigest ?? 'reviewed'}`
          : gauntlet.aiProfile || 'default',
    engineVersion: engine.jarVersion ?? 'unknown',
    engineBuild: identities.engineStamp ?? engine.jarVersion ?? 'unknown',
    engineHome: engine.home,
    launcherJar: request.focalArm === null ? null : (request.launcherJar ?? null),
    launcherSha256: identities.launcherSha256,
    recipesFile: request.focalArm === 'custom' ? (request.recipesFile ?? null) : null,
    recipesDigest: identities.recipesDigest,
  };
}

/** Builds the full preview report; the caller owns the read-only handle. */
export function buildRunPreviewReport(
  handle: DatabaseHandle,
  request: RunPreviewRequest,
): GauntletRunPreviewReport {
  const { manifest, gauntlet } = request;
  const warnings: string[] = [];
  const engine = resolveEngineLocation({
    forgeHome: gauntlet.forgeHome || undefined,
    forgeJar: gauntlet.forgeJar || undefined,
  });
  const recipes = resolvePreviewPilotRecipes(request, warnings);
  const identities = resolvePreviewIdentities(
    request,
    recipes.kind === 'loaded' ? recipes.recipes.digest : null,
    warnings,
  );
  if (request.mode === 'exploratory') {
    warnings.push(
      'exploratory collection: enqueued work stays preliminary (mode exploratory) and is never qualification evidence',
    );
  }

  const deckNames = new Map(listDecks(handle.db).map((deck) => [deck.id, deck.name]));
  const pod: PodContext = buildPodContext(handle, manifest, deckNames);
  warnings.push(...pod.snapshotWarnings);

  const targetGames = nextSeatCycleCount(request.requestedGames);
  const plannedSlots = targetGames * manifest.scenarios.length;
  const inputs = loadAdmissionInputs(gauntlet.reviewsDir, gauntlet.readinessEvidencePath);
  if (inputs.evidence.state === 'unavailable') {
    warnings.push(
      `fixture evidence unavailable: ${inputs.evidence.unavailableReason ?? 'not configured'}`,
    );
  }

  const decks = request.decks.map((deckRow) =>
    buildPreviewDeckSection(
      handle,
      deckRow,
      request,
      pod,
      inputs,
      identities,
      plannedSlots,
      recipes,
    ),
  );
  for (const deck of decks) {
    warnings.push(...deck.readiness.warnings.map((warning) => `${deck.deckName}: ${warning}`));
    warnings.push(...deck.warnings.map((warning) => `${deck.deckName}: ${warning}`));
  }

  return {
    schemaVersion: GAUNTLET_RUN_PREVIEW_REPORT_VERSION,
    command: 'gauntlet-run-preview',
    league: 'reference',
    ok: true,
    mode: request.mode,
    scope: request.scope,
    pack: {
      packId: manifest.packId,
      name: manifest.name,
      digest: request.packDigest,
      bracket: manifest.bracket,
      seatPolicy: manifest.seatPolicy,
      scenarioCount: manifest.scenarios.length,
      scenarioSlugs: manifest.scenarios.map((scenario) => scenario.slug),
    },
    allocation: {
      requestedGamesPerArchetype: request.requestedGames,
      targetGamesPerArchetype: targetGames,
      scenarios: manifest.scenarios.length,
      plannedSlots,
      watchdogTimeLimitPerGameMs: gauntlet.timeLimitPerGameMs,
    },
    pilot: buildPreviewPilot(request, engine, identities),
    opponents: pod.opponents,
    decks,
    warnings: [...new Set(warnings)].sort(),
  };
}
