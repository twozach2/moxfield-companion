import { describe, expect, it } from 'vitest';
import { computeStandings, type StandingTrial } from './standings.js';

function trial(
  overrides: Partial<StandingTrial> & { seats: StandingTrial['seats'] },
): StandingTrial {
  return {
    runId: 'run-1',
    packId: 'pack-core',
    focalDeckId: 'focal',
    winnerSeat: 1,
    outcome: 'win',
    ...overrides,
  };
}

const FOUR_SEATS = [
  { deckId: 'focal' },
  { deckId: 'aggro' },
  { deckId: 'control' },
  { deckId: 'combo' },
];

describe('computeStandings', () => {
  it('credits the winning seat and losses to the others, focal separated from opponents', () => {
    const standings = computeStandings([
      trial({ seats: FOUR_SEATS, winnerSeat: 2 }), // aggro (seat 2) wins; focal loses
      trial({ seats: FOUR_SEATS, winnerSeat: 1 }), // focal wins
    ]);
    expect(standings).toHaveLength(4);
    const focal = standings.find((row) => row.deckId === 'focal');
    expect(focal?.focal).toMatchObject({ games: 2, wins: 1, losses: 1, draws: 0 });
    expect(focal?.opponent).toMatchObject({ games: 0 });
    const aggro = standings.find((row) => row.deckId === 'aggro');
    // Aggro rode as an opponent twice: one loss (seat win #1), one win (#2).
    expect(aggro?.opponent).toMatchObject({ games: 2, wins: 1, losses: 1 });
    expect(aggro?.focal.games).toBe(0);
    const combo = standings.find((row) => row.deckId === 'combo');
    expect(combo?.opponent).toMatchObject({ games: 2, wins: 0, losses: 2 });
  });

  it('counts genuine draws for every seat and timeouts for nobody but the focal slot', () => {
    const standings = computeStandings([
      trial({ seats: FOUR_SEATS, winnerSeat: null, outcome: 'draw' }),
      trial({ seats: FOUR_SEATS, winnerSeat: null, outcome: 'timeout' }),
      trial({ seats: FOUR_SEATS, winnerSeat: 3, outcome: 'win' }), // control wins
    ]);
    const focal = standings.find((row) => row.deckId === 'focal');
    expect(focal?.focal).toMatchObject({
      games: 3,
      wins: 0,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 0,
    });
    // A timeout is evidence for nobody; opponents only see resolved games.
    const combo = standings.find((row) => row.deckId === 'combo');
    expect(combo?.opponent).toMatchObject({ games: 2, wins: 0, losses: 1, draws: 1 });
    const control = standings.find((row) => row.deckId === 'control');
    expect(control?.opponent).toMatchObject({ games: 2, wins: 1, losses: 0, draws: 1 });
  });

  it('keeps evidence classes separate per pack', () => {
    const standings = computeStandings([
      trial({ packId: 'pack-core', seats: FOUR_SEATS, winnerSeat: 1 }),
      trial({ packId: 'pack-reference', seats: FOUR_SEATS, winnerSeat: 2 }),
    ]);
    expect(standings).toHaveLength(8);
    const focalCore = standings.find((row) => row.packId === 'pack-core' && row.deckId === 'focal');
    expect(focalCore?.focal.wins).toBe(1);
    const focalReference = standings.find(
      (row) => row.packId === 'pack-reference' && row.deckId === 'focal',
    );
    expect(focalReference?.focal.losses).toBe(1);
  });

  it('returns rows in deterministic pack-then-deck order', () => {
    const standings = computeStandings([
      trial({ packId: 'b-pack', seats: [{ deckId: 'z' }, { deckId: 'a' }], winnerSeat: 1 }),
      trial({ packId: 'a-pack', seats: [{ deckId: 'm' }, { deckId: 'b' }], winnerSeat: 2 }),
    ]);
    const keys = standings.map((row) => `${row.packId}/${row.deckId}`);
    // The focal deck gets a row in its own pack even when it never sits in
    // another seat list.
    expect(keys).toEqual([
      'a-pack/b',
      'a-pack/focal',
      'a-pack/m',
      'b-pack/a',
      'b-pack/focal',
      'b-pack/z',
    ]);
  });
});
