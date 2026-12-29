import { describe, expect, it } from 'vitest';
import {
  manaLoopCounterDamageFamily,
  type BindingFamilyDefinition,
  type ReadinessCandidateRecord,
  type ReadinessEvidenceInput,
} from '@moxfield-companion/contracts';
import { proposeFamilyBinding, type BindingDeckSurfaceInput } from './comboBinding.js';

/**
 * VAL-QUAL-014 / VAL-QUAL-015: one typed allowlisted mana-loop-to-funded-
 * counter-damage proposal family binds the two supported card combinations
 * (Basalt Monolith / Kinnan, Bonder Prodigy / Walking Ballista and Faeburrow
 * Elder / Freed from the Real / Walking Ballista) through the same reviewed
 * role registry, and every named unsafe or unresolved case is rejected or
 * sent to explicit review — never proposed as ready execution.
 */

const ORACLE_BASALT = '10000000-0000-0000-0000-000000000001';
const ORACLE_KINNAN = '10000000-0000-0000-0000-000000000002';
const ORACLE_BALLISTA = '10000000-0000-0000-0000-000000000003';
const ORACLE_ELDER = '10000000-0000-0000-0000-000000000004';
const ORACLE_FREED = '10000000-0000-0000-0000-000000000005';
const ORACLE_GRIM = '10000000-0000-0000-0000-000000000006';
const ORACLE_OTHER = '10000000-0000-0000-0000-000000000007';

type VariantCard = ReadinessCandidateRecord['requiredCards'][number];

function variantCard(
  name: string,
  oracleId: string | null,
  overrides: Partial<VariantCard> = {},
): VariantCard {
  return {
    oracleId,
    name,
    quantity: 1,
    zoneLocations: ['B'],
    mustBeCommander: false,
    cardStates: null,
    usedFace: null,
    ...overrides,
  };
}

type DeckCard = BindingDeckSurfaceInput['cards'][number];

function deckCard(
  name: string,
  oracleId: string | null,
  board: DeckCard['board'],
  quantity = 1,
): DeckCard {
  return { oracleId, name, board, quantity };
}

interface CandidateOverrides {
  features?: ReadinessCandidateRecord['features'];
  templates?: ReadinessCandidateRecord['templates'];
  prerequisites?: string[];
  manaNeeded?: string | null;
  matchState?: ReadinessCandidateRecord['matchState'];
}

function candidate(
  variantId: string,
  comboId: string,
  cards: VariantCard[],
  overrides: CandidateOverrides = {},
): ReadinessCandidateRecord {
  return {
    variantId,
    comboId,
    status: 'OK',
    matchState: overrides.matchState ?? 'complete',
    missing: [],
    possiblyInUnresolvedSlot: false,
    requiredCards: cards,
    templates: overrides.templates ?? [],
    features: overrides.features ?? [
      { featureId: 12, name: 'Infinite Mana', uncountable: false, status: 'S', quantity: 1 },
    ],
    ofIds: [],
    includesIds: [],
    manaNeeded: overrides.manaNeeded ?? null,
    manaValueNeeded: null,
    prerequisites: overrides.prerequisites ?? [],
    description: '',
    sourceUrl: `https://commanderspellbook.com/combo/${comboId}/`,
    commanderLegal: true,
    identity: 'U',
    unverifiableCardCount: cards.filter((card) => card.oracleId === null).length,
    warnings: [],
  };
}

function deck(cards: DeckCard[], colors: string[] = ['U']): BindingDeckSurfaceInput {
  return { deckId: 'deck-a', revisionId: 'rev-a1', functionalHash: 'f'.repeat(64), cards, colors };
}

function loadedEvidence(): ReadinessEvidenceInput {
  const fixtures = new Map<
    string,
    { status: string; expected: string; terminal: boolean | null }
  >();
  for (const name of [
    'mana-counter-cast',
    'mana-counter-charge',
    'mana-counter-low-yield-pod',
    'mana-counter-over-cap',
    'mana-counter-untap-mill',
    'mana-counter-aura',
    'mana-counter-forty',
    'mana-counter-full-life-pod',
  ]) {
    fixtures.set(name, {
      status: 'passed',
      expected: 'recorded by the frozen suite',
      terminal: false,
    });
  }
  return {
    state: 'loaded',
    unavailableReason: null,
    identity: {
      engineBuild: '2026-12-28 18:15:08',
      engineJarSha256: 'e'.repeat(64),
      launcherSha256: 'l'.repeat(64),
      resourcesSha256: 'rs'.repeat(32),
      fixturesDigest: 'f'.repeat(64),
      recipesDigest: 'r'.repeat(64),
    },
    fixtures,
  };
}

