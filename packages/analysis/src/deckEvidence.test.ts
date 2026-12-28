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
          packDigest: 'd'.repeat(64),
          focalRevisionId: 'rev-tested',
          focalFunctionalHash: 'e'.repeat(64),
          engineBuild: '2.0.17-SNAPSHOT-12.17',
          seatPolicy: 'trial-balanced-24-v2',
          timeLimitPerGameMs: 120000,
          adapterVersion: '1',
          pilotProfile: 'default',
          pilotMc: 'off',
          collectionMode: 'exploratory',
          rulesProfile: { rulesetId: 'commander-2026-12-14', rulesetStatus: 'draft' },
          slotsPending: 103,
          slotsLeased: 0,
          slotsResolved: 497,
          slotsFailed: 0,
          coverage: null,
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
      focalRevisionId: 'rev-tested',
      coverage: null,
    });
  });

  it('separates legacy null-key rows by their known provenance', () => {
    // VAL-ACC-007: rows recorded before compatibility keys existed carry
    // their tested pack/revision/runtime identity; differing provenance
    // never silently pools into one legacy bucket.
    const legacyA = {
      seats: FOUR_SEATS,
      compatibilityKey: null,
      evidenceClass: null,
      packId: 'pack-one',
      focalRevisionId: 'rev-1',
      focalFunctionalHash: 'h1',
      engineBuild: 'engine-1',
    };
    const legacyB = {
      ...legacyA,
      packId: 'pack-two',
      focalRevisionId: 'rev-2',
      focalFunctionalHash: 'h2',
      engineBuild: 'engine-2',
    };
    const evidence = computeDeckEvidence(
      'focal',
      [
        trial({ ...legacyA, winnerSeat: 1 }),
        trial({ ...legacyA, winnerSeat: 1 }),
        trial({ ...legacyB, winnerSeat: 2 }),
      ],
      [],
    );
    expect(evidence.tallies).toHaveLength(2);
    const partitionA = evidence.tallies.find((t) => t.packId === 'pack-one');
    const partitionB = evidence.tallies.find((t) => t.packId === 'pack-two');
    expect(partitionA).toMatchObject({ games: 2, wins: 2, focalRevisionId: 'rev-1' });
    expect(partitionB).toMatchObject({ games: 1, losses: 1, focalRevisionId: 'rev-2' });
  });

  it('never pools unknown provenance with known provenance', () => {
    // Unknown identity is not a wildcard: a legacy row with an unrecorded
    // revision stays its own partition even beside a row that shares every
    // other provenance field.
    const known = {
      seats: FOUR_SEATS,
      compatibilityKey: null,
      evidenceClass: null,
      packId: 'pack-one',
      focalRevisionId: 'rev-1',
      focalFunctionalHash: 'h1',
      engineBuild: 'engine-1',
    };
    const evidence = computeDeckEvidence(
      'focal',
      [
        trial({ ...known, winnerSeat: 1 }),
        trial({ ...known, focalRevisionId: null, winnerSeat: 2 }),
      ],
      [],
    );
    expect(evidence.tallies).toHaveLength(2);
    expect(evidence.tallies.find((t) => t.focalRevisionId === 'rev-1')).toMatchObject({ wins: 1 });
    expect(evidence.tallies.find((t) => t.focalRevisionId === null)).toMatchObject({ losses: 1 });
  });

  it('keeps the exact-revision fence: same hash, cosmetic revision, different key', () => {
    // The focal-v3 key binds the exact revision, so a cosmetic revision
    // (identical functional hash) lands in its own partition.
    const base = {
      seats: FOUR_SEATS,
      evidenceClass: 'certified',
      packId: 'pack-one',
      focalFunctionalHash: 'same-hash',
      engineBuild: 'engine-1',
    };
    const evidence = computeDeckEvidence(
      'focal',
      [
        trial({
          ...base,
          compatibilityKey: 'v3-key-rev-1',
          focalRevisionId: 'rev-1',
          winnerSeat: 1,
        }),
        trial({
          ...base,
          compatibilityKey: 'v3-key-rev-2',
          focalRevisionId: 'rev-2',
          winnerSeat: 2,
        }),
      ],
      [],
    );
    expect(evidence.tallies).toHaveLength(2);
    expect(evidence.tallies.map((t) => t.focalRevisionId).sort()).toEqual(['rev-1', 'rev-2']);
  });

  it('reports natural denominators and leaves allocation bounds explicitly unavailable', () => {
    const evidence = computeDeckEvidence(
      'focal',
      [
        trial({
          seats: FOUR_SEATS,
          winnerSeat: 1,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
        trial({
          seats: FOUR_SEATS,
          winnerSeat: 2,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
        trial({
          seats: FOUR_SEATS,
          outcome: 'draw',
          winnerSeat: null,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
        trial({
          seats: FOUR_SEATS,
          outcome: 'error',
          winnerSeat: null,
          compatibilityKey: 'k',
          evidenceClass: 'certified',
        }),
      ],
      [],
    );
    expect(evidence.tallies[0]).toMatchObject({
      games: 4,
      wins: 1,
      losses: 1,
      draws: 1,
      naturalCompletions: 3,
      observedWinRate: 1 / 3,
      // Pooled trial tallies never manufacture a planned N: bounds stay
      // unavailable and live per durable experiment instead.
      plannedAllocation: null,
      missingOutcomeBounds: null,
      unit: 'focal-trials',
    });
    const empty = computeDeckEvidence(
      'focal',
      [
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
    expect(empty.tallies[0]).toMatchObject({
      naturalCompletions: 0,
      observedWinRate: null,
    });
  });

  it('partitions matchups by provenance alongside tallies', () => {
    const legacy = {
      seats: FOUR_SEATS,
      compatibilityKey: null,
      evidenceClass: null,
      packId: 'pack-one',
      focalRevisionId: 'rev-1',
      focalFunctionalHash: 'h1',
      engineBuild: 'engine-1',
    };
    const evidence = computeDeckEvidence(
      'focal',
      [
        trial({ ...legacy, winnerSeat: 1 }),
        trial({
          ...legacy,
          packId: 'pack-two',
          focalRevisionId: 'rev-2',
          focalFunctionalHash: 'h2',
          engineBuild: 'engine-2',
          winnerSeat: 2,
        }),
      ],
      [],
    );
    const vsAggro = evidence.matchups.filter((m) => m.opponentDeckId === 'aggro');
    expect(vsAggro).toHaveLength(2);
    expect(vsAggro.find((m) => m.packId === 'pack-one')).toMatchObject({ games: 1, wins: 1 });
    expect(vsAggro.find((m) => m.packId === 'pack-two')).toMatchObject({ games: 1, losses: 1 });
  });
});
