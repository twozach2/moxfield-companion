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
