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
const RESOURCES_DIGEST = 'rs'.repeat(32);
const ADAPTER_VERSION = 'forge-focal-v1:adapter';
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
      {
        oracleId: 'oracle-consult',
        name: 'Demonic Consultation',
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
      resourcesSha256: RESOURCES_DIGEST,
      adapterVersion: ADAPTER_VERSION,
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
        resourcesSha256: RESOURCES_DIGEST,
        fixturesDigest: FIXTURES_DIGEST,
        recipesDigest: RECIPES_DIGEST,
      },
      fixtures: new Map([
        [
          ORACLE_FIXTURE,
          { status: 'passed', expected: 'the consultation line wins the table:', terminal: true },
        ],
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
  /** The recipes identity the loaded fixture evidence records; defaults to matching. */
  reviewedRecipesSha?: string | null;
  enginePinOk?: boolean;
  /** Requested engine jar bytes; defaults to matching the reviewed evidence. */
  engineJarSha?: string | null;
  /** Requested resources-tree identity; defaults to matching the reviewed binding. */
  resourcesDigest?: string | null;
  /** Requested focal adapter composite; defaults to matching the reviewed binding. */
  adapterVersion?: string | null;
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
      // `??` would turn an explicit null focalArm (the default arm) into
      // 'custom'; the default arm is a real admission path (QUAL-SCR-007).
      focalArm: overrides.focalArm !== undefined ? overrides.focalArm : 'custom',
      requestedLauncherSha256: overrides.launcherSha ?? LAUNCHER,
      requestedRecipesDigest: overrides.recipesSha ?? RECIPES_DIGEST,
      requestedEngineBuildMatchesPin: overrides.enginePinOk ?? true,
      requestedEngineJarSha256:
        overrides.engineJarSha !== undefined ? overrides.engineJarSha : ENGINE_JAR,
      requestedResourcesDigest:
        overrides.resourcesDigest !== undefined ? overrides.resourcesDigest : RESOURCES_DIGEST,
      requestedAdapterVersion:
        overrides.adapterVersion !== undefined ? overrides.adapterVersion : ADAPTER_VERSION,
      reviewedEngineJarSha256: ENGINE_JAR,
      reviewedRecipesDigest:
        overrides.reviewedRecipesSha !== undefined ? overrides.reviewedRecipesSha : RECIPES_DIGEST,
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
            resourcesSha256: RESOURCES_DIGEST,
            fixturesDigest: FIXTURES_DIGEST,
            recipesDigest: RECIPES_DIGEST,
          },
          fixtures: new Map([
            ['mana-basalt', { status: 'passed', expected: 'mana loop trace:', terminal: false }],
          ]),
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
            resourcesSha256: RESOURCES_DIGEST,
            fixturesDigest: FIXTURES_DIGEST,
            recipesDigest: RECIPES_DIGEST,
          },
          fixtures: new Map([
            [ORACLE_FIXTURE, { status: 'passed', expected: 'mana loop trace:', terminal: false }],
          ]),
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

  it('refuses requested engine jar bytes that differ from the reviewed evidence (QUAL-SCR-007)', () => {
    const { decision } = admissionCase({ engineJarSha: 'changed'.padEnd(64, '0') });
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'stale-runtime');
    expect(blocker?.detail).toContain('engine jar bytes do not match');
  });

  it('refuses an unreadable requested engine jar instead of assuming the pinned bytes', () => {
    const { decision } = admissionCase({ engineJarSha: null });
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'stale-runtime');
    expect(blocker?.detail).toContain('unavailable');
  });

  it('refuses a review that does not bind the resources identity', () => {
    const legacyReview = review();
    delete (legacyReview.runtime as { resourcesSha256?: string }).resourcesSha256;
    const readiness = computeDeckReadiness(readinessInput());
    const decision = evaluateRunAdmission({
      mode: 'qualified',
      readiness,
      activeReview: legacyReview,
      focalArm: 'custom',
      requestedLauncherSha256: LAUNCHER,
      requestedRecipesDigest: RECIPES_DIGEST,
      requestedEngineBuildMatchesPin: true,
      requestedEngineJarSha256: ENGINE_JAR,
      requestedResourcesDigest: RESOURCES_DIGEST,
      requestedAdapterVersion: ADAPTER_VERSION,
      reviewedEngineJarSha256: ENGINE_JAR,
      reviewedRecipesDigest: RECIPES_DIGEST,
      mirrorScenarios: [],
      podOpponentMainboards: new Map(),
    });
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'unknown');
    expect(blocker?.detail).toContain('does not bind the Forge resources identity');
  });

  it('refuses requested resources bytes that differ from the reviewed binding', () => {
    const { decision } = admissionCase({ resourcesDigest: 'changed'.padEnd(64, '0') });
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'stale-resources');
    expect(blocker?.detail).toContain('resources bytes do not match');
  });

  it('refuses an unreadable requested resources tree instead of assuming the reviewed bytes', () => {
    const { decision } = admissionCase({ resourcesDigest: null });
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'stale-resources');
    expect(blocker?.detail).toContain('unavailable');
  });

  it('refuses a focal adapter composite that differs from the reviewed adapter identity', () => {
    const { decision } = admissionCase({ adapterVersion: 'forge-focal-v1:drifted' });
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'stale-adapter');
    expect(blocker?.detail).toContain('adapter runtime identity does not match');
  });

  it('refuses qualified admission when the review pins no adapter identity (QUAL-SCR-007)', () => {
    // The adapter identity is part of the qualification's dependency set:
    // a review that does not bind it cannot be verified against the
    // requested adapter, and the legacy warning-only exception never
    // applies to qualified admission.
    const legacyReview = review();
    delete (legacyReview.runtime as { adapterVersion?: string }).adapterVersion;
    const readiness = computeDeckReadiness(readinessInput());
    const decision = evaluateRunAdmission({
      mode: 'qualified',
      readiness,
      activeReview: legacyReview,
      focalArm: 'custom',
      requestedLauncherSha256: LAUNCHER,
      requestedRecipesDigest: RECIPES_DIGEST,
      requestedEngineBuildMatchesPin: true,
      requestedEngineJarSha256: ENGINE_JAR,
      requestedResourcesDigest: RESOURCES_DIGEST,
      requestedAdapterVersion: ADAPTER_VERSION,
      reviewedEngineJarSha256: ENGINE_JAR,
      reviewedRecipesDigest: RECIPES_DIGEST,
      mirrorScenarios: [],
      podOpponentMainboards: new Map(),
    });
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'unknown');
    expect(blocker?.detail).toContain('does not pin the focal adapter runtime identity');
    expect(decision.warnings.join('\n')).not.toContain('adapter runtime identity');
  });

  it('refuses a qualified default-arm request whose review pins the focal composite (QUAL-SCR-007)', () => {
    // The default runtime's adapter identity is the simulation adapter
    // version, not the focal composite. Admission must bind the adapter
    // the collection would actually run in every qualified path: a focal
    // review admits no default-runtime work.
    const { decision } = admissionCase({ focalArm: null, adapterVersion: '1' });
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'stale-adapter');
    expect(blocker?.detail).toContain('adapter runtime identity does not match');
  });

  it('admits a qualified default-arm request whose review pins the default adapter version', () => {
    const { decision } = admissionCase({
      focalArm: null,
      adapterVersion: '1',
      reviewOverrides: {
        runtime: {
          engineVersion: ENGINE_VERSION,
          engineBuild: ENGINE_BUILD,
          engineJarSha256: ENGINE_JAR,
          launcherSha256: LAUNCHER,
          resourcesSha256: RESOURCES_DIGEST,
          adapterVersion: '1',
          recipesSha256: RECIPES_DIGEST,
        },
      },
    });
    expect(decision.admitted).toBe(true);
    expect(decision.blockers).toEqual([]);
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

  it('refuses qualified custom collection when a legacy review pins no recipes bytes and the requested bytes are not established (QUAL-SCR-013)', () => {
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
      requestedEngineJarSha256: ENGINE_JAR,
      requestedResourcesDigest: RESOURCES_DIGEST,
      requestedAdapterVersion: ADAPTER_VERSION,
      reviewedEngineJarSha256: ENGINE_JAR,
      reviewedRecipesDigest: RECIPES_DIGEST,
      mirrorScenarios: [],
      podOpponentMainboards: new Map(),
    });
    // A warning is not a match: without an established requested-bytes
    // binding the collection is refused, not admitted on assumption.
    expect(decision.admitted).toBe(false);
    const blocker = decision.blockers.find((entry) => entry.code === 'stale-recipe');
    expect(blocker?.detail).toContain(
      'do not match the recipes identity recorded in the loaded fixture evidence',
    );
    expect(blocker?.detail).toContain('the active review pins no recipes bytes');
  });

  it('admits a legacy review whose requested recipes bytes match the reviewed evidence (QUAL-SCR-013)', () => {
    const legacyReview = review();
    delete (legacyReview.runtime as { recipesSha256?: string }).recipesSha256;
    const readiness = computeDeckReadiness(readinessInput());
    const decision = evaluateRunAdmission({
      mode: 'qualified',
      readiness,
      activeReview: legacyReview,
      focalArm: 'custom',
      requestedLauncherSha256: LAUNCHER,
      // The requested file is exactly the bytes the reviewed evidence recorded.
      requestedRecipesDigest: RECIPES_DIGEST,
      requestedEngineBuildMatchesPin: true,
      requestedEngineJarSha256: ENGINE_JAR,
      requestedResourcesDigest: RESOURCES_DIGEST,
      requestedAdapterVersion: ADAPTER_VERSION,
      reviewedEngineJarSha256: ENGINE_JAR,
      reviewedRecipesDigest: RECIPES_DIGEST,
      mirrorScenarios: [],
      podOpponentMainboards: new Map(),
    });
    expect(decision.admitted).toBe(true);
    expect(decision.warnings.join('\n')).toContain('verified against the recipes identity');
  });

  it('refuses qualified custom collection when neither the review nor the evidence records recipes bytes (QUAL-SCR-013)', () => {
    const legacyReview = review();
    delete (legacyReview.runtime as { recipesSha256?: string }).recipesSha256;
    const readiness = computeDeckReadiness(readinessInput());
    const decision = evaluateRunAdmission({
      mode: 'qualified',
      readiness,
      activeReview: legacyReview,
      focalArm: 'custom',
      requestedLauncherSha256: LAUNCHER,
      requestedRecipesDigest: RECIPES_DIGEST,
      requestedEngineBuildMatchesPin: true,
      requestedEngineJarSha256: ENGINE_JAR,
      requestedResourcesDigest: RESOURCES_DIGEST,
      requestedAdapterVersion: ADAPTER_VERSION,
      reviewedEngineJarSha256: ENGINE_JAR,
      reviewedRecipesDigest: null,
      mirrorScenarios: [],
      podOpponentMainboards: new Map(),
    });
    expect(decision.admitted).toBe(false);
    expect(codes(decision.blockers)).toContain('stale-recipe');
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
      requestedEngineJarSha256: null,
      requestedResourcesDigest: null,
      requestedAdapterVersion: null,
      reviewedEngineJarSha256: null,
      reviewedRecipesDigest: null,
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
      requestedEngineJarSha256: null,
      requestedResourcesDigest: null,
      requestedAdapterVersion: null,
      reviewedEngineJarSha256: null,
      reviewedRecipesDigest: null,
      mirrorScenarios: [],
      podOpponentMainboards: new Map([['opp-1', ['Countryside Crusher']]]),
    });
    expect(decision.admitted).toBe(true);
    expect(decision.podConditions[0]?.state).toBe('unsatisfied');
  });
});