function unavailableEvidence(): ReadinessEvidenceInput {
  return {
    state: 'unavailable',
    unavailableReason: 'GAUNTLET_READINESS_EVIDENCE is not configured',
    identity: null,
    fixtures: null,
  };
}

const VARIANT_BASALT_KINNAN = candidate('300-1-2', '300', [
  variantCard('Basalt Monolith', ORACLE_BASALT),
  variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
  variantCard('Walking Ballista', ORACLE_BALLISTA),
]);

const DECK_BASALT_KINNAN = deck([
  deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
  deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
  deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
  deckCard('Unrelated Filler', ORACLE_OTHER, 'mainboard', 20),
]);

const VARIANT_ELDER_FREED = candidate('400-1-2', '400', [
  variantCard('Faeburrow Elder', ORACLE_ELDER),
  variantCard('Freed from the Real', ORACLE_FREED),
  variantCard('Walking Ballista', ORACLE_BALLISTA),
]);

const DECK_ELDER_FREED = deck([
  deckCard('Faeburrow Elder', ORACLE_ELDER, 'mainboard'),
  deckCard('Freed from the Real', ORACLE_FREED, 'mainboard'),
  deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
]);

function attempt(
  candidateRecord: ReadinessCandidateRecord,
  surface: BindingDeckSurfaceInput,
  options: {
    family?: BindingFamilyDefinition;
    evidence?: ReadinessEvidenceInput;
  } = {},
) {
  return proposeFamilyBinding({
    family: options.family ?? manaLoopCounterDamageFamily(),
    candidate: candidateRecord,
    deck: surface,
    evidence: options.evidence ?? loadedEvidence(),
    datasetId: 'combos:spellbook:test',
    datasetDigest: 'd'.repeat(64),
  });
}

function reasonCodes(result: { reasons: Array<{ code: string }> }): string[] {
  return result.reasons.map((reason) => reason.code);
}

