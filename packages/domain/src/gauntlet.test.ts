import { describe, expect, it } from 'vitest';
import {
  BALANCED_24_SEAT_POLICY,
  balanced24SeatOrder,
  computeGauntletConfigDigest,
  deriveGauntletSeed,
  seatPolicyCycleLength,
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
