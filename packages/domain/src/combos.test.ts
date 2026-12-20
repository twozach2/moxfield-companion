import { describe, expect, it } from 'vitest';
import {
  comboPieceCoverage,
  matchComboRecipes,
  pieceCoverageProbability,
  type ComboDeckSnapshot,
  type ComboRecipe,
} from './combos.js';

const ORACLE_A = '11111111-1111-1111-1111-111111111111';
const ORACLE_B = '22222222-2222-2222-2222-222222222222';
const ORACLE_C = '33333333-3333-3333-3333-333333333333';

function recipe(overrides: Partial<ComboRecipe> = {}): ComboRecipe {
  return {
    id: '100-1-2',
    comboId: '100',
    status: 'OK',
    required: [
      {
        oracleId: ORACLE_A,
        name: 'Card A',
        quantity: 1,
        zoneLocations: ['B'],
        mustBeCommander: false,
      },
      {
        oracleId: ORACLE_B,
        name: 'Card B',
        quantity: 1,
        zoneLocations: ['B'],
        mustBeCommander: false,
      },
    ],
    templates: [],
    outcomes: ['Infinite Mana'],
    manaNeeded: null,
    manaValueNeeded: 0,
    prerequisites: [],
    description: 'A and B together.',
    sourceUrl: 'https://commanderspellbook.com/combo/100/',
    commanderLegal: true,
    unverifiableCardCount: 0,
    ...overrides,
  };
}

function snapshot(overrides: Partial<ComboDeckSnapshot> = {}): ComboDeckSnapshot {
  return {
    commanders: [],
    cards: new Map([
      [ORACLE_A, 1],
      [ORACLE_B, 1],
    ]),
    unresolvedSlotCount: 0,
    unresolvedNames: [],
    ...overrides,
  };
}