describe('one family represents two supported combinations (VAL-QUAL-014)', () => {
  it('binds Basalt/Kinnan/Ballista through the shared role registry with real fixture evidence', () => {
    const result = attempt(VARIANT_BASALT_KINNAN, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('proposed');
    expect(result.reasons).toEqual([]);
    const proposal = result.proposal;
    expect(proposal).not.toBeNull();
    expect(proposal?.executable).toBe(false);
    expect(proposal?.reviewed).toBe(false);
    expect(proposal?.status).toBe('proposed');
    expect(proposal?.familyId).toBe('mana-loop-counter-damage');
    expect(proposal?.loopFamily).toBe('L-MANA');
    expect(proposal?.payoffFamily).toBe('P-DAMAGE');
    expect(proposal?.handlerFamily).toBe('mana-');
    expect(proposal?.javaHandlers).toEqual(['ManaLoopRecipe', 'CounterDamagePayoff']);
    // Role binding: one card fills producer and untapper; Kinnan supports.
    const roles = proposal?.roles ?? [];
    expect(roles.map((role) => [role.role, role.name, role.board])).toEqual([
      ['producer', 'Basalt Monolith', 'mainboard'],
      ['untapper', 'Basalt Monolith', 'mainboard'],
      ['payoff', 'Walking Ballista', 'mainboard'],
      ['support', 'Kinnan, Bonder Prodigy', 'mainboard'],
    ]);
    for (const role of roles) {
      expect(role.oracleId).not.toBeNull();
      expect(role.quantity).toBeGreaterThanOrEqual(1);
    }
    // Real recorded fixture evidence for this combination.
    expect(proposal?.evidenceState).toBe('recorded');
    expect(proposal?.fixtureEvidence.map((row) => row.fixture)).toEqual([
      'mana-counter-cast',
      'mana-counter-charge',
      'mana-counter-low-yield-pod',
      'mana-counter-over-cap',
      'mana-counter-untap-mill',
    ]);
    for (const row of proposal?.fixtureEvidence ?? []) {
      expect(row.state).toBe('recorded-passed');
      expect(row.status).toBe('passed');
    }
    expect(proposal?.resources.funding.status).toBe('fundable');
  });

  it('binds Elder/Freed/Ballista through the same family with its own real evidence', () => {
    const result = attempt(VARIANT_ELDER_FREED, DECK_ELDER_FREED);
    expect(result.decision).toBe('proposed');
    const proposal = result.proposal;
    expect(proposal?.familyId).toBe('mana-loop-counter-damage');
    expect(proposal?.loopFamily).toBe('L-MANA');
    expect(proposal?.payoffFamily).toBe('P-DAMAGE');
    expect(proposal?.handlerFamily).toBe('mana-');
    expect(proposal?.javaHandlers).toEqual(['ManaLoopRecipe', 'CounterDamagePayoff']);
    expect(proposal?.roles.map((role) => [role.role, role.name])).toEqual([
      ['producer', 'Faeburrow Elder'],
      ['untapper', 'Freed from the Real'],
      ['payoff', 'Walking Ballista'],
    ]);
    expect(proposal?.evidenceState).toBe('recorded');
    expect(proposal?.fixtureEvidence.map((row) => row.fixture)).toEqual([
      'mana-counter-aura',
      'mana-counter-forty',
      'mana-counter-full-life-pod',
    ]);
    // Freed's {U} untap is funded by Elder's colors-among-permanents mana;
    // decklist-level fundable, with the runtime board dependency disclosed.
    expect(proposal?.resources.funding.status).toBe('board-dependent');
    expect(proposal?.resources.funding.detail).toContain('board state');
  });

  it('keeps the two proposals on one family/handler representation', () => {
    const first = attempt(VARIANT_BASALT_KINNAN, DECK_BASALT_KINNAN).proposal;
    const second = attempt(VARIANT_ELDER_FREED, DECK_ELDER_FREED).proposal;
    const shared = (proposal: typeof first) =>
      proposal === null
        ? null
        : {
            familyId: proposal.familyId,
            loopFamily: proposal.loopFamily,
            payoffFamily: proposal.payoffFamily,
            handlerFamily: proposal.handlerFamily,
            javaHandlers: proposal.javaHandlers,
            status: proposal.status,
            executable: proposal.executable,
            reviewed: proposal.reviewed,
          };
    expect(shared(first)).toEqual(shared(second));
    expect(first?.roles.map((role) => role.role)).not.toEqual(
      second?.roles.map((role) => role.role),
    );
  });

  it('allows an allowlisted support piece in the command zone and records its board', () => {
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'commanders'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(VARIANT_BASALT_KINNAN, surface);
    expect(result.decision).toBe('proposed');
    const support = result.proposal?.roles.find((role) => role.role === 'support');
    expect(support?.board).toBe('commanders');
  });

  it('carries manaNeeded, prerequisites, zones, quantities and commander flags into the proposal', () => {
    const variant = candidate(
      '310-1',
      '310',
      [
        variantCard('Basalt Monolith', ORACLE_BASALT, { quantity: 1 }),
        variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, { zoneLocations: ['B', 'C'] }),
        variantCard('Walking Ballista', ORACLE_BALLISTA, { quantity: 1 }),
      ],
      { manaNeeded: '{2}', prerequisites: [] },
    );
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('proposed');
    expect(result.proposal?.resources.manaNeeded).toBe('{2}');
    const support = result.proposal?.roles.find((role) => role.role === 'support');
    expect(support?.zoneLocations).toEqual(['B', 'C']);
    expect(support?.mustBeCommander).toBe(false);
  });
});

