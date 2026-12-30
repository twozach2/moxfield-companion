import { describe, expect, it } from 'vitest';
import { computeStandings, type StandingTrial } from './standings.js';

function trial(
  overrides: Partial<StandingTrial> & { seats: StandingTrial['seats'] },
): StandingTrial {
  return {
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

  it('orders name-sorted rows within their pack, using the deck ID when unnamed', () => {
    const standings = computeStandings(
      [
        trial({ packId: 'b-pack', seats: [{ deckId: 'z' }, { deckId: 'a' }], winnerSeat: 1 }),
        trial({ packId: 'a-pack', seats: [{ deckId: 'm' }, { deckId: 'b' }], winnerSeat: 2 }),
      ],
      { sort: 'name' },
    );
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

  it('sorts by focal rate, natural sample or display name without reordering cohorts', () => {
    const stand = (
      focalDeckId: string,
      winnerSeat: number | null,
      outcome: StandingTrial['outcome'] = 'win',
      focalRevisionId = 'rev-a',
    ) =>
      trial({
        focalDeckId,
        focalRevisionId,
        winnerSeat,
        outcome,
        seats: [{ deckId: focalDeckId }, { deckId: 'a-opponent' }],
      });
    const trials = [
      stand('peer', 1, 'win', 'rev-b'),
      stand('zero', 2),
      stand('larger', 1),
      stand('b-censored', null, 'timeout'),
      stand('b-censored', null, 'timeout'),
      stand('b-censored', null, 'timeout'),
      stand('b-censored', null, 'timeout'),
      stand('high', 1),
      stand('larger', 1),
      stand('larger', 2),
      stand('zero', null, 'draw'),
    ];
    const deckNames = new Map([
      ['a-opponent', 'Atlas'],
      ['b-censored', 'Atlas'],
      ['zero', 'Bronze'],
      ['larger', 'Midrange'],
      ['high', 'Zeta'],
      ['peer', 'Peer'],
    ]);
    const ids = (sort?: 'rate' | 'sample' | 'name') =>
      computeStandings(trials, { sort, deckNames }).map(
        (row) => `${row.focalRevisionId}/${row.deckId}`,
      );
    expect(ids()).toEqual([
      'rev-a/high',
      'rev-a/larger',
      'rev-a/zero',
      'rev-a/a-opponent',
      'rev-a/b-censored',
      'rev-b/peer',
      'rev-b/a-opponent',
    ]);
    expect(ids('sample')).toEqual([
      'rev-a/larger',
      'rev-a/zero',
      'rev-a/high',
      'rev-a/a-opponent',
      'rev-a/b-censored',
      'rev-b/peer',
      'rev-b/a-opponent',
    ]);
    expect(ids('name')).toEqual([
      'rev-a/a-opponent',
      'rev-a/b-censored',
      'rev-a/zero',
      'rev-a/larger',
      'rev-a/high',
      'rev-b/a-opponent',
      'rev-b/peer',
    ]);
  });

  it('keeps focal and opponent tallies separate across collection modes', () => {
    const baseline = {
      seats: FOUR_SEATS,
      evidenceClass: 'certified',
      compatibilityKey: 'same-runtime',
      focalRevisionId: 'same-revision',
      scheduleVersion: 'trial-balanced-24-v2',
    };
    const standings = computeStandings([
      trial({ ...baseline, collectionMode: 'qualified' }),
      trial({ ...baseline, collectionMode: 'exploratory', winnerSeat: 2 }),
      trial({ ...baseline, outcome: 'draw', winnerSeat: null }),
      trial({ ...baseline, collectionMode: 'unknown', winnerSeat: 3 }),
    ]);
    const byDeckAndMode = Object.fromEntries(
      standings.map((row) => [`${row.deckId}/${row.collectionMode}`, row]),
    );
    expect(byDeckAndMode).toMatchObject({
      'focal/qualified': { focal: { games: 1, wins: 1 } },
      'focal/exploratory': { focal: { games: 1, losses: 1 } },
      'focal/ledger-era': { focal: { games: 1, draws: 1 } },
      'focal/unknown': { focal: { games: 1, losses: 1 } },
      'aggro/qualified': { opponent: { games: 1, losses: 1 } },
      'aggro/exploratory': { opponent: { games: 1, wins: 1 } },
      'aggro/ledger-era': { opponent: { games: 1, draws: 1 } },
      'aggro/unknown': { opponent: { games: 1, losses: 1 } },
    });
    expect(
      standings.filter((row) => row.deckId === 'focal').map((row) => row.collectionMode),
    ).toEqual(['exploratory', 'ledger-era', 'qualified', 'unknown']);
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
    // The two certified mirror rows pool (same schedule version); the
    // legacy-shaped row is its own cohort under the full provenance key.
    expect(standings.filter((entry) => entry.deckId === 'mirror-deck')).toHaveLength(2);
    const certifiedMirror = standings.find(
      (entry) => entry.deckId === 'mirror-deck' && entry.scheduleVersion !== null,
    );
    expect(certifiedMirror?.focal).toMatchObject({ games: 2, wins: 1, losses: 1 });
    expect(
      standings.find((entry) => entry.deckId === 'mirror-deck' && entry.scheduleVersion === null)
        ?.focal,
    ).toMatchObject({ games: 1, wins: 1, losses: 0 });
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

  it('keeps legacy null-key rows with different known provenance in separate cohorts (VAL-ACC-007)', () => {
    // Two legacy rows, both null-key/null-class: under the old pack/deck/
    // key/class key they pooled. They were played against different tested
    // revisions and engine builds, so the full provenance cohort key must
    // keep them separate — unknown identity is never a wildcard.
    const standings = computeStandings([
      trial({
        seats: FOUR_SEATS,
        winnerSeat: 1,
        focalRevisionId: 'rev-old',
        focalFunctionalHash: 'h-old',
        engineBuild: 'engine-a',
        pilotProfile: 'default',
      }),
      trial({
        seats: FOUR_SEATS,
        winnerSeat: 2,
        focalRevisionId: 'rev-new',
        focalFunctionalHash: 'h-new',
        engineBuild: 'engine-b',
        pilotProfile: 'default',
      }),
      // Same revision but a different pilot era: still a separate cohort.
      trial({
        seats: FOUR_SEATS,
        winnerSeat: 3,
        focalRevisionId: 'rev-old',
        focalFunctionalHash: 'h-old',
        engineBuild: 'engine-a',
        pilotProfile: 'aggressive',
        pilotMc: 'on',
      }),
    ]);
    const focalRows = standings.filter((row) => row.deckId === 'focal');
    expect(focalRows).toHaveLength(3);
    const byCohort = new Map(
      focalRows.map((row) => [`${String(row.engineBuild)}/${String(row.pilotProfile)}`, row.focal]),
    );
    expect(byCohort.get('engine-a/default')).toMatchObject({ games: 1, wins: 1 });
    expect(byCohort.get('engine-b/default')).toMatchObject({ games: 1, losses: 1 });
    expect(byCohort.get('engine-a/aggressive')).toMatchObject({ games: 1, losses: 1 });
  });

  it('labels opponent rows by the producing focal cohort, not the opponent revision', () => {
    // An opponent deck rode in a focal experiment: its standings row must
    // carry the producing cohort's tested provenance (perspective label
    // makes that explicit), never the opponent deck's own revision.
    const standings = computeStandings([
      trial({
        seats: FOUR_SEATS,
        winnerSeat: 2,
        focalRevisionId: 'focal-rev-1',
        focalFunctionalHash: 'focal-hash',
        engineBuild: 'engine-a',
        adapterVersion: 'adapter-1',
        scheduleVersion: 'trial-balanced-24-v2',
        pilotProfile: 'default',
        pilotMc: 'off',
      }),
    ]);
    const opponent = standings.find((row) => row.deckId === 'aggro');
    expect(opponent?.opponent).toMatchObject({ games: 1, wins: 1 });
    expect(opponent?.provenancePerspective).toBe('producing-focal-cohort');
    expect(opponent?.focalRevisionId).toBe('focal-rev-1');
    expect(opponent?.engineBuild).toBe('engine-a');
    // Every row carries the constant perspective label.
    for (const row of standings) {
      expect(row.provenancePerspective).toBe('producing-focal-cohort');
    }
  });

  it('attributes opponent appearances only from natural global sources (VAL-ACC-006)', () => {
    // Repeated opponent seats [focal, a, a, b]: a natural known-winner
    // result attributes every occupied opponent seat once, while censored
    // and otherwise non-natural sources attribute nobody — even when the
    // raw outcome still looks like a resolved win or draw (ACC-OPPONENT-
    // CENSORING). The check is independent of focal-seat certainty.
    const seats = [{ deckId: 'focal' }, { deckId: 'a' }, { deckId: 'a' }, { deckId: 'b' }];
    const censoredVariants: Array<{
      label: string;
      provenance: Partial<StandingTrial>;
      focalClass: { timeouts: number; errors: number };
    }> = [
      {
        label: 'effective suspect_engine_clock flag',
        provenance: { qualityFlags: 'legacy_pilot,suspect_engine_clock' },
        focalClass: { timeouts: 1, errors: 0 },
      },
      {
        label: 'recorded engine_clock end reason',
        provenance: { endReason: 'engine_clock' },
        focalClass: { timeouts: 1, errors: 0 },
      },
      {
        label: 'recorded adapter_watchdog end reason',
        provenance: { endReason: 'adapter_watchdog' },
        focalClass: { timeouts: 1, errors: 0 },
      },
      {
        label: 'recorded engine_crash end reason',
        provenance: { endReason: 'engine_crash' },
        focalClass: { timeouts: 0, errors: 1 },
      },
      {
        label: 'recorded unknown end reason',
        provenance: { endReason: 'unknown' },
        focalClass: { timeouts: 0, errors: 1 },
      },
    ];
    for (const variant of censoredVariants) {
      for (const outcome of ['win', 'draw'] as const) {
        const standings = computeStandings([
          trial({
            seats,
            outcome,
            winnerSeat: outcome === 'win' ? 2 : null,
            ...variant.provenance,
          }),
        ]);
        // The censored source creates exactly one row: the producing focal
        // cohort's own focal tally. No opponent row exists, because this
        // censored game is those decks' only exposure in the cohort.
        expect(standings.map((row) => row.deckId)).toEqual(['focal']);
        expect(standings[0]?.focal).toEqual({
          games: 1,
          wins: 0,
          losses: 0,
          draws: 0,
          ...variant.focalClass,
        });
      }
    }
    // Raw timeout/error/loss records are not natural sources either: the
    // defensive raw global loss stays a recorded error, never a loss.
    for (const [outcome, focalClass] of [
      ['timeout', { timeouts: 1, errors: 0 }],
      ['error', { timeouts: 0, errors: 1 }],
      ['loss', { timeouts: 0, errors: 1 }],
    ] as const) {
      const standings = computeStandings([trial({ seats, outcome, winnerSeat: null })]);
      expect(standings.map((row) => row.deckId)).toEqual(['focal']);
      expect(standings[0]?.focal).toEqual({
        games: 1,
        wins: 0,
        losses: 0,
        draws: 0,
        ...focalClass,
      });
    }

    // Natural controls: every occupied opponent seat is one appearance
    // (repeated seats included), and winning-seat perspective holds even
    // when only the focal seat is ambiguous (mirror occupancy).
    const natural = computeStandings([
      trial({ seats, outcome: 'win', winnerSeat: 2, endReason: 'natural' }),
    ]);
    expect(natural.find((row) => row.deckId === 'a')?.opponent).toEqual({
      games: 2,
      wins: 1,
      losses: 1,
      draws: 0,
      timeouts: 0,
      errors: 0,
    });
    expect(natural.find((row) => row.deckId === 'b')?.opponent).toEqual({
      games: 1,
      wins: 0,
      losses: 1,
      draws: 0,
      timeouts: 0,
      errors: 0,
    });
    const naturalDraw = computeStandings([
      trial({ seats, outcome: 'draw', winnerSeat: null, endReason: 'natural' }),
    ]);
    expect(naturalDraw.find((row) => row.deckId === 'a')?.opponent).toEqual({
      games: 2,
      wins: 0,
      losses: 0,
      draws: 2,
      timeouts: 0,
      errors: 0,
    });
    expect(naturalDraw.find((row) => row.deckId === 'b')?.opponent).toEqual({
      games: 1,
      wins: 0,
      losses: 0,
      draws: 1,
      timeouts: 0,
      errors: 0,
    });
    const ambiguousFocalSeat = computeStandings([
      trial({
        seats: [{ deckId: 'focal' }, { deckId: 'focal' }, { deckId: 'a' }, { deckId: 'b' }],
        outcome: 'win',
        winnerSeat: 3,
        endReason: 'natural',
      }),
    ]);
    expect(ambiguousFocalSeat.find((row) => row.deckId === 'a')?.opponent).toMatchObject({
      games: 1,
      wins: 1,
      losses: 0,
    });
    expect(ambiguousFocalSeat.find((row) => row.deckId === 'b')?.opponent).toMatchObject({
      games: 1,
      wins: 0,
      losses: 1,
    });
    // Eras that recorded no end reason, and legacy flags without the
    // suspect clock marker, keep their established natural attribution.
    for (const provenance of [{}, { endReason: null }, { qualityFlags: 'legacy_pilot' }] as Array<
      Partial<StandingTrial>
    >) {
      const legacy = computeStandings([
        trial({ seats, outcome: 'win', winnerSeat: 2, ...provenance }),
      ]);
      expect(legacy.find((row) => row.deckId === 'a')?.opponent).toMatchObject({
        games: 2,
        wins: 1,
        losses: 1,
      });
      expect(legacy.find((row) => row.deckId === 'b')?.opponent).toMatchObject({
        games: 1,
        losses: 1,
      });
    }
  });

  it('keeps recorded censoring provenance out of natural outcomes (VAL-ACC-003)', () => {
    // A legacy clock-suspect "win" (near-cap duration flagged by the
    // effective derivation) is censoring, never a certified natural win.
    const suspect = computeStandings([
      trial({
        seats: FOUR_SEATS,
        outcome: 'win',
        winnerSeat: 1,
        scheduleVersion: null,
        qualityFlags: 'legacy_pilot,suspect_engine_clock',
      }),
    ]);
    expect(suspect.find((row) => row.deckId === 'focal')?.focal).toMatchObject({
      games: 1,
      wins: 0,
      losses: 0,
      timeouts: 1,
      errors: 0,
    });
    // A recorded watchdog end reason dominates a natural-looking outcome.
    const watchdogged = computeStandings([
      trial({
        seats: FOUR_SEATS,
        outcome: 'win',
        winnerSeat: 1,
        scheduleVersion: 'trial-balanced-24-v2',
        endReason: 'adapter_watchdog',
      }),
    ]);
    expect(watchdogged.find((row) => row.deckId === 'focal')?.focal).toMatchObject({
      games: 1,
      wins: 0,
      timeouts: 1,
    });
  });
});
