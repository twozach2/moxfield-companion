import { describe, expect, it } from 'vitest';
import type {
  DeckReadinessInput,
  GauntletReadinessReview,
  ReadinessCandidateRecord,
  ReadinessEvidenceInput,
} from '@moxfield-companion/contracts';
import {
  deckReadinessRecordSchema,
  GAUNTLET_PILOT_TAXONOMY_VERSION,
} from '@moxfield-companion/contracts';
import { computeDeckReadiness, isSupportedTerminalLine } from './readiness.js';

const DECK_ID = 'deck-a';
const REVISION_ID = 'rev-a1';
const HASH = 'a1'.repeat(32);
const VARIANT_TERMINAL = 'var-oracle-1';
const VARIANT_BOUNDED = 'var-mana-1';
const VARIANT_AMBIGUOUS = 'var-ambig-1';
const VARIANT_UNREVIEWED = 'var-other-1';

const ENGINE_VERSION = '2.0.17-SNAPSHOT';
const ENGINE_BUILD = '2026-12-28 18:15:08';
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
  variantCount: 2,
};
const ENVIRONMENT = {
  currentEngineVersion: ENGINE_VERSION,
  currentEngineBuild: ENGINE_BUILD,
  currentTaxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
};

const ORACLE_FIXTURE = 'oracle-consultation (focal seat 1)';
const MANA_FIXTURE = 'mana-basalt';

function terminalCandidate(
  overrides: Partial<ReadinessCandidateRecord> = {},
): ReadinessCandidateRecord {
  return {
    variantId: VARIANT_TERMINAL,
    comboId: '100',
    status: 'OK',
    matchState: 'complete',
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
    ...overrides,
  };
}

function boundedCandidate(
  overrides: Partial<ReadinessCandidateRecord> = {},
): ReadinessCandidateRecord {
  return terminalCandidate({
    variantId: VARIANT_BOUNDED,
    comboId: '200',
    requiredCards: [
      {
        oracleId: 'oracle-basalt',
        name: 'Basalt Monolith',
        quantity: 1,
        zoneLocations: ['B'],
        mustBeCommander: false,
        cardStates: null,
        usedFace: null,
      },
    ],
    features: [
      { featureId: 12, name: 'Infinite Mana', uncountable: false, status: 'S', quantity: 1 },
    ],
    ...overrides,
  });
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

function loadedEvidence(overrides: Partial<ReadinessEvidenceInput> = {}): ReadinessEvidenceInput {
  return {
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
      [
        MANA_FIXTURE,
        { status: 'passed', expected: 'unexpected mana-loop trace:', terminal: false },
      ],
    ]),
    ...overrides,
  };
}

function baseInput(overrides: Partial<DeckReadinessInput> = {}): DeckReadinessInput {
  return {
    deckId: DECK_ID,
    deckName: 'Deck A',
    revisionId: REVISION_ID,
    functionalHash: HASH,
    mainboardCardNames: ["Thassa's Oracle", 'Demonic Consultation'],
    dataset: DATASET,
    candidates: [terminalCandidate()],
    reviewApplications: [
      {
        artifact: review(),
        sourceFile: 'r1.json',
        state: 'applicable',
        reason: null,
      },
    ],
    evidence: loadedEvidence(),
    environment: ENVIRONMENT,
    ...overrides,
  };
}

function codes(input: DeckReadinessInput): string[] {
  return computeDeckReadiness(input).blockers.map((blocker) => blocker.code);
}

describe('readiness reducer — qualified baseline (VAL-QUAL-007 shape)', () => {
  it('qualifies an exactly-bound reviewed plan with real passed terminal evidence', () => {
    const record = computeDeckReadiness(baseInput());
    expect(record.status).toBe('qualified');
    expect(record.blockers).toEqual([]);
    // Output stays schema-valid and deterministically sorted.
    expect(deckReadinessRecordSchema.safeParse(record).success).toBe(true);
    expect(record.candidates.map((candidate) => candidate.variantId)).toEqual([VARIANT_TERMINAL]);
  });

  it('is deterministic under input reordering and keeps the sorted candidate inventory', () => {
    const shuffled = baseInput({
      candidates: [
        boundedCandidate(),
        terminalCandidate({ variantId: 'var-aaa', comboId: '050' }),
        terminalCandidate(),
      ],
    });
    const first = computeDeckReadiness(shuffled);
    const second = computeDeckReadiness({
      ...shuffled,
      candidates: [...shuffled.candidates].reverse(),
    });
    expect(second).toEqual(first);
    expect(first.candidates.map((candidate) => candidate.variantId)).toEqual([
      'var-aaa',
      VARIANT_TERMINAL,
      VARIANT_BOUNDED,
    ]);
  });
});