describe('matchComboRecipes', () => {
  it('marks a two-card combo complete when both pieces are in the mainboard', () => {
    const report = matchComboRecipes([recipe()], snapshot());
    expect(report.completeCount).toBe(1);
    expect(report.matches[0]?.state).toBe('complete');
    expect(report.matches[0]?.missing).toEqual([]);
  });

  it('satisfies a must-be-commander piece only through the command zone', () => {
    const combo = recipe({
      required: [
        {
          oracleId: ORACLE_A,
          name: 'Card A',
          quantity: 1,
          zoneLocations: ['C'],
          mustBeCommander: true,
        },
        {
          oracleId: ORACLE_B,
          name: 'Card B',
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
        },
      ],
    });
    // Card A in the mainboard does NOT satisfy a command-zone requirement.
    const inMainboard = matchComboRecipes([combo], snapshot());
    expect(inMainboard.matches[0]?.state).toBe('missing-one');
    expect(inMainboard.matches[0]?.missing[0]?.mustBeCommander).toBe(true);
    // Card A as the commander does.
    const asCommander = matchComboRecipes([combo], snapshot({ commanders: [ORACLE_A] }));
    expect(asCommander.matches[0]?.state).toBe('complete');
  });

  it('distinguishes missing-one from missing-many', () => {
    const absent = recipe({
      id: '100-9-9',
      comboId: '100',
      required: [
        {
          oracleId: ORACLE_A,
          name: 'Card A',
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
        },
        {
          oracleId: ORACLE_B,
          name: 'Card B',
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
        },
        {
          oracleId: ORACLE_C,
          name: 'Card C',
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
        },
      ],
    });
    const partial = snapshot({ cards: new Map([[ORACLE_A, 1]]) });
    expect(matchComboRecipes([absent], partial).missingManyCount).toBe(1);
    const almost = snapshot({
      cards: new Map([
        [ORACLE_A, 1],
        [ORACLE_B, 1],
      ]),
    });
    expect(matchComboRecipes([absent], almost).missingOneCount).toBe(1);
  });

  it('reports template-dependent when pieces are present but templates remain', () => {
    const combo = recipe({
      templates: [
        { templateId: 7, name: 'Another Creature', scryfallQuery: 't:creature', quantity: 1 },
      ],
    });
    const report = matchComboRecipes([combo], snapshot());
    expect(report.matches[0]?.state).toBe('template-dependent');
    expect(report.templateDependentCount).toBe(1);
    expect(report.completeCount).toBe(0);
  });

  it('counts template-dependent recipes with missing pieces as missing, echoing templates', () => {
    const combo = recipe({
      templates: [{ templateId: 7, name: 'Another Creature', scryfallQuery: null, quantity: 1 }],
    });
    const report = matchComboRecipes([combo], snapshot({ cards: new Map([[ORACLE_A, 1]]) }));
    expect(report.matches[0]?.state).toBe('missing-one');
    expect(report.matches[0]?.templates).toHaveLength(1);
  });

  it('marks combos unreproducible when a missing piece may hide in an unresolved slot', () => {
    // Typographic apostrophe in the unresolved slot folds to the plain name.
    const report = matchComboRecipes(
      [
        recipe({
          required: [
            {
              oracleId: ORACLE_A,
              name: 'Card A',
              quantity: 1,
              zoneLocations: ['B'],
              mustBeCommander: false,
            },
            {
              oracleId: ORACLE_C,
              name: "Card C'",
              quantity: 1,
              zoneLocations: ['B'],
              mustBeCommander: false,
            },
          ],
        }),
      ],
      snapshot({
        cards: new Map([[ORACLE_A, 1]]),
        unresolvedSlotCount: 1,
        // The slot's raw name uses a typographic apostrophe: nameKey folds
        // both to the same ASCII form, so this counts as "may be present".
        unresolvedNames: ['Card C\u2019'],
      }),
    );
    expect(report.matches[0]?.state).toBe('unresolved');
    expect(report.matches[0]?.possiblyInUnresolvedSlot).toBe(true);
    expect(report.unresolvedCount).toBe(1);
  });

  it('requires the full quantity of a piece (two copies needed, one owned)', () => {
    const combo = recipe({
      required: [
        {
          oracleId: ORACLE_A,
          name: 'Card A',
          quantity: 2,
          zoneLocations: ['B'],
          mustBeCommander: false,
        },
      ],
    });
    const report = matchComboRecipes([combo], snapshot({ cards: new Map([[ORACLE_A, 1]]) }));
    expect(report.matches[0]?.state).toBe('missing-one');
  });

  it('flags recipes with no required cards as unresolved with a warning', () => {
    const report = matchComboRecipes([recipe({ required: [] })], snapshot());
    expect(report.matches[0]?.state).toBe('unresolved');
    expect(report.matches[0]?.warnings.join(' ')).toMatch(/no required cards/);
  });

  it('marks recipes with unverifiable cards unresolved even when everything else matches', () => {
    const report = matchComboRecipes([recipe({ unverifiableCardCount: 1 })], snapshot());
    expect(report.matches[0]?.state).toBe('unresolved');
    expect(report.matches[0]?.warnings.join(' ')).toMatch(/no oracle id/);
  });

  it('orders matches deterministically by combo id then variant id', () => {
    const report = matchComboRecipes(
      [
        recipe({ id: '20-1-2', comboId: '20' }),
        recipe({ id: '3-5-6', comboId: '3' }),
        recipe({ id: '100-2-3', comboId: '100' }),
      ],
      snapshot(),
    );
    expect(report.matches.map((match) => match.recipe.comboId)).toEqual(['100', '20', '3']);
  });
});

