import { describe, expect, it } from 'vitest';
import { computeDeckHashes, stableStringify, type DeckHashes } from './hashing.js';
import type { NormalizedCardSlot } from './types.js';

function slot(overrides: Partial<NormalizedCardSlot> = {}): NormalizedCardSlot {
  return {
    board: 'mainboard',
    quantity: 1,
    rawName: 'Sol Ring',
    canonicalName: null,
    oracleId: null,
    printingId: null,
    sourceCardId: null,
    setCode: null,
    collectorNumber: null,
    finish: 'unknown',
    language: null,
    tags: [],
    ...overrides,
  };
}

describe('stableStringify', () => {
  it('is independent of object key order', () => {
    expect(stableStringify({ a: 1, b: [2, { c: 3, d: 4 }] })).toBe(
      stableStringify({ b: [2, { d: 4, c: 3 }], a: 1 }),
    );
  });

  it('keeps array order significant', () => {
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]));
  });

  it('serializes scalars deterministically', () => {
    expect(stableStringify('x')).toBe('"x"');
    expect(stableStringify(null)).toBe('null');
  });
});

describe('computeDeckHashes', () => {
  it('is deterministic and order-independent', () => {
    const a: NormalizedCardSlot[] = [slot(), slot({ rawName: 'Forest', quantity: 24 })];
    const b: NormalizedCardSlot[] = [slot({ rawName: 'Forest', quantity: 24 }), slot()];
    const hashesA: DeckHashes = computeDeckHashes(a);
    expect(computeDeckHashes(b)).toEqual(hashesA);
  });

  it('treats a printing-only change as functionally identical (S02)', () => {
    const before = [slot({ setCode: 'STA', collectorNumber: '22' })];
    const after = [slot({ setCode: 'M3C', collectorNumber: '336' })];
    const beforeHashes = computeDeckHashes(before);
    const afterHashes = computeDeckHashes(after);
    expect(afterHashes.functionalHash).toBe(beforeHashes.functionalHash);
    expect(afterHashes.printingHash).not.toBe(beforeHashes.printingHash);
  });

  it('changes both hashes on quantity changes', () => {
    const before = [slot({ quantity: 1 })];
    const after = [slot({ quantity: 2 })];
    expect(computeDeckHashes(after).functionalHash).not.toBe(
      computeDeckHashes(before).functionalHash,
    );
    expect(computeDeckHashes(after).printingHash).not.toBe(computeDeckHashes(before).printingHash);
  });

  it('resolves unresolved identities by normalized name', () => {
    expect(computeDeckHashes([slot({ rawName: 'Sol  ring' })]).functionalHash).toBe(
      computeDeckHashes([slot({ rawName: 'Sol Ring' })]).functionalHash,
    );
    expect(computeDeckHashes([slot({ rawName: 'Sol Ring' })]).functionalHash).not.toBe(
      computeDeckHashes([slot({ rawName: 'Mox Pearl' })]).functionalHash,
    );
  });

  it('prefers oracle id over display name for resolved cards', () => {
    const renamed = slot({ rawName: 'A Completely Different Display Name', oracleId: 'oracle-1' });
    const original = slot({ rawName: 'Sol Ring', oracleId: 'oracle-1' });
    expect(computeDeckHashes([renamed]).functionalHash).toBe(
      computeDeckHashes([original]).functionalHash,
    );
  });

  it('separates boards in the hash input', () => {
    expect(computeDeckHashes([slot()]).functionalHash).not.toBe(
      computeDeckHashes([slot({ board: 'sideboard' })]).functionalHash,
    );
  });
});
