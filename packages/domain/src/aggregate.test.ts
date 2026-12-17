import { describe, expect, it } from 'vitest';
import { aggregateSlots } from './aggregate.js';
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
    setCode: 'C21',
    collectorNumber: '310',
    finish: 'unknown',
    language: null,
    tags: [],
    ...overrides,
  };
}

describe('aggregateSlots', () => {
  it('sums quantities of identical printing identities (quantity aggregation)', () => {
    const merged = aggregateSlots([slot(), slot({ quantity: 1 })]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.quantity).toBe(2);
  });

  it('keeps distinct printings separate (alternate printings stay distinct)', () => {
    const merged = aggregateSlots([
      slot({ setCode: 'LCI', collectorNumber: '200' }),
      slot({ setCode: 'LCI', collectorNumber: '389' }),
    ]);
    expect(merged).toHaveLength(2);
  });

  it('never merges across boards', () => {
    const merged = aggregateSlots([slot(), slot({ board: 'sideboard' })]);
    expect(merged).toHaveLength(2);
  });

  it('unions and sorts tags when merging', () => {
    const merged = aggregateSlots([slot({ tags: ['b-tag', 'a-tag'] }), slot({ tags: ['c-tag'] })]);
    expect(merged[0]?.tags).toEqual(['a-tag', 'b-tag', 'c-tag']);
  });
});