describe('pieceCoverageProbability', () => {
  it('matches the closed form for one singleton (s of N)', () => {
    // P(one specific card within first 7 of 99) = 7/99.
    expect(pieceCoverageProbability([{ copies: 1 }], 99, 7)).toBeCloseTo(7 / 99, 9);
  });

  it('matches the closed form for two independent singletons (1/231)', () => {
    // P(two specific cards both within first 7 of 99) = C(97,5)/C(99,7) = 1/231.
    expect(pieceCoverageProbability([{ copies: 1 }, { copies: 1 }], 99, 7)).toBeCloseTo(1 / 231, 9);
  });

  it('accounts for multiple copies of a piece', () => {
    // P(at least one of two copies within first 7 of 99) = 1 - C(97,7)/C(99,7).
    const expected = 1 - binomialRatio(97, 7, 99, 7);
    expect(pieceCoverageProbability([{ copies: 2 }], 99, 7)).toBeCloseTo(expected, 9);
  });

  it('returns 1 when the whole library has been seen', () => {
    expect(pieceCoverageProbability([{ copies: 1 }], 99, 99)).toBe(1);
    expect(pieceCoverageProbability([{ copies: 1 }], 99, 120)).toBe(1);
  });

  it('returns null for degenerate inputs', () => {
    expect(pieceCoverageProbability([], 99, 7)).toBeNull();
    expect(pieceCoverageProbability([{ copies: 1 }], 0, 7)).toBeNull();
    expect(pieceCoverageProbability([{ copies: 1 }], 99, 0)).toBeNull();
  });

  it('stays within [0, 1] across a wide grid of shapes', () => {
    for (const pieces of [[1], [1, 1], [2, 1], [3, 2, 1], [1, 1, 1, 1]]) {
      for (const seen of [3, 7, 9, 13, 21, 40]) {
        const value = pieceCoverageProbability(
          pieces.map((copies) => ({ copies })),
          99,
          seen,
        );
        expect(value).not.toBeNull();
        expect(value as number).toBeGreaterThanOrEqual(0);
        expect(value as number).toBeLessThanOrEqual(1);
      }
    }
  });
});

/** Independent reference implementation for the tests (direct ratio). */
function binomialRatio(nTop: number, kTop: number, nBottom: number, kBottom: number): number {
  const top = binomialBig(BigInt(nTop), BigInt(kTop));
  const bottom = binomialBig(BigInt(nBottom), BigInt(kBottom));
  return Number(top) / Number(bottom);
}

function binomialBig(n: bigint, k: bigint): bigint {
  if (k < 0n || k > n) {
    return 0n;
  }
  const take = k > n - k ? n - k : k;
  let result = 1n;
  for (let i = 1n; i <= take; i += 1n) {
    result = (result * (n - take + i)) / i;
  }
  return result;
}

describe('comboPieceCoverage', () => {
  it('excludes commander-satisfied pieces and reports a curve', () => {
    const combo = recipe({
      required: [
        {
          oracleId: ORACLE_A,
          name: 'Card A',
          quantity: 1,
          zoneLocations: ['C'],
          mustBeCommander: true,
        },
        {
          oracleId: ORACLE_B,
          name: 'Card B',
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
        },
      ],
    });
    const coverage = comboPieceCoverage(combo, snapshot({ commanders: [ORACLE_A] }), {
      librarySize: 98,
    });
    expect(coverage).not.toBeNull();
    expect(coverage?.drawnPieces).toHaveLength(1);
    expect(coverage?.drawnPieces[0]?.oracleId).toBe(ORACLE_B);
    expect(coverage?.points.map((point) => point.cardsSeen)).toEqual([7, 9, 13, 17, 21]);
    // Turn-3 coverage (9 cards seen) of one singleton in 98 cards.
    expect(coverage?.points[1]?.probability).toBeCloseTo(9 / 98, 6);
  });

  it('returns null when all pieces are commander-satisfied', () => {
    const combo = recipe({
      required: [
        {
          oracleId: ORACLE_A,
          name: 'Card A',
          quantity: 1,
          zoneLocations: ['C'],
          mustBeCommander: true,
        },
      ],
    });
    expect(
      comboPieceCoverage(combo, snapshot({ commanders: [ORACLE_A] }), { librarySize: 99 }),
    ).toBeNull();
  });

  it('returns null when the snapshot does not actually contain a piece', () => {
    expect(
      comboPieceCoverage(recipe(), snapshot({ cards: new Map([[ORACLE_A, 1]]) }), {
        librarySize: 99,
      }),
    ).toBeNull();
  });
});
