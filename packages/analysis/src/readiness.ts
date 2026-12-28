import { compareStrings } from '@moxfield-companion/domain';
import type {
  DeckReadinessInput,
  DeckReadinessPodCondition,
  DeckReadinessRecord,
  DeckReadinessReviewApplication,
  GauntletReadinessBlocker,
  GauntletReadinessReview,
  ReadinessCandidateRecord,
  ReadinessReviewApplicationInput,
} from '@moxfield-companion/contracts';

/**
 * Pure readiness reducer (qualification milestone): derives one deck
 * revision's readiness status, blockers and pod-condition states from rich
 * local candidate projections, an explicit review artifact application, the
 * loaded real fixture-suite evidence and the current pinned environment.
 *
 * No filesystem, database, network or process access. Every unknown stays
 * unknown (never zero, never a wildcard): a missing dataset, a zero-candidate
 * inventory, a recipe match, a generated proposal, a bounded resource fixture
 * and an empty candidate set never imply qualification. Changed identities
 * (revision/hash, engine/resources, launcher, recipe, handler evidence,
 * taxonomy, fixture digest, dataset) surface as precise stale blockers and
 * never silently reuse a qualification.
 */

/**
 * Terminal-expectation classification for one fixture's recorded expected
 * observation. This mirrors the qualification family-matrix derivation
 * exactly (terminal claims are read from the expected observation only,
 * never from the fixture name, and negative controls stay progress-only),
 * so a review's terminal grounding uses the same evidence semantics the
 * qualification gate recorded.
 */
const TERMINAL_EXPECTATION =
  /\b(win|wins|finish|finishes|finish all|eliminat|lethal|kills? the table|drains? all|table win|draw)\b/i;

export function isTerminalFixtureExpectation(expected: string): boolean {
  return TERMINAL_EXPECTATION.test(expected);
}

function blocker(code: GauntletReadinessBlocker['code'], detail: string): GauntletReadinessBlocker {
  return { code, detail };
}

function byCodeDetail(a: GauntletReadinessBlocker, b: GauntletReadinessBlocker): number {
  return compareStrings(a.code, b.code) || compareStrings(a.detail, b.detail);
}

