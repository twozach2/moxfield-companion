import type {
  DeckReadinessPodCondition,
  DeckReadinessRecord,
  GauntletCollectionMode,
  GauntletReadinessBlocker,
  GauntletReadinessReview,
} from '@moxfield-companion/contracts';
import { isSupportedTerminalLine } from './readiness.js';

/**
 * Run admission preflight (qualification milestone, VAL-QUAL-012): the
 * pure decision a qualified-versus-exploratory collection makes BEFORE any
 * work commits. No I/O — the caller (preview or enqueue) resolves exact
 * revisions, readiness records, review artifacts, actual pod mainboards
 * and requested runtime identities, then hands them here.
 *
 * Qualified admission accepts only matching supported reviewed inputs
 * under the actual pod conditions: readiness blockers must all be absent
 * once requested-pod conditions are rechecked against the real pod, the
 * plan must actually provide the required terminal (or scoped stock)
 * behavior, mirrors are refused, and the requested launcher/recipe bytes
 * must match the reviewed identities. Exploration gates on nothing here —
 * the existing legality/audit/bracket fences and the adapter's runtime
 * and valid-binding checks still apply to it in the CLI layer — but its
 * preliminary status is preserved for the caller to persist and display.
 */

export interface RunAdmissionInput {
  mode: GauntletCollectionMode;
  /** Readiness record of the focal deck at the selected exact revision. */
  readiness: DeckReadinessRecord;
  /** The active (applied) review artifact; null when no review applies. */
  activeReview: GauntletReadinessReview | null;
  /** Requested focal arm; null when the request carries no focal flags. */
  focalArm: 'stock' | 'custom' | null;
  /** sha256 of the requested launcher jar; null when unavailable/unreadable. */
  requestedLauncherSha256: string | null;
  /** sha256 of the requested recipes file; null when unavailable (stock arm). */
  requestedRecipesDigest: string | null;
  /**
   * sha256 of the requested engine desktop jar's bytes; null when the file
   * is missing or unreadable. The build stamp alone never admits: an
   * install whose bytes changed under the same stamp is a different
   * runtime the review never covered.
   */
  requestedEngineJarSha256: string | null;
  /**
   * sha256 the loaded fixture evidence recorded for the engine jar; null
   * when the evidence is unavailable (its own readiness blockers already
   * refuse qualified admission).
   */
  reviewedEngineJarSha256: string | null;
  /**
   * sha256 the loaded fixture evidence recorded for the reviewed recipes
   * file; null when the evidence is unavailable or records none. A legacy
   * review artifact that omits the optional runtime.recipesSha256 pin
   * establishes the requested recipe bytes only through this identity —
   * never by assumption.
   */
  reviewedRecipesDigest: string | null;
  /**
   * Identity of the requested install's Forge resources tree; null when
   * the tree is missing or unreadable.
   */
  requestedResourcesDigest: string | null;
  /**
   * The requested focal adapter's composite runtime identity; null when
   * no focal launcher identity is available (the launcher check refuses
   * that case) or the request carries no focal arm.
   */
  requestedAdapterVersion: string | null;
  /**
   * Whether the requested engine install's build stamp matches the pinned
   * build the reviewed evidence binds. False (or an unreadable install)
   * refuses qualified admission: the collection would run a runtime the
   * review never covered.
   */
  requestedEngineBuildMatchesPin: boolean;
  /** Scenario slugs whose pinned opponents include the focal deck. */
  mirrorScenarios: readonly string[];
  /** Actual pod: opponent deck id -> canonical mainboard card names. */
  podOpponentMainboards: ReadonlyMap<string, readonly string[]>;
}

export interface RunAdmissionDecision {
  admitted: boolean;
  blockers: GauntletReadinessBlocker[];
  /** Requested-pod conditions rechecked against the actual pod. */
  podConditions: DeckReadinessPodCondition[];
  /**
   * The readiness status this revision carries once requested-pod
   * conditions resolve against the actual pod (same decision rules as the
   * readiness reducer). A qualified collection may admit only from
   * `qualified` (custom arm) or `qualified`/`stock_reviewed` (stock arms).
   */
  effectiveStatus: DeckReadinessRecord['status'];
  /**
   * Non-gating observations: limitations of the inputs (e.g. a legacy
   * review artifact that does not pin the custom recipes bytes) that the
   * caller must surface instead of silently assuming a match.
   */
  warnings: string[];
}

function blocker(code: GauntletReadinessBlocker['code'], detail: string): GauntletReadinessBlocker {
  return { code, detail };
}

