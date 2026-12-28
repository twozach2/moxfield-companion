import { describe, expect, it } from 'vitest';
import type { DeckReadinessInput, GauntletReadinessReview } from '@moxfield-companion/contracts';
import { GAUNTLET_PILOT_TAXONOMY_VERSION } from '@moxfield-companion/contracts';
import { computeDeckReadiness } from './readiness.js';
import { evaluateRunAdmission } from './runPreflight.js';

/**
 * VAL-QUAL-012 admission matrix: qualified collection accepts only
 * matching supported reviewed inputs under actual pod conditions; the
 * named negatives refuse; exploration stays admitted (its fences live in
 * the CLI layer) with its preliminary status preserved by the caller.
 */

const DECK_ID = 'deck-a';
const REVISION_ID = 'rev-a1';
const HASH = 'a1'.repeat(32);
const VARIANT_TERMINAL = 'var-oracle-1';

const ENGINE_VERSION = '2.0.17-SNAPSHOT';
const ENGINE_BUILD = '2026-12-27 18:13:59';
const ENGINE_JAR = 'e'.repeat(64);
const LAUNCHER = 'l'.repeat(64);
const RECIPES_DIGEST = 'r'.repeat(64);
const FIXTURES_DIGEST = 'f'.repeat(64);
const DATASET = {
  datasetId: 'combos:spellbook:0f99ee730ec09b3f',
  source: 'spellbook',
  version: '7.7.2',
  digest: 'd'.repeat(64),
  variantCount: 1,
};
const ENVIRONMENT = {
  currentEngineVersion: ENGINE_VERSION,
  currentEngineBuild: ENGINE_BUILD,
  currentTaxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
};
const ORACLE_FIXTURE = 'oracle-consultation (focal seat 1)';

function terminalCandidate() {
  return {
    variantId: VARIANT_TERMINAL,
    comboId: '100',
    status: 'OK',
    matchState: 'complete' as const,
    missing: [],
    possiblyInUnresolvedSlot: false,
    requiredCards: [
      {
        oracleId: 'oracle-thassa',
        name: "Thassa's Oracle",
        quantity: 1,
        zoneLocations: ['B'],
        mustBeCommander: false,
        cardStates: null,
        usedFace: null,
      },
    ],
    templates: [],
    features: [
      { featureId: 5, name: 'Win the game', uncountable: false, status: 'S', quantity: 1 },
    ],
    ofIds: [],
    includesIds: [],
    manaNeeded: null,
    manaValueNeeded: null,
    prerequisites: [],
    description: '',
    sourceUrl: 'https://commanderspellbook.com/combo/100/',
    commanderLegal: true,
    identity: 'U',
    unverifiableCardCount: 0,
    warnings: [],
  };
}

function review(overrides: Partial<GauntletReadinessReview> = {}): GauntletReadinessReview {
  return {
    schemaVersion: 1,
    kind: 'gauntlet-readiness-review',
    reviewId: 'r1',
    reviewedAt: '2026-12-28T00:00:00.000Z',
    reviewer: 'alice',
    strategy: { intent: 'combo', scope: 'oracle consultation terminal plan' },
    target: { deckId: DECK_ID, revisionId: REVISION_ID, functionalHash: HASH },
    datasetDigest: DATASET.digest,
    taxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
    runtime: {
      engineVersion: ENGINE_VERSION,
      engineBuild: ENGINE_BUILD,
      engineJarSha256: ENGINE_JAR,
      launcherSha256: LAUNCHER,
      recipesSha256: RECIPES_DIGEST,
    },
    recipesDigest: RECIPES_DIGEST,
    fixturesDigest: FIXTURES_DIGEST,
    podConditions: [],
    candidates: [
      {
        variantId: VARIANT_TERMINAL,
        role: 'required',
        classification: {
          loopFamily: 'L-UNIQUE',
          payoffFamily: 'P-ORACLE',
          handlerFamily: 'oracle-consultation',
          capability: 'terminal',
        },
        ambiguous: false,
        fixtures: [{ family: 'oracle-consultation', names: [ORACLE_FIXTURE] }],
      },
    ],
    ...overrides,
  };
}