function dedupeBlockers(blockers: GauntletReadinessBlocker[]): GauntletReadinessBlocker[] {
  const seen = new Set<string>();
  const unique: GauntletReadinessBlocker[] = [];
  for (const entry of blockers) {
    const key = `${entry.code}\u0000${entry.detail}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(entry);
    }
  }
  return unique.sort(byCodeDetail);
}

function pushWarning(warnings: string[], message: string): void {
  if (!warnings.includes(message)) {
    warnings.push(message);
  }
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

/**
 * Derives one deck revision's readiness record. The five statuses are
 * mutually exclusive: `unreviewed` (no applicable validated review, or no
 * committed revision/dataset knowledge), `unsupported` (reviewed combo plan
 * with no supported terminal route), `partial` (supported terminal route
 * with verification gaps), `qualified` (zero blockers), `stock_reviewed`
 * (current scoped non-combo review).
 */
export function computeDeckReadiness(input: DeckReadinessInput): DeckReadinessRecord {
  const blockers: GauntletReadinessBlocker[] = [];
  const warnings: string[] = [];

  const reviews: DeckReadinessReviewApplication[] = input.reviewApplications
    .map((application) => ({
      application,
      reviewId: application.artifact?.reviewId ?? '<invalid>',
    }))
    .sort(
      (a, b) =>
        compareStrings(a.reviewId, b.reviewId) ||
        compareStrings(a.application.sourceFile, b.application.sourceFile),
    )
    .map(({ application, reviewId }) => ({
      reviewId,
      sourceFile: application.sourceFile,
      reviewer: application.artifact?.reviewer ?? '<invalid>',
      strategyIntent: application.artifact?.strategy.intent ?? 'combo',
      targetRevisionId: application.artifact?.target.revisionId ?? null,
      applied: false,
      rejected: application.state === 'rejected' || application.artifact === null,
      reason: application.reason,
    }));

  const base: DeckReadinessRecord = {
    deckId: input.deckId,
    deckName: input.deckName,
    revisionId: input.revisionId,
    functionalHash: input.functionalHash,
    dataset: input.dataset,
    candidates: [...input.candidates].sort(
      (a, b) => compareStrings(a.comboId, b.comboId) || compareStrings(a.variantId, b.variantId),
    ),
    reviews,
    status: 'unreviewed',
    blockers: [],
    podConditions: [],
    warnings: [],
  };

  if (input.revisionId === null || input.functionalHash === null) {
    blockers.push(
      blocker(
        'unknown',
        'deck has no committed revision; readiness needs an exact revision and functional hash',
      ),
    );
    return finish(base, 'unreviewed', blockers, warnings, []);
  }

  if (input.dataset === null) {
    blockers.push(
      blocker(
        'unknown',
        'no active local combo dataset: candidate knowledge is unknown; run `companion combos sync` first (readiness never downloads)',
      ),
    );
    return finish(base, 'unreviewed', blockers, warnings, []);
  }

  // Non-applicable review history stays visible with its precise reason.
  for (const application of input.reviewApplications) {
    if (application.state === 'stale') {
      blockers.push(
        blocker('stale-review', application.reason ?? 'review covers a different revision'),
      );
    } else if (application.state === 'rejected') {
      blockers.push(blocker('review-invalid', application.reason ?? 'review artifact is invalid'));
    }
  }

  const applicable = input.reviewApplications.filter(
    (a): a is ReadinessReviewApplicationInput & { artifact: GauntletReadinessReview } =>
      a.state === 'applicable' && a.artifact !== null,
  );
  applicable.sort(
    (a, b) =>
      compareStrings(a.artifact.reviewId, b.artifact.reviewId) ||
      compareStrings(a.sourceFile, b.sourceFile),
  );
  const active = applicable[0] ?? null;
  for (const other of applicable.slice(1)) {
    pushWarning(
      warnings,
      `review ${other.artifact.reviewId} (${other.sourceFile}) also applies to this revision; ` +
        `using ${active?.artifact.reviewId ?? ''} (lowest review id) and leaving it unapplied`,
    );
  }
  if (active === null) {
    blockers.push(
      blocker(
        'unknown',
        input.candidates.length === 0
          ? 'no explicit local review covers this exact revision and the local dataset matched zero candidates; both stay unreviewed (a zero-candidate deck never implies stock competence)'
          : 'no explicit local review artifact covers this exact revision; matched candidates stay unreviewed and a recipe match never implies qualification',
      ),
    );
    return finish(base, 'unreviewed', blockers, warnings, []);
  }
  const activeReview = active.artifact;
  for (const [index, entry] of reviews.entries()) {
    if (entry.sourceFile === active.sourceFile && entry.rejected === false) {
      reviews[index] = { ...entry, applied: true, reason: null };
      break;
    }
  }
  for (const [index, entry] of reviews.entries()) {
    if (!entry.applied && !entry.rejected && entry.reason === null) {
      reviews[index] = {
        ...entry,
        reason: `superseded by ${activeReview.reviewId} (multiple applicable reviews; lowest review id wins)`,
      };
    }
  }

  evaluateIdentities(input, activeReview, blockers);
  const podConditions = evaluatePodConditions(input, activeReview, blockers);
  const lineBlockers = evaluateCandidates(input, activeReview, blockers);
  const status = decideStatus(input, activeReview, blockers, lineBlockers);
  return finish(base, status, blockers, warnings, podConditions, lineBlockers);
}

/** Overall status from the required lines and every accumulated blocker. */
function decideStatus(
  input: DeckReadinessInput,
  review: GauntletReadinessReview,
  blockers: GauntletReadinessBlocker[],
  lineBlockers: GauntletReadinessBlocker[],
): DeckReadinessRecord['status'] {
  const all = dedupeBlockers([...blockers, ...lineBlockers]);
  if (review.strategy.intent === 'stock') {
    const stale = all.some(
      (entry) =>
        entry.code.startsWith('stale-') ||
        entry.code === 'unknown' ||
        entry.code === 'fixture-pending' ||
        entry.code === 'review-invalid',
    );
    return stale ? 'partial' : 'stock_reviewed';
  }
  const requiredLines = review.candidates.filter((line) => line.role === 'required');
  if (requiredLines.length === 0) {
    lineBlockers.push(
      blocker(
        'no-terminal-plan',
        'the reviewed combo plan requires no terminal behavior; matched or excluded recipes never imply custom terminal competence',
      ),
    );
    return 'unsupported';
  }
  const terminalRoutes = requiredLines.filter((line) => isStructurallyTerminal(input, line));
  if (terminalRoutes.length === 0) {
    for (const line of requiredLines) {
      if (line.classification?.capability === 'bounded') {
        lineBlockers.push(
          blocker(
            'bounded-not-terminal',
            `required candidate ${line.variantId} provides bounded capability only; bounded resource/draw/mill/extra-turn fixtures cannot fill a required terminal route`,
          ),
        );
      }
    }
    lineBlockers.push(
      blocker(
        'no-terminal-plan',
        'no required line provides a supported terminal route; a reviewed plan needs a supported terminal candidate with real evidence to qualify',
      ),
    );
    return 'unsupported';
  }
  return all.length === 0 ? 'qualified' : 'partial';
}

/**
 * One review line is a structurally supported terminal route when it is
 * declared terminal with reviewed handler and payoff families, is not
 * template-ambiguous, and its matched candidate is fully present in the
 * exact revision. Shared by the readiness reducer and the run preflight
 * so admission never derives a second definition of "supported terminal".
 */
export function isSupportedTerminalLine(
  candidates: readonly ReadinessCandidateRecord[],
  line: GauntletReadinessReview['candidates'][number],
): boolean {
  const classification = line.classification;
  if (classification === null) return false;
  if (classification.capability !== 'terminal') return false;
  if (classification.handlerFamily === null || classification.payoffFamily === null) return false;
  if (line.ambiguous) return false;
  const match = candidates.find((candidate) => candidate.variantId === line.variantId);
  return match !== undefined && match.matchState === 'complete';
}

function isStructurallyTerminal(
  input: DeckReadinessInput,
  line: GauntletReadinessReview['candidates'][number],
): boolean {
  return isSupportedTerminalLine(input.candidates, line);
}

/** Identity bindings: dataset, taxonomy, pinned runtime and loaded evidence. */
function evaluateIdentities(
  input: DeckReadinessInput,
  review: GauntletReadinessReview,
  blockers: GauntletReadinessBlocker[],
): void {
  if (input.dataset !== null && review.datasetDigest !== input.dataset.digest) {
    blockers.push(
      blocker(
        'stale-dataset',
        `review covers combo dataset digest ${shortDigest(review.datasetDigest)} but the active dataset is ${shortDigest(input.dataset.digest)}; the candidate inventory may have changed`,
      ),
    );
  }
  if (review.taxonomyVersion !== input.environment.currentTaxonomyVersion) {
    blockers.push(
      blocker(
        'stale-taxonomy',
        `review was made under taxonomy ${review.taxonomyVersion}; the current taxonomy is ${input.environment.currentTaxonomyVersion}`,
      ),
    );
  }
  if (
    review.runtime.engineVersion !== input.environment.currentEngineVersion ||
    review.runtime.engineBuild !== input.environment.currentEngineBuild
  ) {
    blockers.push(
      blocker(
        'stale-runtime',
        `reviewed engine ${review.runtime.engineVersion} (${review.runtime.engineBuild}) is not the pinned runtime ${input.environment.currentEngineVersion} (${input.environment.currentEngineBuild})`,
      ),
    );
  }
  if (input.evidence.state === 'unavailable') {
    blockers.push(
      blocker(
        'fixture-pending',
        `real fixture evidence is unavailable (${input.evidence.unavailableReason ?? 'not configured'}); cited fixtures cannot be confirmed`,
      ),
    );
    blockers.push(
      blocker(
        'unknown',
        'runtime/recipe/fixture identities cannot be confirmed without the loaded evidence artifact; unknown identity is never a wildcard',
      ),
    );
    return;
  }
  const identity = input.evidence.identity;
  if (identity === null) {
    blockers.push(blocker('unknown', 'loaded evidence carries no identity block'));
    return;
  }
  if (
    review.runtime.engineBuild !== identity.engineBuild ||
    review.runtime.engineJarSha256 !== identity.engineJarSha256
  ) {
    blockers.push(
      blocker(
        'stale-runtime',
        'reviewed engine jar/build identity does not match the loaded fixture evidence',
      ),
    );
  }
  if (identity.engineBuild !== input.environment.currentEngineBuild) {
    blockers.push(
      blocker(
        'stale-runtime',
        `loaded evidence ran on engine build ${identity.engineBuild}, not the pinned ${input.environment.currentEngineBuild}`,
      ),
    );
  }
  if (review.runtime.launcherSha256 !== identity.launcherSha256) {
    blockers.push(
      blocker(
        'stale-launcher',
        'reviewed launcher identity does not match the loaded fixture evidence (launcher/adapter bytes changed)',
      ),
    );
  }
  if (review.recipesDigest !== identity.recipesDigest) {
    blockers.push(
      blocker('stale-recipe', 'reviewed recipes digest does not match the loaded fixture evidence'),
    );
  }
  if (review.fixturesDigest !== identity.fixturesDigest) {
    blockers.push(
      blocker(
        'stale-fixture',
        'reviewed fixtures digest does not match the loaded fixture evidence',
      ),
    );
  }
}

function shortDigest(digest: string): string {
  return `${digest.slice(0, 12)}…`;
}

/** Pod conditions: focal-library checks run against the revision itself. */
function evaluatePodConditions(
  input: DeckReadinessInput,
  review: GauntletReadinessReview,
  blockers: GauntletReadinessBlocker[],
): DeckReadinessPodCondition[] {
  const conditions: DeckReadinessPodCondition[] = [];
  for (const condition of [...review.podConditions].sort((a, b) => compareStrings(a.id, b.id))) {
    if (condition.scope === 'focal-library') {
      const needle = condition.name.trim().toLowerCase();
      const hit = input.mainboardCardNames.find((name) => name.trim().toLowerCase() === needle);
      const state: DeckReadinessPodCondition['state'] =
        hit === undefined ? 'satisfied' : 'unsatisfied';
      const detail =
        hit === undefined
          ? `no mainboard card is named "${condition.name}" in this revision`
          : `mainboard contains "${hit}", contradicting the required absent-name assumption`;
      conditions.push({ ...condition, state, detail });
      if (state === 'unsatisfied') {
        blockers.push(
          blocker('pod-condition-unsatisfied', `pod condition ${condition.id}: ${detail}`),
        );
      }
    } else {
      const detail =
        'requested-pod conditions cannot be checked without an actual pod; a readiness read never assembles one (preflight must recheck the real conditions)';
      conditions.push({ ...condition, state: 'pending', detail });
      blockers.push(blocker('pod-condition-pending', `pod condition ${condition.id}: ${detail}`));
    }
  }
  return conditions;
}

/**
 * Candidate coverage plus per-line classification and evidence grounding.
 * Full inventory survives: unhandled and explicitly unreviewed candidates
 * become blockers, never dropped rows.
 */
function evaluateCandidates(
  input: DeckReadinessInput,
  review: GauntletReadinessReview,
  blockers: GauntletReadinessBlocker[],
): GauntletReadinessBlocker[] {
  const lineBlockers: GauntletReadinessBlocker[] = [];
  const candidatesByVariant = new Map(input.candidates.map((c) => [c.variantId, c]));
  const decided = new Set(review.candidates.map((line) => line.variantId));

  const undecided = input.candidates.filter((candidate) => !decided.has(candidate.variantId));
  const explicitlyUnreviewed = review.candidates.filter((line) => line.role === 'unreviewed');
  if (undecided.length > 0 || explicitlyUnreviewed.length > 0) {
    const names = sortedUnique([
      ...undecided.map((candidate) => candidate.variantId),
      ...explicitlyUnreviewed.map((line) => line.variantId),
    ]);
    blockers.push(
      blocker(
        'unreviewed-candidates',
        `${String(names.length)} matched candidate(s) are not decided by the review (${names.join(', ')}); explicit review must cover the inventory`,
      ),
    );
  }
  const unknownRefs = review.candidates.filter((line) => !candidatesByVariant.has(line.variantId));
  if (unknownRefs.length > 0) {
    blockers.push(
      blocker(
        'stale-candidates',
        `review decisions reference ${String(unknownRefs.length)} variant(s) outside the current inventory (${sortedUnique(unknownRefs.map((line) => line.variantId)).join(', ')})`,
      ),
    );
  }

  for (const line of review.candidates) {
    if (line.role === 'required') {
      evaluateRequiredLine(line, candidatesByVariant, lineBlockers);
    }
    evaluateLineEvidence(input, line, lineBlockers);
  }
  return lineBlockers;
}

function evaluateRequiredLine(
  line: GauntletReadinessReview['candidates'][number],
  candidatesByVariant: Map<string, ReadinessCandidateRecord>,
  lineBlockers: GauntletReadinessBlocker[],
): void {
  const classification = line.classification;
  if (classification === null) {
    lineBlockers.push(
      blocker('unknown', `required candidate ${line.variantId} has no reviewed classification`),
    );
    return;
  }
  if (classification.handlerFamily === null) {
    lineBlockers.push(
      blocker(
        'no-handler',
        `required candidate ${line.variantId} (${classification.loopFamily}) has no reviewed handler family`,
      ),
    );
  }
  if (classification.payoffFamily === null) {
    lineBlockers.push(
      blocker(
        'no-payoff',
        `required candidate ${line.variantId} has no payoff binding; ${classification.loopFamily} alone never terminates the pod`,
      ),
    );
  }
  if (line.ambiguous) {
    lineBlockers.push(
      blocker('ambiguous', `required candidate ${line.variantId} is template-ambiguous (X-REVIEW)`),
    );
  }
  const match = candidatesByVariant.get(line.variantId);
  if (match === undefined) {
    return; // stale-candidates already covers the dangling reference.
  }
  if (match.matchState === 'unresolved') {
    lineBlockers.push(
      blocker(
        'unresolved-binding',
        `required candidate ${line.variantId} has ${String(match.unverifiableCardCount)} unverifiable required card(s); presence can be neither proven nor refuted from the deck list`,
      ),
    );
  } else if (match.matchState === 'template-dependent') {
    lineBlockers.push(
      blocker(
        'ambiguous',
        `required candidate ${line.variantId}'s template slots cannot be verified from the deck list`,
      ),
    );
  } else if (match.matchState === 'missing-one' || match.matchState === 'missing-many') {
    lineBlockers.push(
      blocker(
        'missing-pieces',
        `required candidate ${line.variantId} is not fully present in this revision: missing ${sortedUnique(match.missing.map((piece) => piece.name)).join(', ')}`,
      ),
    );
  }
}