/**
 * Rechecks one requested-pod absent-name condition against the actual
 * pod's pinned opponent mainboards: the named card must appear in none of
 * them. (Focal-library conditions were already resolved by the readiness
 * reducer against the revision itself.)
 */
function recheckRequestedPodCondition(
  condition: DeckReadinessPodCondition,
  podOpponentMainboards: ReadonlyMap<string, readonly string[]>,
): DeckReadinessPodCondition {
  const needle = condition.name.trim().toLowerCase();
  const hits: string[] = [];
  for (const [deckId, names] of [...podOpponentMainboards.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  )) {
    const hit = names.find((name) => name.trim().toLowerCase() === needle);
    if (hit !== undefined) {
      hits.push(`${deckId} ("${hit}")`);
    }
  }
  const state: DeckReadinessPodCondition['state'] = hits.length === 0 ? 'satisfied' : 'unsatisfied';
  const detail =
    hits.length === 0
      ? 'no pinned opponent mainboard in the requested pod contains the named card'
      : `requested-pod opponent mainboard(s) contain the named card: ${hits.join(', ')}`;
  return { ...condition, state, detail };
}

/** Readiness statuses a qualified collection may admit, per requested arm. */
function requiredStatuses(focalArm: RunAdmissionInput['focalArm']): string[] {
  // A custom focal collection needs the fully qualified combo plan; a
  // default-pilot or focal-stock collection needs an explicit scoped
  // stock review (or full qualification). An unreviewed deck never
  // qualifies for either.
  return focalArm === 'custom' ? ['qualified'] : ['qualified', 'stock_reviewed'];
}

/**
 * The readiness status this revision would carry once the requested-pod
 * conditions are rechecked against the actual pod: the same decision the
 * readiness reducer makes, with `pod-condition-pending` resolved instead
 * of pending. Mirrors `decideStatus` so admission never invents a second
 * qualification definition.
 */
function effectiveReadinessStatus(
  input: RunAdmissionInput,
  remainingBlockers: GauntletReadinessBlocker[],
): DeckReadinessRecord['status'] {
  const review = input.activeReview;
  if (review === null) return 'unreviewed';
  if (review.strategy.intent === 'stock') {
    return remainingBlockers.length === 0 ? 'stock_reviewed' : 'partial';
  }
  const hasTerminalRoute = review.candidates.some(
    (line) => line.role === 'required' && isSupportedTerminalLine(input.readiness.candidates, line),
  );
  if (!hasTerminalRoute) return 'unsupported';
  return remainingBlockers.length === 0 ? 'qualified' : 'partial';
}

/**
 * Decides admission for one deck. Deterministic: identical inputs give
 * identical blockers in identical (code, detail) order.
 */