function readinessInput(overrides: Partial<DeckReadinessInput> = {}): DeckReadinessInput {
  return {
    deckId: DECK_ID,
    deckName: 'Deck A',
    revisionId: REVISION_ID,
    functionalHash: HASH,
    mainboardCardNames: ["Thassa's Oracle", 'Demonic Consultation'],
    dataset: DATASET,
    candidates: [terminalCandidate()],
    reviewApplications: [
      { artifact: review(), sourceFile: 'r1.json', state: 'applicable', reason: null },
    ],
    evidence: {
      state: 'loaded',
      unavailableReason: null,
      identity: {
        engineBuild: ENGINE_BUILD,
        engineJarSha256: ENGINE_JAR,
        launcherSha256: LAUNCHER,
        fixturesDigest: FIXTURES_DIGEST,
        recipesDigest: RECIPES_DIGEST,
      },
      fixtures: new Map([
        [ORACLE_FIXTURE, { status: 'passed', expected: 'the consultation line wins the table:' }],
      ]),
    },
    environment: ENVIRONMENT,
    ...overrides,
  };
}

interface AdmissionFixture {
  readinessInput?: Partial<DeckReadinessInput>;
  reviewOverrides?: Partial<GauntletReadinessReview>;
  focalArm?: 'stock' | 'custom' | null;
  launcherSha?: string | null;
  recipesSha?: string | null;
  enginePinOk?: boolean;
  mirrors?: string[];
  opponentMainboards?: ReadonlyMap<string, readonly string[]>;
}

function admissionCase(overrides: AdmissionFixture = {}) {
  const activeReview = review(overrides.reviewOverrides ?? {});
  // The readiness record is computed from the SAME review admission sees,
  // unless the case supplies explicit review applications (e.g. stale).
  const inputOverrides = overrides.readinessInput ?? {};
  const readiness = computeDeckReadiness(
    readinessInput({
      ...inputOverrides,
      reviewApplications: inputOverrides.reviewApplications ?? [
        {
          artifact: activeReview,
          sourceFile: 'r1.json',
          state: 'applicable' as const,
          reason: null,
        },
      ],
    }),
  );
  return {
    readiness,
    decision: evaluateRunAdmission({
      mode: 'qualified',
      readiness,
      activeReview,
      focalArm: overrides.focalArm ?? 'custom',
      requestedLauncherSha256: overrides.launcherSha ?? LAUNCHER,
      requestedRecipesDigest: overrides.recipesSha ?? RECIPES_DIGEST,
      requestedEngineBuildMatchesPin: overrides.enginePinOk ?? true,
      mirrorScenarios: overrides.mirrors ?? [],
      podOpponentMainboards:
        overrides.opponentMainboards ?? new Map([['opp-1', ['Sol Ring', 'Island']]]),
    }),
  };
}

function codes(blockers: Array<{ code: string }>): string[] {
  return blockers.map((blocker) => blocker.code);
}

describe('qualified admission accepts matching supported reviewed inputs (VAL-QUAL-012)', () => {
  it('admits a fully qualified custom plan whose pod and binding identities all match', () => {
    const { decision } = admissionCase();
    expect(decision.admitted).toBe(true);
    expect(decision.blockers).toEqual([]);
    expect(decision.effectiveStatus).toBe('qualified');
  });

  it('admits a requested-pod condition once the actual pod satisfies it', () => {
    const { decision } = admissionCase({
      reviewOverrides: {
        podConditions: [
          {
            id: 'oracle-absent-named-card',
            kind: 'absent-name',
            name: 'Countryside Crusher',
            scope: 'requested-pod',
            reason: 'Demonic Consultation must not exile into the named card',
          },
        ],
      },
    });
    expect(decision.admitted).toBe(true);
    expect(decision.effectiveStatus).toBe('qualified');
    expect(decision.podConditions[0]?.state).toBe('satisfied');
  });

  it('is deterministic for identical inputs', () => {
    const first = admissionCase().decision;
    const second = admissionCase().decision;
    expect(second).toEqual(first);
  });
});