describe('unsafe or unresolved bindings fail explicitly (VAL-QUAL-015)', () => {
  it('sends template-slot roles to explicit review instead of guessing a binding', () => {
    const variant = candidate(
      '320-1',
      '320',
      [
        variantCard('Basalt Monolith', ORACLE_BASALT),
        variantCard('Walking Ballista', ORACLE_BALLISTA),
      ],
      {
        templates: [
          {
            templateId: 7,
            name: 'Another untap effect',
            scryfallQuery: 't:enchantment o:untap',
            quantity: 1,
            zoneLocations: ['B'],
            mustBeCommander: false,
          },
        ],
        matchState: 'template-dependent',
      },
    );
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('needs-review');
    expect(reasonCodes(result)).toEqual(['ambiguous-template']);
    expect(result.proposal).toBeNull();
  });

  it('rejects a sideboard-only payoff', () => {
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'sideboard'),
    ]);
    const result = attempt(VARIANT_BASALT_KINNAN, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toContain('wrong-zone');
    expect(result.reasons.find((reason) => reason.code === 'wrong-zone')?.detail).toContain(
      'sideboard',
    );
    expect(result.proposal).toBeNull();
  });

  it('rejects an engine piece offered only from the command zone', () => {
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'commanders'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(VARIANT_BASALT_KINNAN, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['disallowed-commander-zone']);
    expect(result.proposal).toBeNull();
  });

  it('rejects a family-relevant line with no payoff piece', () => {
    const variant = candidate('330-1', '330', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
    ]);
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['missing-payoff']);
    expect(result.proposal).toBeNull();
  });

  it('rejects a line whose required support piece is absent', () => {
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(VARIANT_BASALT_KINNAN, surface);
    expect(result.decision).toBe('rejected');
    // Both the absent required support and the resulting non-productive loop
    // (produced mana only repays the untap cost) are named explicitly.
    expect(reasonCodes(result)).toEqual(['missing-support', 'restricted-mana-unfundable']);
    expect(result.proposal).toBeNull();
  });

  it('rejects insufficient copies for a required piece', () => {
    const variant = candidate('340-1', '340', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
      variantCard('Walking Ballista', ORACLE_BALLISTA, { quantity: 2 }),
    ]);
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['insufficient-quantity']);
    expect(result.proposal).toBeNull();
  });

  it('rejects a commander requirement the deck does not satisfy', () => {
    const variant = candidate('350-1', '350', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, { mustBeCommander: true }),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['violated-commander-requirement']);
    expect(result.proposal).toBeNull();
  });

  it('rejects a commander-required engine role outright', () => {
    const variant = candidate('360-1', '360', [
      variantCard('Faeburrow Elder', ORACLE_ELDER, { mustBeCommander: true }),
      variantCard('Freed from the Real', ORACLE_FREED),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck([
      deckCard('Faeburrow Elder', ORACLE_ELDER, 'commanders'),
      deckCard('Freed from the Real', ORACLE_FREED, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toContain('disallowed-commander-zone');
    expect(result.proposal).toBeNull();
  });

  it('rejects restricted mana that cannot fund the loop activations', () => {
    // Registry variant representing a reviewed producer whose mana is
    // colorless-only and which does not untap itself: the aura untapper's
    // {U} activation can never be funded by the bound loop.
    const colorlessProducer = {
      ...manaLoopCounterDamageFamily(),
      registry: manaLoopCounterDamageFamily().registry.map((entry) =>
        entry.name === 'Basalt Monolith'
          ? { ...entry, roles: ['producer' as const], untapActivation: null }
          : entry,
      ),
    };
    const variant = candidate('370-1', '370', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Freed from the Real', ORACLE_FREED),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck(
      [
        deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
        deckCard('Freed from the Real', ORACLE_FREED, 'mainboard'),
        deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
      ],
      ['U'],
    );
    const result = attempt(variant, surface, { family: colorlessProducer });
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['restricted-mana-unfundable']);
    expect(result.reasons[0]?.detail).toContain('{U}');
    expect(result.proposal).toBeNull();
  });

  it('rejects a line whose only payoff cannot fund the family activations either', () => {
    // The shipped registry: Basalt claims both engine roles, so adding the
    // Freed aura conflicts AND the freed {U} cannot be funded by {C} mana.
    const variant = candidate('371-1', '371', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Freed from the Real', ORACLE_FREED),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck(
      [
        deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
        deckCard('Freed from the Real', ORACLE_FREED, 'mainboard'),
        deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
      ],
      ['U'],
    );
    const result = attempt(variant, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toContain('conflicting-binding');
    expect(result.proposal).toBeNull();
  });

  it('rejects pieces the local catalog could not resolve to an oracle id', () => {
    const variant = candidate(
      '380-1',
      '380',
      [
        variantCard('Basalt Monolith', null),
        variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
        variantCard('Walking Ballista', ORACLE_BALLISTA),
      ],
      { matchState: 'unresolved' },
    );
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual([
      'missing-engine',
      'missing-engine',
      'unresolved-identity',
    ]);
    expect(
      result.reasons.find((reason) => reason.code === 'unresolved-identity')?.detail,
    ).toContain('no oracle id');
    expect(result.proposal).toBeNull();
  });

  it('rejects pieces outside the reviewed role registry', () => {
    const variant = candidate('390-1', '390', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Grim Monolith', ORACLE_GRIM),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Grim Monolith', ORACLE_GRIM, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toContain('unallowlisted-piece');
    expect(
      result.reasons.find((reason) => reason.code === 'unallowlisted-piece')?.detail,
    ).toContain('Grim Monolith');
    expect(result.proposal).toBeNull();
  });

  it('rejects a binding requested for a family outside the allowlist', () => {
    const impostor = {
      ...manaLoopCounterDamageFamily(),
      familyId: 'persist-mill-family',
    };
    const result = attempt(VARIANT_BASALT_KINNAN, DECK_BASALT_KINNAN, { family: impostor });
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['unallowlisted-family']);
    expect(result.proposal).toBeNull();
  });

  it('rejects duplicate role claims that conflict inside one binding', () => {
    const variant = candidate('395-1', '395', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Freed from the Real', ORACLE_FREED),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Freed from the Real', ORACLE_FREED, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toContain('conflicting-binding');
    expect(result.proposal).toBeNull();
  });

  it('rejects handler shapes the existing strict handler cannot represent', () => {
    // Five distinct supports exceed the strict Java handler's 4-support
    // cardinality (ManaLoopRecipe rejects supports.size() > 4).
    const supports: Array<[string, string]> = [
      ['Support Alpha', '20000000-0000-0000-0000-0000000000a1'],
      ['Support Beta', '20000000-0000-0000-0000-0000000000a2'],
      ['Support Gamma', '20000000-0000-0000-0000-0000000000a3'],
      ['Support Delta', '20000000-0000-0000-0000-0000000000a4'],
      ['Support Epsilon', '20000000-0000-0000-0000-0000000000a5'],
    ];
    const wideFamily = {
      ...manaLoopCounterDamageFamily(),
      registry: [
        ...manaLoopCounterDamageFamily().registry,
        ...supports.map(([name]) => ({
          name,
          roles: ['support' as const],
          minQuantity: 1,
          produces: [],
          untapActivation: null,
        })),
      ],
    };
    const variant = candidate('397-1', '397', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
      ...supports.map(([name, oracleId]) => variantCard(name, oracleId)),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      ...supports.map(([name, oracleId]) => deckCard(name, oracleId, 'mainboard')),
    ]);
    const result = attempt(variant, surface, { family: wideFamily });
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['unsupported-handler-shape']);
    expect(result.proposal).toBeNull();
  });

  it('sends unverified prerequisite prose to explicit review while retaining it', () => {
    const variant = candidate(
      '399-1',
      '399',
      [
        variantCard('Basalt Monolith', ORACLE_BASALT),
        variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
        variantCard('Walking Ballista', ORACLE_BALLISTA),
      ],
      { prerequisites: ['Delighted Halfling must remain untapped.'] },
    );
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('needs-review');
    expect(reasonCodes(result)).toEqual(['unverified-prerequisite']);
    expect(result.reasons[0]?.detail).toContain('Delighted Halfling must remain untapped.');
    expect(result.proposal).toBeNull();
  });

  it('reports fully unrelated candidates as not-in-family without inventing a proposal', () => {
    const variant = candidate('500-1', '500', [
      variantCard('Totally Unrelated Creature', ORACLE_OTHER),
    ]);
    const surface = deck([deckCard('Totally Unrelated Creature', ORACLE_OTHER, 'mainboard')]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('not-in-family');
    expect(reasonCodes(result)).toEqual(['not-in-family']);
    expect(result.proposal).toBeNull();
  });

  it('rejects a payoff-only line with no engine pieces', () => {
    const variant = candidate('501-1', '501', [variantCard('Walking Ballista', ORACLE_BALLISTA)]);
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['missing-engine', 'missing-engine']);
    expect(result.proposal).toBeNull();
  });

  it('rejects a required piece that only exists as an unresolved deck slot', () => {
    const surface = deck([
      deckCard('Basalt Monolith', null, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(VARIANT_BASALT_KINNAN, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual([
      'missing-engine',
      'missing-engine',
      'unresolved-identity',
    ]);
    expect(
      result.reasons.find((reason) => reason.code === 'unresolved-identity')?.detail,
    ).toContain('could not be resolved');
    expect(result.proposal).toBeNull();
  });
});

describe('binding proposal validation hardening (QUAL-SCR-009..012)', () => {
  it('rejects the Basalt/Ballista loop when the recorded productivity support (Kinnan) is omitted (QUAL-SCR-009)', () => {
    // Basalt's {T}: add {C}{C}{C} only repays its own {3} untap: without the
    // allowlisted productivity support the loop funds nothing and the strict
    // recorded shape exercised Kinnan, so this must never propose fundable.
    const variant = candidate('900-1', '900', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
      deckCard('Unrelated Filler', ORACLE_OTHER, 'mainboard', 20),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['restricted-mana-unfundable']);
    expect(result.reasons[0]?.detail).toContain('only repays its own untap cost');
    expect(result.reasons[0]?.detail).toContain('Kinnan, Bonder Prodigy');
    expect(result.proposal).toBeNull();
  });

  it('still rejects a Kinnan-omitting candidate even when the deck happens to hold Kinnan (QUAL-SCR-009 control)', () => {
    // The binder binds the variant's required pieces only: a candidate that
    // omits the productivity support proposes a recipe row without it, and
    // the deck's unrelated Kinnan copy cannot fund that proposal.
    const variant = candidate('901-1', '901', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['restricted-mana-unfundable']);
    expect(result.proposal).toBeNull();
  });

  it('keeps routing a template-dependent untap to review instead of judging productivity (QUAL-SCR-009 control)', () => {
    // With a template slot the untap mechanism is unknown: review, and the
    // funding/productivity evaluation cannot claim anything.
    const variant = candidate(
      '902-1',
      '902',
      [
        variantCard('Basalt Monolith', ORACLE_BASALT),
        variantCard('Walking Ballista', ORACLE_BALLISTA),
      ],
      {
        templates: [
          {
            templateId: 7,
            name: 'Another untap effect',
            scryfallQuery: 't:enchantment o:untap',
            quantity: 1,
            zoneLocations: ['B'],
            mustBeCommander: false,
          },
        ],
        matchState: 'template-dependent',
      },
    );
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('needs-review');
    expect(reasonCodes(result)).toEqual(['ambiguous-template']);
    expect(result.proposal).toBeNull();
  });

  it('reports an absent unallowlisted extra required piece instead of proposing without it (QUAL-SCR-010)', () => {
    const variant = candidate('910-1', '910', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
      variantCard('Grim Monolith', ORACLE_GRIM),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['unallowlisted-piece']);
    expect(result.reasons.find((entry) => entry.code === 'unallowlisted-piece')?.detail).toContain(
      'Grim Monolith',
    );
    expect(result.proposal).toBeNull();
  });

  it('binds a supported piece presented under a raw alias display name via its resolved identity (QUAL-SCR-011)', () => {
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      // The revision displays the payoff under a recognized alias; the
      // resolved Oracle identity is what the reviewed registry binds.
      deckCard('Ballista, Walking', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(VARIANT_BASALT_KINNAN, surface);
    expect(result.decision).toBe('proposed');
    const payoff = result.proposal?.roles.find((role) => role.role === 'payoff');
    expect(payoff?.oracleId).toBe(ORACLE_BALLISTA);
    expect(payoff?.name).toBe('Ballista, Walking');
    expect(result.proposal?.warnings.join(' ')).toContain('displays it as');
    expect(result.proposal?.warnings.join(' ')).toContain('Walking Ballista');
  });

  it('aggregates duplicate required identities into one role claim instead of a conflict (QUAL-SCR-012)', () => {
    // The dataset lists the same required card twice (two uses); one physical
    // copy serves both, so the binder must coalesce, not conflict.
    const variant = candidate('920-1', '920', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('proposed');
    const roles = result.proposal?.roles ?? [];
    expect(roles.map((role) => role.role)).toEqual(['producer', 'untapper', 'payoff', 'support']);
    for (const role of roles) {
      expect(role.quantity).toBe(1);
    }
  });

  it('coalesces duplicate support entries into a single support role (QUAL-SCR-012)', () => {
    const variant = candidate('921-1', '921', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('proposed');
    const supports = result.proposal?.roles.filter((role) => role.role === 'support') ?? [];
    expect(supports).toHaveLength(1);
    expect(supports[0]?.name).toBe('Kinnan, Bonder Prodigy');
    expect(supports[0]?.quantity).toBe(1);
  });

  it('rejects duplicate required pieces with conflicting commander placement (QUAL-SCR-012)', () => {
    const variant = candidate('922-1', '922', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
      variantCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, { mustBeCommander: true }),
    ]);
    const surface = deck([
      deckCard('Basalt Monolith', ORACLE_BASALT, 'mainboard'),
      deckCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface);
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toContain('conflicting-binding');
    expect(result.proposal).toBeNull();
  });

  it('rejects a handler shape whose support identity also claims an engine role (QUAL-SCR-012)', () => {
    // The strict Java handler rejects a support name equal to the producer,
    // untapper or payoff; the binder must refuse the shape up front.
    const sharedSupport = {
      ...manaLoopCounterDamageFamily(),
      registry: manaLoopCounterDamageFamily().registry.map((entry) =>
        entry.name === 'Freed from the Real'
          ? { ...entry, roles: ['untapper' as const, 'support' as const] }
          : entry,
      ),
    };
    const variant = candidate('923-1', '923', [
      variantCard('Faeburrow Elder', ORACLE_ELDER),
      variantCard('Freed from the Real', ORACLE_FREED),
      variantCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    const surface = deck([
      deckCard('Faeburrow Elder', ORACLE_ELDER, 'mainboard'),
      deckCard('Freed from the Real', ORACLE_FREED, 'mainboard'),
      deckCard('Walking Ballista', ORACLE_BALLISTA, 'mainboard'),
    ]);
    const result = attempt(variant, surface, { family: sharedSupport });
    expect(result.decision).toBe('rejected');
    expect(reasonCodes(result)).toEqual(['unsupported-handler-shape']);
    expect(result.proposal).toBeNull();
  });
});

describe('proposal evidence stays explicit', () => {
  it('keeps proposals inspectable with explicitly pending evidence when none is loaded', () => {
    const result = attempt(VARIANT_BASALT_KINNAN, DECK_BASALT_KINNAN, {
      evidence: unavailableEvidence(),
    });
    expect(result.decision).toBe('proposed');
    expect(result.proposal?.evidenceState).toBe('pending');
    for (const row of result.proposal?.fixtureEvidence ?? []) {
      expect(row.state).toBe('evidence-unavailable');
      expect(row.status).toBeNull();
    }
  });

  it('stays pending when the bound combination has no recorded evidence shape', () => {
    const family = {
      ...manaLoopCounterDamageFamily(),
      evidenceShapes: [],
    } as BindingFamilyDefinition;
    const result = attempt(VARIANT_BASALT_KINNAN, DECK_BASALT_KINNAN, { family });
    expect(result.decision).toBe('proposed');
    expect(result.proposal?.evidenceState).toBe('pending');
    expect(result.proposal?.fixtureEvidence).toEqual([]);
    expect(result.proposal?.warnings.join(' ')).toContain('no recorded fixture evidence');
  });
});

describe('binding is deterministic', () => {
  it('produces identical decisions and proposals for reordered deck input', () => {
    const ordered = attempt(VARIANT_BASALT_KINNAN, DECK_BASALT_KINNAN);
    const reversed = attempt(VARIANT_BASALT_KINNAN, {
      ...DECK_BASALT_KINNAN,
      cards: [...DECK_BASALT_KINNAN.cards].reverse(),
    });
    expect(reversed).toEqual(ordered);
  });

  it('never binds a card the deck does not actually contain', () => {
    const variant = candidate('600-1', '600', [
      variantCard('Basalt Monolith', ORACLE_BASALT),
      variantCard('Faeburrow Elder', ORACLE_ELDER),
      variantCard('Freed from the Real', ORACLE_FREED),
    ]);
    const result = attempt(variant, DECK_BASALT_KINNAN);
    expect(result.decision).toBe('rejected');
    // The engine roles are covered by Basalt, so the two absent registry
    // pieces are missing variant pieces, the variant has no payoff at all,
    // and the bound loop without Kinnan only repays its own untap cost.
    expect(reasonCodes(result)).toEqual([
      'missing-payoff',
      'missing-piece',
      'missing-piece',
      'restricted-mana-unfundable',
    ]);
    const details = result.reasons
      .filter((reason) => reason.code === 'missing-piece')
      .map((reason) => reason.detail);
    expect(details.some((detail) => detail.includes('Faeburrow Elder'))).toBe(true);
    expect(details.some((detail) => detail.includes('Freed from the Real'))).toBe(true);
    expect(result.proposal).toBeNull();
  });
});