export function evaluateRunAdmission(input: RunAdmissionInput): RunAdmissionDecision {
  const { readiness } = input;
  const warnings: string[] = [];
  const podConditions = readiness.podConditions.map((condition) =>
    condition.scope === 'requested-pod'
      ? recheckRequestedPodCondition(condition, input.podOpponentMainboards)
      : condition,
  );
  // Requested-pod conditions are rechecked now, not left pending; every
  // other readiness blocker still gates a qualified collection.
  const remainingBlockers = readiness.blockers.filter(
    (entry) => entry.code !== 'pod-condition-pending',
  );
  const effectiveStatus = effectiveReadinessStatus(input, remainingBlockers);

  if (input.mode !== 'qualified') {
    // Exploration gates on the existing legality/audit/bracket fences and
    // the adapter's runtime/valid-binding checks (CLI layer); readiness
    // never gates it here. Its preliminary status is the caller's to
    // persist and display.
    return { admitted: true, blockers: [], podConditions, warnings, effectiveStatus };
  }

  const blockers: GauntletReadinessBlocker[] = [...remainingBlockers];

  evaluateRequestedRuntimeIdentities(input, blockers);
  evaluateFocalBindingIdentities(input, blockers, warnings);

  // The actual pod: requested-pod conditions must hold against the pinned
  // opponent revisions a qualified collection would really play.
  for (const condition of podConditions) {
    if (condition.scope === 'requested-pod' && condition.state === 'unsatisfied') {
      blockers.push(
        blocker('pod-condition-unsatisfied', `pod condition ${condition.id}: ${condition.detail}`),
      );
    }
  }

  // No silent mirrors: a qualified collection refuses to play the focal
  // deck against itself; the pack must pin an explicit non-mirror pod.
  if (input.mirrorScenarios.length > 0) {
    blockers.push(
      blocker(
        'mirror-pod',
        `qualified collections refuse mirror pods; the pack pins this focal deck as an opponent in ${String(input.mirrorScenarios.length)} scenario(s) (${input.mirrorScenarios.join(', ')})`,
      ),
    );
  }

  requireApplicableReview(input, blockers, effectiveStatus);

  const deduped: GauntletReadinessBlocker[] = [];
  const seen = new Set<string>();
  for (const entry of blockers) {
    const key = `${entry.code}\u0000${entry.detail}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(entry);
    }
  }
  return {
    admitted: deduped.length === 0,
    blockers: deduped,
    podConditions,
    warnings,
    effectiveStatus,
  };
}

/**
 * Qualified runtime binding: the requested engine build stamp, engine jar
 * bytes and Forge resources tree must all be verifiable against the
 * identities the reviewed evidence records. A changed install is a stale
 * runtime, never a silent reuse; an unavailable requested identity is a
 * refusal, not a wildcard pass, and the composite ledger identity this
 * would create is never a repair.
 */
function evaluateRequestedRuntimeIdentities(
  input: RunAdmissionInput,
  blockers: GauntletReadinessBlocker[],
): void {
  // The requested runtime must be the pinned one the reviewed evidence
  // binds; a changed install is a stale runtime, never a silent reuse.
  if (!input.requestedEngineBuildMatchesPin) {
    blockers.push(
      blocker(
        'stale-runtime',
        'requested engine install does not match the pinned build stamp the readiness environment and reviewed evidence bind',
      ),
    );
  }
  // The requested engine's actual bytes must be the reviewed evidence's
  // engine bytes — matching the build stamp alone admits an install whose
  // jar changed underneath it.
  if (input.requestedEngineJarSha256 === null) {
    blockers.push(
      blocker(
        'stale-runtime',
        'requested engine jar identity is unavailable (file missing or unreadable); the requested engine bytes cannot be verified against the reviewed evidence',
      ),
    );
  } else if (
    input.reviewedEngineJarSha256 !== null &&
    input.requestedEngineJarSha256 !== input.reviewedEngineJarSha256
  ) {
    blockers.push(
      blocker(
        'stale-runtime',
        'requested engine jar bytes do not match the reviewed engine jar identity recorded in the loaded fixture evidence (engine bytes changed)',
      ),
    );
  }
  // Resources belong to the qualification's dependency set: the requested
  // install's resources tree must match the identity the active review
  // binds. A review that does not bind it leaves the requested resources
  // unverifiable, so qualified admission refuses instead of assuming.
  if (input.activeReview === null) {
    return;
  }
  const reviewResources = input.activeReview.runtime.resourcesSha256;
  if (reviewResources === undefined) {
    blockers.push(
      blocker(
        'unknown',
        'the active review does not bind the Forge resources identity (runtime.resourcesSha256); the qualification dependency set is incomplete, so the requested install cannot be verified against what was reviewed',
      ),
    );
  } else if (input.requestedResourcesDigest === null) {
    blockers.push(
      blocker(
        'stale-resources',
        'requested Forge resources identity is unavailable (resources tree missing or unreadable); it cannot be verified against the reviewed resources identity',
      ),
    );
  } else if (reviewResources !== input.requestedResourcesDigest) {
    blockers.push(
      blocker(
        'stale-resources',
        'requested Forge resources bytes do not match the reviewed resources identity (engine resources changed)',
      ),
    );
  }
}

/**
 * Binding identity: the adapter the collection would actually run must be
 * the reviewed one in EVERY qualified admission path (QUAL-SCR-007) — a
 * default-runtime request binds the simulation adapter version, a focal
 * request the focal composite. A review that does not pin the adapter
 * identity refuses unknown, and a mismatched adapter refuses stale-adapter:
 * the legacy warning-only exception never applies to qualified admission.
 * Focal arms additionally bind the requested launcher bytes, and the custom
 * arm the requested recipe bytes; unavailable requested identities are
 * refusals, not wildcard passes.
 */
function evaluateFocalBindingIdentities(
  input: RunAdmissionInput,
  blockers: GauntletReadinessBlocker[],
  warnings: string[],
): void {
  if (input.activeReview === null) {
    return;
  }
  const review = input.activeReview;
  // The durable ledger binds an adapter identity for every experiment; a
  // qualified collection may only admit onto the adapter the review
  // qualified. A review without the pin leaves the qualification
  // unverifiable, and a different requested adapter (the default runtime's
  // version, or a drifted focal composite) is a stale adapter, never a
  // silent reuse. An unavailable requested identity coincides with the
  // component refusals below (launcher/engine/resources), so the request
  // is refused either way without inventing a second mismatch detail.
  const reviewAdapter = review.runtime.adapterVersion;
  if (reviewAdapter === undefined) {
    blockers.push(
      blocker(
        'unknown',
        'the active review does not pin the focal adapter runtime identity (runtime.adapterVersion); the qualification dependency set is incomplete, so the requested adapter cannot be verified against what was reviewed',
      ),
    );
  } else if (
    input.requestedAdapterVersion !== null &&
    reviewAdapter !== input.requestedAdapterVersion
  ) {
    blockers.push(
      blocker(
        'stale-adapter',
        'requested focal adapter runtime identity does not match the reviewed adapter identity (engine/launcher/resources composite changed)',
      ),
    );
  }
  if (input.focalArm === null) {
    return;
  }
  if (input.requestedLauncherSha256 === null) {
    blockers.push(
      blocker(
        'stale-launcher',
        'requested launcher identity is unavailable (file missing or unreadable); it cannot be verified against the reviewed launcher',
      ),
    );
  } else if (review.runtime.launcherSha256 !== input.requestedLauncherSha256) {
    blockers.push(
      blocker(
        'stale-launcher',
        'requested launcher bytes do not match the reviewed launcher identity (launcher/adapter bytes changed)',
      ),
    );
  }
  // The composite runtime identity the durable ledger binds must
  // reproduce from the requested bytes when the review pins it; the
  // adapter check above already refused an unpinned or mismatched one in
  // every qualified path (QUAL-SCR-007).
  if (input.focalArm !== 'custom') {
    return;
  }
  if (review.runtime.recipesSha256 === undefined) {
    // Legacy review artifact: the review itself pins no recipes bytes, so
    // the requested bytes must be established against the applicable
    // reviewed evidence (the fixture evidence's recorded recipes identity).
    // A warning is not a match: without that establishment a qualified
    // custom collection is refused, not admitted on assumption.
    if (input.reviewedRecipesDigest === null) {
      blockers.push(
        blocker(
          'stale-recipe',
          'the active review pins no recipes bytes and the loaded fixture evidence records no recipes identity; the requested recipe bytes cannot be established against the reviewed evidence',
        ),
      );
    } else if (input.requestedRecipesDigest === null) {
      blockers.push(
        blocker(
          'stale-recipe',
          'requested recipe binding is unavailable (file missing or unreadable); the active review pins no recipes bytes, so the requested recipe bytes cannot be established against the reviewed evidence',
        ),
      );
    } else if (input.requestedRecipesDigest !== input.reviewedRecipesDigest) {
      blockers.push(
        blocker(
          'stale-recipe',
          'requested recipe file bytes do not match the recipes identity recorded in the loaded fixture evidence (the active review pins no recipes bytes)',
        ),
      );
    } else {
      warnings.push(
        'review artifact does not pin the custom recipes bytes (runtime.recipesSha256); the requested recipe file was verified against the recipes identity recorded in the loaded fixture evidence',
      );
    }
  } else if (review.runtime.recipesSha256 === null) {
    if (input.requestedRecipesDigest !== null) {
      blockers.push(
        blocker(
          'stale-recipe',
          'the active review binds the built-in policy without a recipe file',
        ),
      );
    }
  } else if (input.requestedRecipesDigest === null) {
    blockers.push(
      blocker(
        'stale-recipe',
        'requested recipe binding is unavailable (file missing or unreadable); it cannot be verified against the reviewed recipes bytes',
      ),
    );
  } else if (review.runtime.recipesSha256 !== input.requestedRecipesDigest) {
    blockers.push(
      blocker(
        'stale-recipe',
        'requested recipe file bytes do not match the reviewed recipes binding (recipe/binding identity changed)',
      ),
    );
  }
}

/** A qualified collection needs an applicable review with the right status. */
function requireApplicableReview(
  input: RunAdmissionInput,
  blockers: GauntletReadinessBlocker[],
  effectiveStatus: DeckReadinessRecord['status'],
): void {
  // The reviewed plan must still structurally provide what this collection
  // would run. Status alone cannot gate: a partially-resolved pod
  // condition can hold here while every other blocker is absent, so the
  // gate reads the pod-resolved effective status instead.
  if (input.activeReview === null) {
    blockers.push(
      blocker(
        'unknown',
        'qualified collection has no applicable explicit review artifact; generated classifications and proposals never constitute review',
      ),
    );
    return;
  }
  const statuses = requiredStatuses(input.focalArm);
  if (!statuses.includes(effectiveStatus)) {
    blockers.push(
      blocker(
        'unknown',
        `qualified collection requires readiness status ${statuses.join(' or ')} for this arm; under the actual pod this revision is ${effectiveStatus}`,
      ),
    );
  }
}