describe('qualified admission refusals commit nothing (VAL-QUAL-012 negatives)', () => {
  it('refuses an unreviewed deck', () => {
    const { decision } = admissionCase({
      readinessInput: { reviewApplications: [], candidates: [] },
    });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('unknown');
  });

  it('refuses a bounded-only required plan (no terminal route)', () => {
    const { decision } = admissionCase({
      reviewOverrides: {
        candidates: [
          {
            variantId: VARIANT_TERMINAL,
            role: 'required',
            classification: {
              loopFamily: 'L-MANA',
              payoffFamily: null,
              handlerFamily: null,
              capability: 'bounded',
            },
            ambiguous: false,
            fixtures: [{ family: 'mana-basalt', names: ['mana-basalt'] }],
          },
        ],
      },
      readinessInput: {
        evidence: {
          state: 'loaded',
          unavailableReason: null,
          identity: {
            engineBuild: ENGINE_BUILD,
            engineJarSha256: ENGINE_JAR,
            launcherSha256: LAUNCHER,
            fixturesDigest: FIXTURES_DIGEST,
            recipesDigest: RECIPES_DIGEST,
          },
          fixtures: new Map([['mana-basalt', { status: 'passed', expected: 'mana loop trace:' }]]),
        },
      },
    });
    expect(decision.admitted).toBe(false);
    expect(decision.effectiveStatus).toBe('unsupported');
    expect(codes(decision.blockers)).toContain('no-terminal-plan');
  });

  it('refuses an ambiguous required line', () => {
    const { decision } = admissionCase({
      reviewOverrides: {
        candidates: [
          {
            variantId: VARIANT_TERMINAL,
            role: 'required',
            classification: {
              loopFamily: 'L-UNIQUE',
              payoffFamily: 'P-ORACLE',
              handlerFamily: 'oracle-consultation',
              capability: 'terminal',
            },
            ambiguous: true,
            fixtures: [{ family: 'oracle-consultation', names: [ORACLE_FIXTURE] }],
          },
        ],
      },
    });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('ambiguous');
  });

  it('refuses terminal claims grounded only in bounded evidence', () => {
    const { decision } = admissionCase({
      readinessInput: {
        evidence: {
          state: 'loaded',
          unavailableReason: null,
          identity: {
            engineBuild: ENGINE_BUILD,
            engineJarSha256: ENGINE_JAR,
            launcherSha256: LAUNCHER,
            fixturesDigest: FIXTURES_DIGEST,
            recipesDigest: RECIPES_DIGEST,
          },
          fixtures: new Map([[ORACLE_FIXTURE, { status: 'passed', expected: 'mana loop trace:' }]]),
        },
      },
    });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('bounded-not-terminal');
  });

  it('refuses a review covering another revision (stale)', () => {
    const { decision } = admissionCase({
      readinessInput: {
        reviewApplications: [
          {
            artifact: review({
              target: { deckId: DECK_ID, revisionId: 'rev-a0', functionalHash: 'a0'.repeat(32) },
            }),
            sourceFile: 'r1.json',
            state: 'stale',
            reason: 'review covers revision rev-a0, not the requested revision rev-a1',
          },
        ],
      },
      reviewOverrides: {},
    });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('stale-review');
  });

  it('refuses when the actual pod contradicts a requested-pod condition', () => {
    const { decision } = admissionCase({
      reviewOverrides: {
        podConditions: [
          {
            id: 'oracle-absent-named-card',
            kind: 'absent-name',
            name: 'Countryside Crusher',
            scope: 'requested-pod',
            reason: 'Demonic Consultation must not exile into the named card',
          },
        ],
      },
      opponentMainboards: new Map([['opp-1', ['Countryside Crusher']]]),
    });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('pod-condition-unsatisfied');
    expect(decision.podConditions[0]?.state).toBe('unsatisfied');
  });

  it('refuses a mirror pod instead of playing it silently', () => {
    const { decision } = admissionCase({ mirrors: ['mirror-pod'] });
    expect(decision.admitted).toBe(false);
    const mirror = decision.blockers.find((blocker) => blocker.code === 'mirror-pod');
    expect(mirror?.detail).toContain('mirror-pod');
  });

  it('refuses an unpinned runtime install', () => {
    const { decision } = admissionCase({ enginePinOk: false });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('stale-runtime');
  });

  it('refuses a requested launcher that differs from the reviewed launcher bytes', () => {
    const { decision } = admissionCase({ launcherSha: 'different'.padEnd(64, '0') });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('stale-launcher');
  });

  it('refuses a requested recipes file that differs from the reviewed binding', () => {
    const { decision } = admissionCase({ recipesSha: 'different'.padEnd(64, '0') });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('stale-recipe');
  });

  it('warns instead of assuming a match when a legacy review pins no recipes bytes', () => {
    const legacyReview = review();
    delete (legacyReview.runtime as { recipesSha256?: string }).recipesSha256;
    const readiness = computeDeckReadiness(readinessInput());
    const decision = evaluateRunAdmission({
      mode: 'qualified',
      readiness,
      activeReview: legacyReview,
      focalArm: 'custom',
      requestedLauncherSha256: LAUNCHER,
      requestedRecipesDigest: 'anything'.padEnd(64, '0'),
      requestedEngineBuildMatchesPin: true,
      mirrorScenarios: [],
      podOpponentMainboards: new Map(),
    });
    expect(decision.admitted).toBe(true);
    expect(decision.warnings.join('\n')).toContain('does not pin the custom recipes bytes');
  });
});

