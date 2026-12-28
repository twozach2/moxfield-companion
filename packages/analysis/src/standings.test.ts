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

  it('uses the recorded focal outcome for mirrors instead of the first deck match', () => {
    // Mirror trial: the focal deck also fills every opponent seat. The
    // first-match fallback would always read seat 1; the recorded focal
    // outcome and focal seat are authoritative (remediation brief §3.2).
    const mirrorSeats = [
      { deckId: 'mirror-deck' },
      { deckId: 'mirror-deck' },
      { deckId: 'mirror-deck' },
      { deckId: 'mirror-deck' },
    ];
    const standings = computeStandings([
      trial({
        focalDeckId: 'mirror-deck',
        seats: mirrorSeats,
        winnerSeat: 3,
        focalOutcome: 'loss',
        focalSeat: 2,
        scheduleVersion: 'trial-balanced-24-v2',
      }),
      trial({
        focalDeckId: 'mirror-deck',
        seats: mirrorSeats,
        winnerSeat: 2,
        focalOutcome: 'win',
        focalSeat: 2,
        scheduleVersion: 'trial-balanced-24-v2',
      }),
      // Legacy-shaped mirror row with no recorded focal seat: the deck-id
      // fallback would pick seat 1, so this row is classified from its own
      // recorded focal outcome instead.
      trial({ focalDeckId: 'mirror-deck', seats: mirrorSeats, winnerSeat: 1, focalOutcome: 'win' }),
    ]);
    const row = standings.find((entry) => entry.deckId === 'mirror-deck');
    expect(row?.focal).toMatchObject({ games: 3, wins: 2, losses: 1 });
    // Mirror copies are never opponent evidence for the deck itself.
    expect(row?.opponent.games).toBe(0);
  });

  it('respects an explicit focal seat when the outcome is missing', () => {
    const standings = computeStandings([
      trial({
        seats: [{ deckId: 'focal' }, { deckId: 'a' }, { deckId: 'b' }, { deckId: 'c' }],
        winnerSeat: 2,
        focalSeat: 2,
        scheduleVersion: 'trial-balanced-24-v2',
      }),
    ]);
    const focal = standings.find((row) => row.deckId === 'focal');
    // The focal deck sat in seat 2 and seat 2 won.
    expect(focal?.focal).toMatchObject({ games: 1, wins: 1, losses: 0 });
  });

  it('never merges trials with different compatibility keys or evidence classes', () => {
    // Same deck, same pack, but the evidence spans two engine builds and
    // both classes. Aggregation must keep four separate rows: consumers
    // comparing a certified run against a legacy one must not sum them
    // (remediation brief Phase D).
    const standings = computeStandings([
      trial({
        seats: FOUR_SEATS,
        winnerSeat: 1,
        compatibilityKey: 'key-engine-a',
        evidenceClass: 'certified',
      }),
      trial({
        seats: FOUR_SEATS,
        winnerSeat: 2,
        compatibilityKey: 'key-engine-b',
        evidenceClass: 'certified',
      }),
      trial({
        seats: FOUR_SEATS,
        winnerSeat: 1,
        compatibilityKey: 'key-engine-a',
        evidenceClass: 'historical_pilot',
      }),
      trial({ seats: FOUR_SEATS, winnerSeat: 3 }), // legacy: no key, no class
    ]);
    const focalRows = standings.filter((row) => row.deckId === 'focal');
    expect(focalRows).toHaveLength(4);
    const byKey = new Map(
      focalRows.map((row) => [
        `${String(row.compatibilityKey)}/${String(row.evidenceClass)}`,
        row.focal,
      ]),
    );
    expect(byKey.get('key-engine-a/certified')).toMatchObject({ games: 1, wins: 1 });
    expect(byKey.get('key-engine-b/certified')).toMatchObject({ games: 1, losses: 1 });
    expect(byKey.get('key-engine-a/historical_pilot')).toMatchObject({ games: 1, wins: 1 });
    expect(byKey.get('null/null')).toMatchObject({ games: 1, losses: 1 });
  });

  it('classifies all 16 focal/winner seat combinations as 4 wins and 12 losses', () => {
    // Perspective fixture (VAL-ACC-002): every focal seat 1-4 crossed with
    // every winner seat 1-4, each focal deck pinned to its own seat.
    const trials: StandingTrial[] = [];
    for (let focalSeat = 1; focalSeat <= 4; focalSeat++) {
      for (let winnerSeat = 1; winnerSeat <= 4; winnerSeat++) {
        const occupants = ['p1', 'p2', 'p3', 'p4'].map((deckId, index) => ({
          deckId: index === focalSeat - 1 ? `focal-${focalSeat}` : deckId,
        }));
        trials.push(
          trial({
            packId: 'pack-perspective',
            focalDeckId: `focal-${focalSeat}`,
            seats: occupants,
            winnerSeat,
            focalSeat,
            scheduleVersion: 'trial-balanced-24-v2',
          }),
        );
      }
    }
    const standings = computeStandings(trials);
    let wins = 0;
    let losses = 0;
    for (let focalSeat = 1; focalSeat <= 4; focalSeat++) {
      const row = standings.find(
        (entry) => entry.packId === 'pack-perspective' && entry.deckId === `focal-${focalSeat}`,
      );
      expect(row?.focal).toMatchObject({ games: 4, draws: 0, timeouts: 0, errors: 0 });
      wins += row?.focal.wins ?? 0;
      losses += row?.focal.losses ?? 0;
    }
    expect(wins).toBe(4);
    expect(losses).toBe(12);
  });

  it('keeps draw, error, watchdog and engine-clock censoring out of the natural record per seat', () => {
    const trials: StandingTrial[] = [];
    for (let focalSeat = 1; focalSeat <= 4; focalSeat++) {
      const occupants = ['p1', 'p2', 'p3', 'p4'].map((deckId, index) => ({
        deckId: index === focalSeat - 1 ? `focal-${focalSeat}` : deckId,
      }));
      const base = {
        packId: 'pack-perspective',
        focalDeckId: `focal-${focalSeat}`,
        seats: occupants,
        focalSeat,
        scheduleVersion: 'trial-balanced-24-v2',
      };
      trials.push(
        trial({ ...base, outcome: 'draw', winnerSeat: null }),
        // Watchdog censoring: adapter timeout, no winner.
        trial({ ...base, outcome: 'timeout', winnerSeat: null }),
        // Engine-clock censoring: same timeout class, never a draw/loss.
        trial({ ...base, outcome: 'timeout', winnerSeat: null }),
        trial({ ...base, outcome: 'error', winnerSeat: null }),
      );
    }
    const standings = computeStandings(trials);
    for (let focalSeat = 1; focalSeat <= 4; focalSeat++) {
      const row = standings.find(
        (entry) => entry.packId === 'pack-perspective' && entry.deckId === `focal-${focalSeat}`,
      );
      expect(row?.focal).toMatchObject({
        games: 4,
        wins: 0,
        losses: 0,
        draws: 1,
        timeouts: 2,
        errors: 1,
      });
      // Censoring never attributes appearances to opponents either.
      expect(row?.opponent.games).toBe(0);
    }
  });

  it('counts unprovable winner/focal provenance as errors, never natural losses', () => {
    const standings = computeStandings([
      // Global win whose winner seat was never recorded: nothing natural
      // can be derived for the focal deck or any opponent.
      trial({ seats: FOUR_SEATS, outcome: 'win', winnerSeat: null, focalSeat: 1 }),
      // Legacy mirror row: the focal deck fills two seats, so the focal
      // result is unprovable even though the winning seat itself is known.
      trial({
        seats: [{ deckId: 'focal' }, { deckId: 'focal' }, { deckId: 'a' }, { deckId: 'b' }],
        outcome: 'win',
        winnerSeat: 2,
      }),
    ]);
    const focal = standings.find((row) => row.deckId === 'focal');
    expect(focal?.focal).toMatchObject({ games: 2, wins: 0, losses: 0, errors: 2 });
    // The first trial attributes nothing to opponents.
    // The second trial's winning seat is known, so the losing opponents
    // still see one natural loss each (winning-seat perspective).
    const a = standings.find((row) => row.deckId === 'a');
    const b = standings.find((row) => row.deckId === 'b');
    expect(a?.opponent).toMatchObject({ games: 1, wins: 0, losses: 1, draws: 0 });
    expect(b?.opponent).toMatchObject({ games: 1, wins: 0, losses: 1, draws: 0 });
  });

  it('agrees between recorded focal outcomes and safely derived legacy perspectives', () => {
    // Legacy row without a recorded seat: the unique-occupancy derivation
    // and a separately recorded focal outcome must classify identically.
    const derived = computeStandings([
      trial({ seats: FOUR_SEATS, winnerSeat: 3, focalSeat: null, focalOutcome: null }),
    ]);
    const recorded = computeStandings([
      trial({ seats: FOUR_SEATS, winnerSeat: 3, focalSeat: null, focalOutcome: 'loss' }),
    ]);
    const derivedFocal = derived.find((row) => row.deckId === 'focal');
    const recordedFocal = recorded.find((row) => row.deckId === 'focal');
    expect(derivedFocal?.focal).toEqual(recordedFocal?.focal);
    expect(derivedFocal?.focal).toMatchObject({ games: 1, losses: 1 });
    // The recorded outcome stays authoritative even against a conflicting
    // seat table (mirror fallback would otherwise guess seat 1).
    const mirrorSeats = [
      { deckId: 'mirror' },
      { deckId: 'mirror' },
      { deckId: 'mirror' },
      { deckId: 'mirror' },
    ];
    const conflicting = computeStandings([
      trial({ focalDeckId: 'mirror', seats: mirrorSeats, winnerSeat: 1, focalOutcome: 'loss' }),
    ]);
    expect(conflicting.find((row) => row.deckId === 'mirror')?.focal).toMatchObject({
      games: 1,
      wins: 0,
      losses: 1,
      errors: 0,
    });
  });
});
