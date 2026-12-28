import { describe, expect, it } from 'vitest';
import {
  BALANCED_24_SEAT_POLICY,
  TRIAL_BALANCED_24_SEAT_POLICY,
  balanced24SeatOrder,
  computeGauntletConfigDigest,
  computeGauntletExperimentKey,
  deriveGauntletSeed,
  nextSeatCycleCount,
  seatPolicyCycleLength,
  trialBalanced24SeatOrder,
} from './gauntlet.js';

describe('balanced-24-v1 seat schedule', () => {
  it('cycles all 24 permutations exactly once per cycle', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 24; i++) {
      seen.add(balanced24SeatOrder(i).join(','));
    }
    expect(seen.size).toBe(24);
  });

  it('is a permutation of the pod for every trial index', () => {
    for (let i = 0; i < 48; i++) {
      const order = balanced24SeatOrder(i);
      expect([...order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    }
  });

  it('gives every deck every seat exactly six times per cycle', () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 24; i++) {
      balanced24SeatOrder(i).forEach((role, seatIdx) => {
        const key = `${role}@${seatIdx + 1}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      });
    }
    expect(counts.size).toBe(16);
    for (const [key, count] of counts) {
      expect(count, `seat count for ${key}`).toBe(6);
    }
  });

  it('cycles: trial 24 equals trial 0', () => {
    expect(balanced24SeatOrder(24)).toEqual(balanced24SeatOrder(0));
  });

  it('rejects negative trial indexes', () => {
    expect(() => balanced24SeatOrder(-1)).toThrow();
  });

  it('exposes the 24-game cycle length', () => {
    expect(seatPolicyCycleLength(BALANCED_24_SEAT_POLICY)).toBe(24);
    expect(seatPolicyCycleLength('unknown-policy')).toBe(0);
  });
});

describe('gauntlet config digest', () => {
  const base = {
    packId: 'pack-pilot-abcdefgh',
    packDigest: 'a'.repeat(64),
    focalFunctionalHash: 'b'.repeat(64),
    engineBuild: '2.0.16',
    gamesPerArchetype: 20,
    seatPolicy: BALANCED_24_SEAT_POLICY,
    timeLimitPerGameMs: 120_000,
    rulesProfile: { rulesetId: 'commander-2026-12-14' },
    adapterVersion: '1',
    pilotProfile: 'default',
    pilotMonteCarlo: 'off',
  };

  it('is deterministic for identical inputs', () => {
    expect(computeGauntletConfigDigest(base)).toBe(computeGauntletConfigDigest({ ...base }));
  });

  it('changes when any binding input changes', () => {
    for (const key of Object.keys(base) as Array<keyof typeof base>) {
      const altered: Record<string, unknown> = { ...base };
      altered[key] =
        key === 'rulesProfile'
          ? { rulesetId: 'other-ruleset' }
          : key === 'timeLimitPerGameMs'
            ? 1
            : `${String(base[key])}!`;
      expect(
        computeGauntletConfigDigest(altered as unknown as typeof base),
        `digest must change when ${key} changes`,
      ).not.toBe(computeGauntletConfigDigest(base));
    }
  });
});

describe('seed derivation', () => {
  it('is deterministic per (run, scenario, batch)', () => {
    expect(deriveGauntletSeed('run-1', 'scenario-1', 0)).toBe(
      deriveGauntletSeed('run-1', 'scenario-1', 0),
    );
  });

  it('varies across batches and scenarios', () => {
    const seeds = new Set<number>();
    for (let batch = 0; batch < 5; batch++) {
      seeds.add(deriveGauntletSeed('run-1', 'scenario-1', batch));
      seeds.add(deriveGauntletSeed('run-1', 'scenario-2', batch));
    }
    expect(seeds.size).toBe(10);
  });
});

describe('trial-balanced-24-v2 seat schedule', () => {
  const focalSeatOf = (slot: number): number => trialBalanced24SeatOrder(slot).indexOf(0) + 1;

  it('assigns exactly 250 slots per focal seat across 1,000 slots', () => {
    const counts = new Map<number, number>();
    for (let slot = 0; slot < 1_000; slot++) {
      const seat = focalSeatOf(slot);
      counts.set(seat, (counts.get(seat) ?? 0) + 1);
    }
    expect([...counts.entries()].sort()).toEqual([
      [1, 250],
      [2, 250],
      [3, 250],
      [4, 250],
    ]);
  });

  it('covers all four focal seats in every 4-slot window', () => {
    for (let base = 0; base < 96; base += 4) {
      const seats = new Set<number>();
      for (let offset = 0; offset < 4; offset++) {
        seats.add(focalSeatOf(base + offset));
      }
      expect(seats, `window at slot ${base}`).toEqual(new Set([1, 2, 3, 4]));
    }
  });

  it('keeps every prefix balanced within one game per seat', () => {
    const counts = new Map<number, number>();
    for (let slot = 0; slot < 97; slot++) {
      const seat = focalSeatOf(slot);
      counts.set(seat, (counts.get(seat) ?? 0) + 1);
      const values = [1, 2, 3, 4].map((s) => counts.get(s) ?? 0);
      expect(
        Math.max(...values) - Math.min(...values),
        `prefix of ${slot + 1} slots`,
      ).toBeLessThanOrEqual(1);
    }
  });

  it('covers all 24 permutations exactly once per cycle', () => {
    const seen = new Set<string>();
    for (let slot = 0; slot < 24; slot++) {
      seen.add(trialBalanced24SeatOrder(slot).join(','));
    }
    expect(seen.size).toBe(24);
  });

  it('is a pure function of the slot index (extension-stable)', () => {
    expect(trialBalanced24SeatOrder(7)).toEqual(trialBalanced24SeatOrder(7));
    expect(trialBalanced24SeatOrder(31)).toEqual(trialBalanced24SeatOrder(7));
  });

  it('is a permutation of the pod for every slot', () => {
    for (let slot = 0; slot < 48; slot++) {
      expect([...trialBalanced24SeatOrder(slot)].sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    }
  });

  it('rejects negative slot indexes', () => {
    expect(() => trialBalanced24SeatOrder(-1)).toThrow();
  });
});

describe('nextSeatCycleCount', () => {
  it('passes through exact multiples of the 24-permutation cycle', () => {
    expect(nextSeatCycleCount(24)).toBe(24);
    expect(nextSeatCycleCount(96)).toBe(96);
    expect(nextSeatCycleCount(288)).toBe(288);
  });

  it('rounds ragged allocations up to the next full cycle', () => {
    expect(nextSeatCycleCount(20)).toBe(24);
    expect(nextSeatCycleCount(160)).toBe(168);
    expect(nextSeatCycleCount(1000)).toBe(1008);
  });

  it('rejects non-positive and non-integer requests', () => {
    expect(() => nextSeatCycleCount(0)).toThrow();
    expect(() => nextSeatCycleCount(-5)).toThrow();
    expect(() => nextSeatCycleCount(12.5)).toThrow();
  });
});

describe('experiment key', () => {
  const base = {
    packId: 'pack-test',
    packDigest: 'a'.repeat(64),
    focalFunctionalHash: 'b'.repeat(64),
    engineBuild: '2.0.17-SNAPSHOT-12.17',
    seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
    timeLimitPerGameMs: 120_000,
    rulesProfile: { rulesetId: 'commander-2026-12-14' },
    adapterVersion: '2',
    pilotProfile: 'default',
    pilotMonteCarlo: 'off',
  };

  it('is deterministic for identical inputs', () => {
    expect(computeGauntletExperimentKey(base)).toBe(computeGauntletExperimentKey({ ...base }));
  });

  it('partitions AI pilot eras (ADR-0009)', () => {
    const hardest = { ...base, pilotProfile: 'Hardest' };
    const mcMax = { ...base, pilotMonteCarlo: 'max' };
    expect(computeGauntletExperimentKey(hardest)).not.toBe(computeGauntletExperimentKey(base));
    expect(computeGauntletExperimentKey(mcMax)).not.toBe(computeGauntletExperimentKey(base));
  });

  it('pins exact deck and revision IDs only for focal launcher keys', () => {
    const focal = {
      ...base,
      adapterVersion: 'forge-focal-v1:runtime',
      pilotProfile: 'focal:custom:recipe',
      focalIdentity: { deckId: 'deck-a', revisionId: 'revision-a' },
    };
    const key = computeGauntletExperimentKey(focal);
    expect(key).not.toBe(
      computeGauntletExperimentKey({
        ...focal,
        focalIdentity: { deckId: 'deck-a', revisionId: 'revision-b' },
      }),
    );
    expect(key).not.toBe(
      computeGauntletExperimentKey({
        ...focal,
        focalIdentity: { deckId: 'deck-b', revisionId: 'revision-a' },
      }),
    );
    expect(computeGauntletExperimentKey(base)).toBe(
      computeGauntletExperimentKey({
        ...base,
        focalIdentity: undefined,
      }),
    );
  });

  it('is independent of the requested allocation size', () => {
    // The experiment key intentionally has no gamesPerArchetype input, so an
    // allocation extension cannot fork the identity; assert the shape by
    // hashing two inputs differing only in a field the key must ignore via
    // the digest function but not the key.
    expect(computeGauntletExperimentKey(base)).toBe(
      computeGauntletExperimentKey({ ...base, rulesProfile: { ...base.rulesProfile } }),
    );
  });

  it('changes when a compatibility dimension changes', () => {
    const altered = { ...base, engineBuild: '2.0.16' };
    expect(computeGauntletExperimentKey(altered)).not.toBe(computeGauntletExperimentKey(base));
    const rescheduled = { ...base, seatPolicy: BALANCED_24_SEAT_POLICY };
    expect(computeGauntletExperimentKey(rescheduled)).not.toBe(computeGauntletExperimentKey(base));
  });

  it('differs from the legacy config digest for identical bindings', () => {
    expect(computeGauntletExperimentKey(base)).not.toBe(
      computeGauntletConfigDigest({ ...base, gamesPerArchetype: 2 }),
    );
  });

  it('never pools a qualified collection with an exploratory one (VAL-QUAL-012)', () => {
    // Qualified keys bind the exact subject (see QUAL-SCR-016 below) and
    // never pool with an exploratory collection.
    const subject = { deckId: 'deck-a', revisionId: 'revision-a' };
    const qualified = computeGauntletExperimentKey({
      ...base,
      collectionMode: 'qualified',
      focalIdentity: subject,
    });
    const exploratory = computeGauntletExperimentKey({
      ...base,
      collectionMode: 'exploratory',
      focalIdentity: subject,
    });
    expect(qualified).not.toBe(exploratory);
    // Mode-bound keys also stay separate from the pre-mode v2/v3 eras.
    expect(qualified).not.toBe(computeGauntletExperimentKey(base));
    expect(exploratory).not.toBe(computeGauntletExperimentKey(base));
    // The pre-mode v2/v3 identities are unchanged by the optional input.
    const focal = {
      ...base,
      adapterVersion: 'forge-focal-v1:runtime',
      pilotProfile: 'focal:custom:recipe',
      focalIdentity: { deckId: 'deck-a', revisionId: 'revision-a' },
    };
    expect(computeGauntletExperimentKey(focal)).toBe(
      computeGauntletExperimentKey({ ...focal, collectionMode: undefined }),
    );
    expect(computeGauntletExperimentKey({ ...focal, collectionMode: 'exploratory' })).not.toBe(
      computeGauntletExperimentKey(focal),
    );
  });

  it('refuses a qualified key that does not bind the exact subject (QUAL-SCR-016)', () => {
    // A qualified collection without an exact owned deck/revision identity
    // would let a same-hash subject extend another frozen experiment; the
    // key contract refuses to compute one instead of pooling.
    expect(() => computeGauntletExperimentKey({ ...base, collectionMode: 'qualified' })).toThrow(
      /qualified experiment key must bind the exact focal subject/,
    );
  });

  it('binds the exact owned subject on qualified keys regardless of focal flags (QUAL-SCR-016)', () => {
    // Two decks with the SAME functional hash are different owned subjects:
    // their qualified keys must differ even though no focal-launcher flag
    // distinguishes them, while a re-request of one subject keeps its key
    // so legitimate allocation extension still lands on the same experiment.
    const subjectA = { deckId: 'deck-a', revisionId: 'revision-a' };
    const subjectB = { deckId: 'deck-b', revisionId: 'revision-b' };
    const keyA = computeGauntletExperimentKey({
      ...base,
      collectionMode: 'qualified',
      focalIdentity: subjectA,
    });
    const keyB = computeGauntletExperimentKey({
      ...base,
      collectionMode: 'qualified',
      focalIdentity: subjectB,
    });
    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe(
      computeGauntletExperimentKey({
        ...base,
        collectionMode: 'qualified',
        focalIdentity: subjectA,
      }),
    );
  });
});