describe('exploration stays admitted and visibly preliminary (VAL-QUAL-012)', () => {
  it('does not gate on readiness and still rechecks pod conditions for display', () => {
    const readiness = computeDeckReadiness(readinessInput({ reviewApplications: [] }));
    const decision = evaluateRunAdmission({
      mode: 'exploratory',
      readiness,
      activeReview: null,
      focalArm: null,
      requestedLauncherSha256: null,
      requestedRecipesDigest: null,
      requestedEngineBuildMatchesPin: false,
      mirrorScenarios: ['mirror-pod'],
      podOpponentMainboards: new Map([['opp-1', ['Countryside Crusher']]]),
    });
    expect(decision.admitted).toBe(true);
    expect(decision.blockers).toEqual([]);
    expect(decision.effectiveStatus).toBe('unreviewed');
    expect(decision.podConditions).toEqual([]);
  });

  it('resolves a requested-pod condition for display even in exploration', () => {
    const readiness = computeDeckReadiness(
      readinessInput({
        reviewApplications: [
          {
            artifact: review({
              podConditions: [
                {
                  id: 'oracle-absent-named-card',
                  kind: 'absent-name',
                  name: 'Countryside Crusher',
                  scope: 'requested-pod',
                  reason: 'Demonic Consultation must not exile into the named card',
                },
              ],
            }),
            sourceFile: 'r1.json',
            state: 'applicable',
            reason: null,
          },
        ],
      }),
    );
    const decision = evaluateRunAdmission({
      mode: 'exploratory',
      readiness,
      activeReview: review({
        podConditions: [
          {
            id: 'oracle-absent-named-card',
            kind: 'absent-name',
            name: 'Countryside Crusher',
            scope: 'requested-pod',
            reason: 'Demonic Consultation must not exile into the named card',
          },
        ],
      }),
      focalArm: null,
      requestedLauncherSha256: null,
      requestedRecipesDigest: null,
      requestedEngineBuildMatchesPin: true,
      mirrorScenarios: [],
      podOpponentMainboards: new Map([['opp-1', ['Countryside Crusher']]]),
    });
    expect(decision.admitted).toBe(true);
    expect(decision.podConditions[0]?.state).toBe('unsatisfied');
  });
});