describe('readiness reducer — missing knowledge never implies competence (VAL-QUAL-008)', () => {
  it('keeps a missing local dataset explicitly unknown even when a review exists', () => {
    const record = computeDeckReadiness(baseInput({ dataset: null, candidates: [] }));
    expect(record.status).toBe('unreviewed');
    expect(codes(baseInput({ dataset: null, candidates: [] }))).toContain('unknown');
    expect(record.reviews[0]?.applied).toBe(false);
    expect(record.dataset).toBeNull();
  });

  it('keeps valid zero matches without strategy review unreviewed', () => {
    const record = computeDeckReadiness(baseInput({ candidates: [], reviewApplications: [] }));
    expect(record.status).toBe('unreviewed');
    const detail = record.blockers.find((blocker) => blocker.code === 'unknown')?.detail ?? '';
    expect(detail).toContain('zero candidates');
    expect(detail).toContain('never implies stock competence');
  });

  it('keeps a discovered matching recipe without review unreviewed', () => {
    const record = computeDeckReadiness(baseInput({ reviewApplications: [] }));
    expect(record.status).toBe('unreviewed');
    const detail = record.blockers.find((blocker) => blocker.code === 'unknown')?.detail ?? '';
    expect(detail).toContain('recipe match never implies qualification');
    expect(record.candidates).toHaveLength(1);
  });

  it('keeps a reviewed match lacking matching real fixtures incomplete (fixture-pending)', () => {
    const record = computeDeckReadiness(
      baseInput({
        evidence: loadedEvidence({
          state: 'unavailable',
          unavailableReason: 'GAUNTLET_READINESS_EVIDENCE is not configured',
          identity: null,
          fixtures: null,
        }),
      }),
    );
    expect(record.status).toBe('partial');
    expect(record.blockers.map((blocker) => blocker.code)).toContain('fixture-pending');
    expect(record.blockers.map((blocker) => blocker.code)).toContain('unknown');
  });

  it('never downloads: the missing-dataset blocker names the local sync command', () => {
    const record = computeDeckReadiness(baseInput({ dataset: null, candidates: [] }));
    expect(record.blockers.some((blocker) => blocker.detail.includes('combos sync'))).toBe(true);
  });
});