/** Fixture evidence grounding for every line that cites any. */
function evaluateLineEvidence(
  input: DeckReadinessInput,
  line: GauntletReadinessReview['candidates'][number],
  lineBlockers: GauntletReadinessBlocker[],
): void {
  if (input.evidence.state !== 'loaded' || input.evidence.fixtures === null) {
    return; // Record-level fixture-pending/unknown blockers already emitted.
  }
  const fixtures = input.evidence.fixtures;
  for (const ref of line.fixtures) {
    for (const name of ref.names) {
      const row = fixtures.get(name);
      if (row === undefined) {
        lineBlockers.push(
          blocker(
            'fixture-pending',
            `cited fixture "${name}" is not in the loaded evidence artifact`,
          ),
        );
      } else if (row.status !== 'passed') {
        lineBlockers.push(
          blocker(
            'fixture-pending',
            `cited fixture "${name}" is recorded as ${row.status} in the loaded evidence artifact`,
          ),
        );
      } else if (!name.startsWith(ref.family)) {
        lineBlockers.push(
          blocker(
            'stale-handler',
            `cited fixture "${name}" is outside its declared evidence family "${ref.family}"`,
          ),
        );
      }
    }
  }
  const handlerFamily = line.classification?.handlerFamily ?? null;
  if (handlerFamily !== null) {
    const matching = line.fixtures.filter((ref) => ref.family === handlerFamily);
    if (matching.length === 0) {
      lineBlockers.push(
        blocker(
          'stale-handler',
          `declared handler family "${handlerFamily}" is not the family of any cited evidence (cited: ${sortedUnique(line.fixtures.map((ref) => ref.family)).join(', ') || 'none'})`,
        ),
      );
    }
  }
  const classification = line.classification;
  if (
    classification !== null &&
    line.role === 'required' &&
    classification.capability === 'terminal' &&
    classification.handlerFamily !== null &&
    classification.payoffFamily !== null &&
    !line.ambiguous
  ) {
    const grounded = line.fixtures.some((ref) =>
      ref.names.some((name) => {
        const row = fixtures.get(name);
        return (
          row !== undefined &&
          row.status === 'passed' &&
          ref.family === classification.handlerFamily &&
          isTerminalFixtureExpectation(row.expected)
        );
      }),
    );
    if (!grounded) {
      lineBlockers.push(
        blocker(
          'bounded-not-terminal',
          `cited evidence for required terminal candidate ${line.variantId} demonstrates bounded progress only; bounded resource/draw/mill/extra-turn fixtures cannot fill a required terminal route`,
        ),
      );
    }
  }
}

function finish(
  base: DeckReadinessRecord,
  status: DeckReadinessRecord['status'],
  blockers: GauntletReadinessBlocker[],
  warnings: string[],
  podConditions: DeckReadinessPodCondition[],
  lineBlockers: GauntletReadinessBlocker[] = [],
): DeckReadinessRecord {
  return {
    ...base,
    status,
    blockers: dedupeBlockers([...blockers, ...lineBlockers]),
    podConditions,
    warnings: sortedUnique(warnings),
  };
}
