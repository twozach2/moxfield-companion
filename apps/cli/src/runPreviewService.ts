import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type {
  GauntletCollectionMode,
  GauntletPackManifest,
  GauntletRunPreviewReport,
  GauntletRunPreviewPlanLine,
} from '@moxfield-companion/contracts';
import { GAUNTLET_PINNED_ENGINE_BUILD } from '@moxfield-companion/simulation';
import { resolveEngineLocation, SIMULATION_ADAPTER_VERSION } from '@moxfield-companion/simulation';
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
  type PodContext,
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
  focalArm: 'stock' | 'custom' | null;
  launcherJar: string | null;
  recipesFile: string | null;
  /** Exploration fence overrides, evaluated exactly as enqueue would. */
  allowDraft: boolean;
  allowBracketMismatch: boolean;
}

function sha256File(filePath: string): string | null {
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const fd = fs.openSync(filePath, 'r');
    try {
      for (let n = fs.readSync(fd, buffer); n > 0; n = fs.readSync(fd, buffer)) {
        hash.update(buffer.subarray(0, n));
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

function readEngineBuildStamp(home: string): string | null {
  try {
    return fs.readFileSync(`${home}/build.txt`, 'utf8').trim();
  } catch {
    return null;
  }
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
interface PreviewIdentities {
  engineStamp: string | null;
  engineBuildMatchesPin: boolean;
  launcherSha256: string | null;
  recipesDigest: string | null;
}

/**
 * Resolves the requested runtime identities the same way enqueue later
 * binds them: engine location + build stamp, requested launcher/recipe
 * file digests. Unavailable identities become disclosed warnings, never
 * silent wildcard matches.
 */
function resolvePreviewIdentities(
  request: RunPreviewRequest,
  warnings: string[],
): PreviewIdentities {
  const { gauntlet } = request;
  // Same engine resolution (and the same refusal) the enqueue path hits
  // through its adapter construction: no FORGE_HOME, no planned run.
  const engine = resolveEngineLocation({
    forgeHome: gauntlet.forgeHome || undefined,
    forgeJar: gauntlet.forgeJar || undefined,
  });
  const engineStamp = readEngineBuildStamp(engine.home);
  const engineBuildMatchesPin =
    engineStamp !== null && engineStamp === GAUNTLET_PINNED_ENGINE_BUILD;
  const launcherSha256 =
    request.focalArm === null || request.launcherJar === null
      ? null
      : sha256File(request.launcherJar);
  const recipesDigest =
    request.focalArm === 'custom' && request.recipesFile !== null
      ? sha256File(request.recipesFile)
      : null;
  if (engineStamp === null) {
    warnings.push(
      `engine build stamp unreadable at ${engine.home}/build.txt; the pinned-build identity cannot be confirmed from this install`,
    );
  } else if (!engineBuildMatchesPin) {
    warnings.push(
      `engine build stamp "${engineStamp}" is not the pinned "${GAUNTLET_PINNED_ENGINE_BUILD}"; qualified admission refuses and the focal launcher rejects this install`,
    );
  }
  if (request.focalArm !== null && launcherSha256 === null) {
    warnings.push(
      `requested focal launcher cannot be read: ${request.launcherJar ?? '(none)'}; the launcher identity is unavailable`,
    );
  }
  return { engineStamp, engineBuildMatchesPin, launcherSha256, recipesDigest };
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
    requestedEngineBuildMatchesPin: identities.engineBuildMatchesPin,
  });
  const throughput = measuredThroughput(handle, deckRow.id, request.manifest.packId);
  return {
    deckId: deckRow.id,
    deckName: deckRow.name,
    revisionId: evaluated.readiness.revisionId,
    functionalHash: evaluated.readiness.functionalHash,
    eligibility: { ok: evaluated.eligibility.ok, reason: evaluated.eligibility.reason },
    readiness: evaluated.readiness,
    planLines: buildPlanLines(evaluated.activeReview, evaluated.readiness.candidates),
    mirrorScenarios: evaluated.mirrorScenarios,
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
    // The full focal runtime digest (engine + launcher + resource tree) is
    // bound when the collection enqueues; preview carries the cheap file
    // identities it can verify read-only instead of hashing the tree.
    adapterVersion: request.focalArm === null ? SIMULATION_ADAPTER_VERSION : null,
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
  const identities = resolvePreviewIdentities(request, warnings);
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
    buildPreviewDeckSection(handle, deckRow, request, pod, inputs, identities, plannedSlots),
  );
  for (const deck of decks) {
    warnings.push(...deck.readiness.warnings.map((warning) => `${deck.deckName}: ${warning}`));
  }

  return {
    schemaVersion: 1,
    command: 'gauntlet-run-preview',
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