describe('readiness reducer — candidate review is explicit and complete (VAL-QUAL-009)', () => {
  it('retains the full four-candidate inventory across supported/excluded/unreviewed/ambiguous', () => {
    const artifact = review({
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
        {
          variantId: VARIANT_BOUNDED,
          role: 'excluded',
          reason: 'mana loop only feeds the plan; not part of the terminal route',
          classification: null,
          ambiguous: false,
          fixtures: [],
        },
        {
          variantId: VARIANT_AMBIGUOUS,
          role: 'required',
          classification: {
            loopFamily: 'L-ETB',
            payoffFamily: 'P-DRAIN',
            handlerFamily: 'persist-',
            capability: 'terminal',
          },
          ambiguous: true,
          fixtures: [],
        },
        {
          variantId: VARIANT_UNREVIEWED,
          role: 'unreviewed',
          classification: null,
          ambiguous: false,
          fixtures: [],
        },
      ],
    });
    const record = computeDeckReadiness(
      baseInput({
        candidates: [
          terminalCandidate(),
          boundedCandidate(),
          terminalCandidate({ variantId: VARIANT_AMBIGUOUS, comboId: '300' }),
          terminalCandidate({ variantId: VARIANT_UNREVIEWED, comboId: '400' }),
        ],
        reviewApplications: [
          { artifact, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    // Full inventory survives unsupported/ambiguous binding.
    expect(record.candidates.map((candidate) => candidate.variantId)).toEqual([
      VARIANT_TERMINAL,
      VARIANT_BOUNDED,
      VARIANT_AMBIGUOUS,
      VARIANT_UNREVIEWED,
    ]);
    expect(record.blockers.some((blocker) => blocker.code === 'ambiguous')).toBe(true);
    expect(record.blockers.some((blocker) => blocker.code === 'unreviewed-candidates')).toBe(true);
    expect(record.status).toBe('partial');
  });

  it('exposes no-handler, no-payoff and ambiguity blockers when unsupported lines are required', () => {
    const noHandler = review({
      candidates: [
        {
          variantId: VARIANT_TERMINAL,
          role: 'required',
          classification: {
            loopFamily: 'L-MILL',
            payoffFamily: 'P-MILL',
            handlerFamily: null,
            capability: 'bounded',
          },
          ambiguous: false,
          fixtures: [],
        },
      ],
    });
    const handlerRecord = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          { artifact: noHandler, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(handlerRecord.status).toBe('unsupported');
    expect(handlerRecord.blockers.map((blocker) => blocker.code)).toContain('no-handler');

    const noPayoff = review({
      candidates: [
        {
          variantId: VARIANT_TERMINAL,
          role: 'required',
          classification: {
            loopFamily: 'L-MANA',
            payoffFamily: null,
            handlerFamily: 'mana-',
            capability: 'bounded',
          },
          ambiguous: false,
          fixtures: [],
        },
      ],
    });
    const payoffRecord = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          { artifact: noPayoff, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(payoffRecord.status).toBe('unsupported');
    expect(payoffRecord.blockers.map((blocker) => blocker.code)).toContain('no-payoff');

    const ambiguous = review({
      candidates: [
        {
          variantId: VARIANT_TERMINAL,
          role: 'required',
          classification: {
            loopFamily: 'L-ETB',
            payoffFamily: 'P-DRAIN',
            handlerFamily: 'persist-',
            capability: 'terminal',
          },
          ambiguous: true,
          fixtures: [],
        },
      ],
    });
    const ambiguousRecord = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          { artifact: ambiguous, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(ambiguousRecord.status).toBe('unsupported');
    expect(ambiguousRecord.blockers.map((blocker) => blocker.code)).toContain('ambiguous');
  });

  it('blocks dangling review references and unresolved/missing-piece required bindings', () => {
    const dangling = review({
      candidates: [
        {
          variantId: 'var-gone',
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
    });
    expect(
      codes(
        baseInput({
          reviewApplications: [
            { artifact: dangling, sourceFile: 'r1.json', state: 'applicable', reason: null },
          ],
        }),
      ),
    ).toContain('stale-candidates');

    const unresolved = review();
    expect(
      codes(
        baseInput({
          candidates: [terminalCandidate({ matchState: 'unresolved', unverifiableCardCount: 1 })],
          reviewApplications: [
            { artifact: unresolved, sourceFile: 'r1.json', state: 'applicable', reason: null },
          ],
        }),
      ),
    ).toContain('unresolved-binding');

    const missingPiece = review();
    expect(
      codes(
        baseInput({
          candidates: [
            terminalCandidate({
              matchState: 'missing-one',
              missing: [
                {
                  name: 'Demonic Consultation',
                  oracleId: 'oracle-consult',
                  mustBeCommander: false,
                },
              ],
            }),
          ],
          reviewApplications: [
            { artifact: missingPiece, sourceFile: 'r1.json', state: 'applicable', reason: null },
          ],
        }),
      ),
    ).toContain('missing-pieces');
  });
});

describe('readiness reducer — strategy review and capability contrast (VAL-QUAL-010)', () => {
  it('distinguishes a scoped stock review from an unreviewed zero-match deck', () => {
    const unreviewed = computeDeckReadiness(baseInput({ candidates: [], reviewApplications: [] }));
    expect(unreviewed.status).toBe('unreviewed');

    const stock = review({
      strategy: {
        intent: 'stock',
        scope: 'non-combo spells deck; stock engine plays it without a custom plan',
      },
      candidates: [],
    });
    const stockRecord = computeDeckReadiness(
      baseInput({
        candidates: [],
        reviewApplications: [
          { artifact: stock, sourceFile: 'stock.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(stockRecord.status).toBe('stock_reviewed');
    expect(stockRecord.blockers).toEqual([]);
  });

  it('downgrades a stock review whose identities went stale to partial', () => {
    const stock = review({
      strategy: { intent: 'stock', scope: 'stock plan' },
      candidates: [],
      recipesDigest: '0'.repeat(64),
    });
    const record = computeDeckReadiness(
      baseInput({
        candidates: [],
        reviewApplications: [
          { artifact: stock, sourceFile: 'stock.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(record.status).toBe('partial');
    expect(record.blockers.map((blocker) => blocker.code)).toContain('stale-recipe');
  });

  it('never lets bounded fixtures fill a required terminal route', () => {
    const boundedEvidence = review({
      candidates: [
        {
          variantId: VARIANT_TERMINAL,
          role: 'required',
          classification: {
            loopFamily: 'L-MANA',
            payoffFamily: 'P-COUNTERS',
            handlerFamily: 'mana-',
            capability: 'terminal',
          },
          ambiguous: false,
          fixtures: [{ family: 'mana-', names: [MANA_FIXTURE] }],
        },
      ],
    });
    const record = computeDeckReadiness(
      baseInput({
        candidates: [terminalCandidate()],
        reviewApplications: [
          { artifact: boundedEvidence, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(record.status).toBe('partial');
    expect(record.blockers.some((blocker) => blocker.code === 'bounded-not-terminal')).toBe(true);
  });

  it('cannot qualify a bounded-only plan (no supported terminal route)', () => {
    const boundedPlan = review({
      candidates: [
        {
          variantId: VARIANT_BOUNDED,
          role: 'required',
          classification: {
            loopFamily: 'L-MANA',
            payoffFamily: null,
            handlerFamily: 'mana-',
            capability: 'bounded',
          },
          ambiguous: false,
          fixtures: [{ family: 'mana-', names: [MANA_FIXTURE] }],
        },
      ],
    });
    const record = computeDeckReadiness(
      baseInput({
        candidates: [terminalCandidate(), boundedCandidate()],
        reviewApplications: [
          { artifact: boundedPlan, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(record.status).toBe('unsupported');
    expect(record.blockers.some((blocker) => blocker.code === 'no-terminal-plan')).toBe(true);
    expect(record.blockers.some((blocker) => blocker.code === 'bounded-not-terminal')).toBe(true);
  });

  it('requires a reviewed combo plan to actually require terminal behavior', () => {
    const exclusionsOnly = review({
      candidates: [
        {
          variantId: VARIANT_TERMINAL,
          role: 'excluded',
          reason: 'not the plan',
          classification: null,
          ambiguous: false,
          fixtures: [],
        },
      ],
    });
    const record = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          { artifact: exclusionsOnly, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(record.status).toBe('unsupported');
    expect(record.blockers.some((blocker) => blocker.code === 'no-terminal-plan')).toBe(true);
  });
});

describe('readiness reducer — one-dimension staleness matrix (VAL-QUAL-011)', () => {
  const staleCases: Array<[string, DeckReadinessInput, string]> = [
    [
      'changed engine build (review side)',
      baseInput({
        reviewApplications: [
          {
            artifact: review({
              runtime: {
                engineVersion: ENGINE_VERSION,
                engineBuild: '2026-11-01 00:00:00',
                engineJarSha256: ENGINE_JAR,
                launcherSha256: LAUNCHER,
              },
            }),
            sourceFile: 'r1.json',
            state: 'applicable',
            reason: null,
          },
        ],
      }),
      'stale-runtime',
    ],
    [
      'changed engine jar identity vs evidence',
      baseInput({
        reviewApplications: [
          {
            artifact: review({
              runtime: {
                engineVersion: ENGINE_VERSION,
                engineBuild: ENGINE_BUILD,
                engineJarSha256: '9'.repeat(64),
                launcherSha256: LAUNCHER,
              },
            }),
            sourceFile: 'r1.json',
            state: 'applicable',
            reason: null,
          },
        ],
      }),
      'stale-runtime',
    ],
    [
      'changed launcher identity',
      baseInput({
        reviewApplications: [
          {
            artifact: review({
              runtime: {
                engineVersion: ENGINE_VERSION,
                engineBuild: ENGINE_BUILD,
                engineJarSha256: ENGINE_JAR,
                launcherSha256: '8'.repeat(64),
              },
            }),
            sourceFile: 'r1.json',
            state: 'applicable',
            reason: null,
          },
        ],
      }),
      'stale-launcher',
    ],
    [
      'changed recipes digest (recipe/binding)',
      baseInput({
        reviewApplications: [
          {
            artifact: review({ recipesDigest: '7'.repeat(64) }),
            sourceFile: 'r1.json',
            state: 'applicable',
            reason: null,
          },
        ],
      }),
      'stale-recipe',
    ],
    [
      'changed fixtures digest',
      baseInput({
        reviewApplications: [
          {
            artifact: review({ fixturesDigest: '6'.repeat(64) }),
            sourceFile: 'r1.json',
            state: 'applicable',
            reason: null,
          },
        ],
      }),
      'stale-fixture',
    ],
    [
      'changed taxonomy version',
      baseInput({
        reviewApplications: [
          {
            artifact: review({ taxonomyVersion: 'pilot-taxonomy-draft-v0' }),
            sourceFile: 'r1.json',
            state: 'applicable',
            reason: null,
          },
        ],
      }),
      'stale-taxonomy',
    ],
    [
      'changed combo dataset digest',
      baseInput({
        dataset: { ...DATASET, digest: '5'.repeat(64) },
      }),
      'stale-dataset',
    ],
    [
      'declared handler family not covered by cited evidence',
      baseInput({
        reviewApplications: [
          {
            artifact: review({
              candidates: [
                {
                  variantId: VARIANT_TERMINAL,
                  role: 'required',
                  classification: {
                    loopFamily: 'L-UNIQUE',
                    payoffFamily: 'P-ORACLE',
                    handlerFamily: 'persist-',
                    capability: 'terminal',
                  },
                  ambiguous: false,
                  fixtures: [{ family: 'oracle-consultation', names: [ORACLE_FIXTURE] }],
                },
              ],
            }),
            sourceFile: 'r1.json',
            state: 'applicable',
            reason: null,
          },
        ],
      }),
      'stale-handler',
    ],
    [
      'evidence ran on an unknown historical engine build',
      baseInput({
        evidence: loadedEvidence({
          identity: {
            engineBuild: '2026-01-01 00:00:00',
            engineJarSha256: ENGINE_JAR,
            launcherSha256: LAUNCHER,
            resourcesSha256: RESOURCES_DIGEST,
            fixturesDigest: FIXTURES_DIGEST,
            recipesDigest: RECIPES_DIGEST,
          },
        }),
      }),
      'stale-runtime',
    ],
  ];

  for (const [name, input, expectedCode] of staleCases) {
    it(`exposes ${expectedCode} when ${name}`, () => {
      const record = computeDeckReadiness(input);
      expect(record.status).not.toBe('qualified');
      expect(record.blockers.some((blocker) => blocker.code === expectedCode)).toBe(true);
    });
  }

  it('surfaces a stale review covering another exact revision as history, not qualification', () => {
    const record = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          {
            artifact: review({
              target: { deckId: DECK_ID, revisionId: 'rev-a0', functionalHash: 'a0'.repeat(32) },
            }),
            sourceFile: 'r0.json',
            state: 'stale',
            reason: 'review covers revision rev-a0 (hash a0…), not the requested revision rev-a1',
          },
        ],
      }),
    );
    expect(record.status).toBe('unreviewed');
    expect(record.blockers.some((blocker) => blocker.code === 'stale-review')).toBe(true);
    expect(record.reviews[0]?.applied).toBe(false);
    expect(record.reviews[0]?.targetRevisionId).toBe('rev-a0');
  });

  it('exposes a rejected artifact with its precise reason without applying it', () => {
    const record = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          {
            artifact: null,
            sourceFile: 'broken.json',
            state: 'rejected',
            reason:
              'review artifact fails its schema: candidates.0.reason: excluded candidates need a non-empty reason',
          },
        ],
      }),
    );
    expect(record.status).toBe('unreviewed');
    expect(record.blockers.some((blocker) => blocker.code === 'review-invalid')).toBe(true);
    expect(record.reviews[0]?.rejected).toBe(true);
  });

  it('exposes an unsatisfied Oracle absent-name pod condition from the revision itself', () => {
    const withCondition = review({
      podConditions: [
        {
          id: 'oracle-absent-named-card',
          kind: 'absent-name',
          name: 'Narset, Partner of Veils',
          scope: 'focal-library',
          reason: 'Demonic Consultation must not exile into the named card',
        },
      ],
    });
    const unsatisfied = computeDeckReadiness(
      baseInput({
        mainboardCardNames: ["Thassa's Oracle", 'Narset, Partner of Veils'],
        reviewApplications: [
          { artifact: withCondition, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(unsatisfied.status).toBe('partial');
    expect(unsatisfied.blockers.map((blocker) => blocker.code)).toContain(
      'pod-condition-unsatisfied',
    );
    expect(unsatisfied.podConditions[0]?.state).toBe('unsatisfied');

    const satisfied = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          { artifact: withCondition, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(satisfied.podConditions[0]?.state).toBe('satisfied');
    expect(satisfied.status).toBe('qualified');
  });

  it('keeps requested-pod conditions pending without assembling a pod', () => {
    const withPodScope = review({
      podConditions: [
        {
          id: 'pod-absent-stifle',
          kind: 'absent-name',
          name: 'Stifle',
          scope: 'requested-pod',
          reason: 'opponent interaction can break the consultation line',
        },
      ],
    });
    const record = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          { artifact: withPodScope, sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    expect(record.status).toBe('partial');
    expect(record.podConditions[0]?.state).toBe('pending');
    expect(record.blockers.map((blocker) => blocker.code)).toContain('pod-condition-pending');
  });

  it('treats failed or absent cited fixtures as fixture-pending, never as engine passes', () => {
    const failed = baseInput({
      evidence: loadedEvidence({
        fixtures: new Map([
          [
            ORACLE_FIXTURE,
            {
              status: 'failed',
              expected: 'the consultation line wins the table:',
              terminal: false,
            },
          ],
          [
            MANA_FIXTURE,
            { status: 'passed', expected: 'unexpected mana-loop trace:', terminal: false },
          ],
        ]),
      }),
    });
    expect(codes(failed)).toContain('fixture-pending');

    const absent = baseInput({
      evidence: loadedEvidence({ fixtures: new Map() }),
    });
    expect(codes(absent)).toContain('fixture-pending');
  });
});

describe('terminal capability comes from the asserted record, not win/draw prose (QUAL-SCR-001)', () => {
  it('grounds a terminal route on the recorded terminal capability even when prose lacks win words', () => {
    const record = computeDeckReadiness(
      baseInput({
        evidence: loadedEvidence({
          fixtures: new Map([
            [
              ORACLE_FIXTURE,
              {
                status: 'passed',
                expected: 'both casts resolved and the consultation line emptied its exiled cards:',
                terminal: true,
              },
            ],
          ]),
        }),
      }),
    );
    expect(record.status).toBe('qualified');
    expect(record.blockers).toEqual([]);
  });

  it('keeps a nonwinning control nonterminal even when its prose mentions a win', () => {
    const input = baseInput({
      evidence: loadedEvidence({
        fixtures: new Map([
          [
            ORACLE_FIXTURE,
            {
              status: 'passed',
              expected: 'stock control (Oracle win: false) unexpectedly used the hook:',
              terminal: false,
            },
          ],
        ]),
      }),
    });
    const record = computeDeckReadiness(input);
    expect(record.status).toBe('partial');
    expect(codes(input)).toContain('bounded-not-terminal');
  });

  it('keeps bounded progress nonterminal for a required terminal route', () => {
    const input = baseInput({
      evidence: loadedEvidence({
        fixtures: new Map([
          [
            ORACLE_FIXTURE,
            { status: 'passed', expected: 'draw two extra cards each turn:', terminal: false },
          ],
        ]),
      }),
    });
    expect(computeDeckReadiness(input).status).toBe('partial');
    expect(codes(input)).toContain('bounded-not-terminal');
  });

  it('treats evidence without an asserted terminal capability as unknown, never a pass', () => {
    const input = baseInput({
      evidence: loadedEvidence({
        fixtures: new Map([
          [
            ORACLE_FIXTURE,
            { status: 'passed', expected: 'the consultation line wins the table:', terminal: null },
          ],
        ]),
      }),
    });
    const record = computeDeckReadiness(input);
    expect(record.status).toBe('partial');
    expect(record.blockers.some((blocker) => blocker.code === 'bounded-not-terminal')).toBe(false);
    const unknown = record.blockers.find((blocker) => blocker.code === 'unknown');
    expect(unknown?.detail).toContain('does not record its asserted terminal capability');
    expect(unknown?.detail).toContain(ORACLE_FIXTURE);
  });
});

describe('retained review history (QUAL-SCR-006)', () => {
  it('a valid review for another revision stays inspectable without vetoing the applicable review', () => {
    const staleReason =
      'review covers revision rev-a0 (hash a0…), not the requested revision rev-a1';
    const record = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          {
            artifact: review({
              reviewId: 'r0',
              target: { deckId: DECK_ID, revisionId: 'rev-a0', functionalHash: 'a0'.repeat(32) },
            }),
            sourceFile: 'r0.json',
            state: 'stale',
            reason: staleReason,
          },
          { artifact: review(), sourceFile: 'r1.json', state: 'applicable', reason: null },
        ],
      }),
    );
    // The applicable exact-revision review qualifies; retained history does not veto it.
    expect(record.status).toBe('qualified');
    expect(record.blockers).toEqual([]);
    // Both applications stay inspectable with their precise states.
    expect(record.reviews.map((entry) => [entry.reviewId, entry.applied, entry.reason])).toEqual([
      ['r0', false, staleReason],
      ['r1', true, null],
    ]);
  });

  it('keeps stale history as the visible reason a revision is unreviewed', () => {
    const record = computeDeckReadiness(
      baseInput({
        reviewApplications: [
          {
            artifact: review({
              reviewId: 'r0',
              target: { deckId: DECK_ID, revisionId: 'rev-a0', functionalHash: 'a0'.repeat(32) },
            }),
            sourceFile: 'r0.json',
            state: 'stale',
            reason: 'review covers revision rev-a0, not the requested revision rev-a1',
          },
        ],
      }),
    );
    expect(record.status).toBe('unreviewed');
    expect(record.blockers.some((blocker) => blocker.code === 'stale-review')).toBe(true);
    expect(record.reviews[0]?.reason).toContain('rev-a0');
  });
});

describe('qualification dependency binding (QUAL-SCR-007)', () => {
  it('flags a review whose resources identity disagrees with the loaded evidence', () => {
    const input = baseInput({
      reviewApplications: [
        {
          artifact: review({
            runtime: {
              engineVersion: ENGINE_VERSION,
              engineBuild: ENGINE_BUILD,
              engineJarSha256: ENGINE_JAR,
              launcherSha256: LAUNCHER,
              resourcesSha256: 'x'.repeat(64),
              adapterVersion: ADAPTER_VERSION,
            },
          }),
          sourceFile: 'r1.json',
          state: 'applicable',
          reason: null,
        },
      ],
    });
    const record = computeDeckReadiness(input);
    expect(record.status).toBe('partial');
    expect(codes(input)).toContain('stale-resources');
    expect(record.blockers.find((blocker) => blocker.code === 'stale-resources')?.detail).toContain(
      'resources identity',
    );
  });

  it('flags evidence recorded on resources other than the reviewed ones', () => {
    const input = baseInput();
    input.evidence = loadedEvidence({
      identity: {
        engineBuild: ENGINE_BUILD,
        engineJarSha256: ENGINE_JAR,
        launcherSha256: LAUNCHER,
        resourcesSha256: 'y'.repeat(64),
        fixturesDigest: FIXTURES_DIGEST,
        recipesDigest: RECIPES_DIGEST,
      },
    });
    const record = computeDeckReadiness(input);
    expect(record.status).toBe('partial');
    expect(codes(input)).toContain('stale-resources');
  });

  it('discloses a legacy review that pins no adapter identity without blocking the display', () => {
    const legacy = review();
    delete (legacy.runtime as { adapterVersion?: string }).adapterVersion;
    const input = baseInput({
      reviewApplications: [
        { artifact: legacy, sourceFile: 'r1.json', state: 'applicable', reason: null },
      ],
    });
    const record = computeDeckReadiness(input);
    // The display stays readable: a legacy review is a warning, not a blocker.
    expect(record.status).toBe('qualified');
    expect(record.blockers).toEqual([]);
    expect(record.warnings.join('\n')).toContain('does not pin the focal adapter runtime identity');
  });
});

describe('declared handler families bind their actual pieces (QUAL-SCR-008)', () => {
  function mislabeledReview(variantId: string): GauntletReadinessReview {
    return review({
      candidates: [
        {
          variantId,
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
    });
  }

  it('refuses a golem-shaped variant relabeled oracle-consultation (the positive mislabel)', () => {
    // The variant is complete in this revision, but its required pieces are
    // not the Oracle/Consultation pieces the declared handler family
    // executes: deck membership of the family's pieces is what enables the
    // reviewed handler, so the mislabel cannot qualify.
    const golems = terminalCandidate({
      variantId: 'var-golems-1',
      comboId: '300',
      requiredCards: [
        {
          oracleId: 'oracle-golem-2',
          name: 'Synthetic Golem 2',
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
          cardStates: null,
          usedFace: null,
        },
        {
          oracleId: 'oracle-golem-3',
          name: 'Synthetic Golem 3',
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
          cardStates: null,
          usedFace: null,
        },
      ],
    });
    const input = baseInput({
      candidates: [golems],
      reviewApplications: [
        {
          artifact: mislabeledReview('var-golems-1'),
          sourceFile: 'r1.json',
          state: 'applicable',
          reason: null,
        },
      ],
    });
    const record = computeDeckReadiness(input);
    expect(record.status).not.toBe('qualified');
    const blocker = record.blockers.find((entry) => entry.code === 'stale-handler');
    expect(blocker?.detail).toContain('oracle-consultation');
    expect(blocker?.detail).toContain("Thassa's Oracle");
    expect(blocker?.detail).toContain('Demonic Consultation');
    // The mislabeled line is not a supported terminal route, so neither the
    // reducer nor the run preflight can derive a qualified status from it.
    expect(
      isSupportedTerminalLine(input.candidates, mislabeledReview('var-golems-1').candidates[0]!),
    ).toBe(false);
  });

  it('keeps a partial piece set from claiming the family too', () => {
    // Exactly one of the two family pieces is required: the declared family
    // still does not match the plan the variant requires.
    const oracleOnly = terminalCandidate({
      variantId: 'var-half-1',
      comboId: '301',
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
    });
    const input = baseInput({
      candidates: [oracleOnly],
      reviewApplications: [
        {
          artifact: mislabeledReview('var-half-1'),
          sourceFile: 'r1.json',
          state: 'applicable',
          reason: null,
        },
      ],
    });
    const record = computeDeckReadiness(input);
    expect(record.status).not.toBe('qualified');
    expect(record.blockers.some((entry) => entry.code === 'stale-handler')).toBe(true);
  });

  it('still qualifies the genuine two-piece plan the family executes', () => {
    const input = baseInput();
    const record = computeDeckReadiness(input);
    expect(record.status).toBe('qualified');
    expect(record.blockers).toEqual([]);
    expect(isSupportedTerminalLine(input.candidates, review().candidates[0]!)).toBe(true);
  });
});
