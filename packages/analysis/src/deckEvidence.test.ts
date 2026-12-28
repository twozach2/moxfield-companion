import { describe, expect, it } from 'vitest';
import { computeDeckEvidence, type EvidenceTrial } from './deckEvidence.js';

function trial(
  overrides: Partial<EvidenceTrial> & { seats: EvidenceTrial['seats'] },
): EvidenceTrial {
  return {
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

describe('computeDeckEvidence', () => {
  it('partitions tallies by evidence class and compatibility key', () => {
    const evidence = computeDeckEvidence(
      'focal',
      [
        trial({
          seats: FOUR_SEATS,
          winnerSeat: 1,
          compatibilityKey: 'key-a',
          evidenceClass: 'certified',
        }),
        trial({
          seats: FOUR_SEATS,
          winnerSeat: 2,
          compatibilityKey: 'key-a',
          evidenceClass: 'certified',
        }),
        trial({ seats: FOUR_SEATS, winnerSeat: 1 }), // legacy
      ],
      [],
    );
    expect(evidence.tallies).toHaveLength(2);
    const certified = evidence.tallies.find((t) => t.evidenceClass === 'certified');
    expect(certified).toMatchObject({ wins: 1, losses: 1, compatibilityKey: 'key-a' });
    const legacy = evidence.tallies.find((t) => t.evidenceClass === null);
    expect(legacy).toMatchObject({ games: 1, wins: 1, compatibilityKey: null });
  });

  it('records the focal result against every opponent present, mirrors per seat', () => {
    const mirrorSeats = [
      { deckId: 'mirror' },
      { deckId: 'mirror' },
      { deckId: 'mirror' },
      { deckId: 'mirror' },
    ];
    const evidence = computeDeckEvidence(
      'focal',
      [
        // Focal beat the table: one win recorded vs each of the three others.
        trial({
          seats: FOUR_SEATS,
          winnerSeat: 1,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
        // Focal lost: a loss vs each opponent present.
        trial({
          seats: FOUR_SEATS,
          winnerSeat: 3,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
        // Timeout: evidence for nobody's matchup.
        trial({
          seats: FOUR_SEATS,
          outcome: 'timeout',
          winnerSeat: null,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
      ],
      [],
    );
    const vsAggro = evidence.matchups.filter((m) => m.opponentDeckId === 'aggro');
    expect(vsAggro).toHaveLength(1);
    // Three scheduled games vs each opponent: one win, one loss, one
    // timeout (the timeout is a scheduled slot with no resolved result).
    expect(vsAggro[0]).toMatchObject({ games: 3, wins: 1, losses: 1, timeouts: 1 });
    // The focal deck never appears in the mirror pod's own report.
    expect(evidence.matchups.some((m) => m.opponentDeckId === 'mirror')).toBe(false);
    // Duplicated opponents count per occupied seat: a pod with two mirror
    // seats gives the focal deck two games against that opponent id.
    const twinMirrorSeats = [
      { deckId: 'focal' },
      { deckId: 'mirror' },
      { deckId: 'mirror' },
      { deckId: 'combo' },
    ];
    const twinEvidence = computeDeckEvidence(
      'focal',
      [
        trial({
          seats: twinMirrorSeats,
          winnerSeat: 1,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
      ],
      [],
    );
    const mirrorMatchup = twinEvidence.matchups.find((m) => m.opponentDeckId === 'mirror');
    expect(mirrorMatchup).toMatchObject({ games: 2, wins: 2 });
    // A mirror deck's own evidence has no self-matchup, consistent with
    // standings (mirror copies are never opponent evidence for the deck).
    const mirrorEvidence = computeDeckEvidence(
      'mirror',
      [
        trial({
          seats: mirrorSeats,
          winnerSeat: 2,
          focalOutcome: 'loss',
          focalSeat: 1,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
      ],
      [],
    );
    expect(mirrorEvidence.matchups).toHaveLength(0);
    expect(mirrorEvidence.tallies[0]).toMatchObject({ games: 1, losses: 1 });
  });

  it('uses the recorded focal outcome for legacy rows without a seat', () => {
    const evidence = computeDeckEvidence(
      'focal',
      [trial({ seats: FOUR_SEATS, winnerSeat: 3, focalOutcome: 'win' })],
      [],
    );
    expect(evidence.tallies[0]).toMatchObject({ games: 1, wins: 1, losses: 0 });
  });

  it('separates matchup exposures for [A,A,B]: errors never increment losses', () => {
    // VAL-ACC-006 fixture: six trials against two A seats and one B seat —
    // one focal win, one natural focal loss, one draw, one timeout, one
    // recorded error and one raw-global-loss error (legacy error semantics).
    const pod = [{ deckId: 'focal' }, { deckId: 'A' }, { deckId: 'A' }, { deckId: 'B' }];
    const base = { seats: pod, focalSeat: 1, compatibilityKey: 'k', evidenceClass: 'certified' };
    const evidence = computeDeckEvidence(
      'focal',
      [
        trial({ ...base, outcome: 'win', winnerSeat: 1 }), // focal win
        trial({ ...base, outcome: 'win', winnerSeat: 2 }), // natural focal loss
        trial({ ...base, outcome: 'draw', winnerSeat: null }),
        trial({ ...base, outcome: 'timeout', winnerSeat: null }),
        trial({ ...base, outcome: 'error', winnerSeat: null }),
        trial({ ...base, outcome: 'loss', winnerSeat: 2 }), // raw global loss = error
      ],
      [],
    );
    expect(evidence.tallies[0]).toMatchObject({
      games: 6,
      wins: 1,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 2,
    });
    // Every occupied opponent seat is one exposure: A is exposed twice per
    // trial (twelve total), B once per trial (six total). Repeated
    // opponents are distinct exposure units, not one merged game.
    const vsA = evidence.matchups.find((m) => m.opponentDeckId === 'A');
    const vsB = evidence.matchups.find((m) => m.opponentDeckId === 'B');
    expect(vsA).toMatchObject({
      games: 12,
      wins: 2,
      losses: 2,
      draws: 2,
      timeouts: 2,
      errors: 4,
    });
    expect(vsB).toMatchObject({
      games: 6,
      wins: 1,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 2,
    });
  });

  it('keeps unprovable focal provenance out of matchup losses', () => {
    const evidence = computeDeckEvidence(
      'focal',
      [
        // Global win with no winner seat and no recorded focal outcome.
        trial({ seats: FOUR_SEATS, outcome: 'win', winnerSeat: null }),
      ],
      [],
    );
    expect(evidence.tallies[0]).toMatchObject({ games: 1, wins: 0, losses: 0, errors: 1 });
    const vsAggro = evidence.matchups.find((m) => m.opponentDeckId === 'aggro');
    expect(vsAggro).toMatchObject({ games: 1, wins: 0, losses: 0, errors: 1 });
  });

  it('surfaces remaining work and compatibility flags per experiment', () => {
    const evidence = computeDeckEvidence(
      'focal',
      [],
      [
        {
          experimentId: 'exp-1',
          experimentKey: 'key-1',
          status: 'active',
          priority: 2,
          targetGamesPerArchetype: 100,
          packId: 'pack-core',
          engineBuild: '2.0.17-SNAPSHOT-12.17',
          seatPolicy: 'trial-balanced-24-v2',
          timeLimitPerGameMs: 120000,
          adapterVersion: '1',
          rulesProfile: { rulesetId: 'commander-2026-12-14', rulesetStatus: 'draft' },
          slotsPending: 103,
          slotsLeased: 0,
          slotsResolved: 497,
          slotsFailed: 0,
        },
      ],
    );
    expect(evidence.experiments).toHaveLength(1);
    const experiment = evidence.experiments[0];
    expect(experiment).toMatchObject({
      slotsPending: 103,
      slotsResolved: 497,
      rulesetId: 'commander-2026-12-14',
      rulesetStatus: 'draft',
    });
  });
});
