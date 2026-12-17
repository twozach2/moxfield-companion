import { describe, expect, it } from 'vitest';
import type { NormalizedCardSlot } from '@moxfield-companion/domain';
import { diffRevisionSlots, printingLabel } from './compare.js';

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

describe('diffRevisionSlots', () => {
  it('reports no changes for identical revisions', () => {
    const deck = [slot(), slot({ rawName: 'Forest', quantity: 24 })];
    const diff = diffRevisionSlots(deck, deck);
    expect(diff.functional.added).toHaveLength(0);
    expect(diff.functional.removed).toHaveLength(0);
    expect(diff.functional.quantityChanged).toHaveLength(0);
    expect(diff.printingChanges).toHaveLength(0);
    expect(diff.summary).toEqual({ functionalChangeCount: 0, cosmeticChangeCount: 0 });
  });

  it('classifies additions and removals', () => {
    const before = [slot()];
    const after = [
      slot(),
      slot({ rawName: 'Beast Within', setCode: 'NMS', collectorNumber: '139' }),
    ];
    const diff = diffRevisionSlots(before, after);
    expect(diff.functional.added).toHaveLength(1);
    expect(diff.functional.added[0]).toMatchObject({ rawName: 'Beast Within', unresolved: true });
    expect(diff.functional.removed).toHaveLength(0);
    expect(diff.summary.functionalChangeCount).toBe(1);
  });

  it('reports quantity changes with board context', () => {
    const diff = diffRevisionSlots(
      [slot({ rawName: 'Forest', quantity: 10 })],
      [slot({ rawName: 'Forest', quantity: 9 })],
    );
    expect(diff.functional.quantityChanged).toHaveLength(1);
    expect(diff.functional.quantityChanged[0]).toMatchObject({
      before: 10,
      after: 9,
      board: 'mainboard',
    });
    expect(diff.summary.functionalChangeCount).toBe(1);
  });

  it('pairs a printing swap as a cosmetic change with the functional identity unchanged', () => {
    const before = [slot({ rawName: 'Ponder', setCode: 'STA', collectorNumber: '21' })];
    const after = [slot({ rawName: 'Ponder', setCode: 'DMU', collectorNumber: '68' })];
    const diff = diffRevisionSlots(before, after);
    expect(diff.functional.added).toHaveLength(0);
    expect(diff.functional.quantityChanged).toHaveLength(0);
    expect(diff.printingChanges).toHaveLength(1);
    expect(diff.printingChanges[0]).toMatchObject({
      rawName: 'Ponder',
      before: 'STA 21',
      after: 'DMU 68',
    });
    expect(diff.summary.cosmeticChangeCount).toBe(1);
  });

  it('pairs simultaneous printing swaps; single-copy removals are functional quantity changes', () => {
    // Swap: STA+DMU -> STA+LTR pairs DMU with LTR in a single cosmetic change.
    const swapped = diffRevisionSlots(
      [
        slot({ setCode: 'STA', collectorNumber: '21' }),
        slot({ setCode: 'DMU', collectorNumber: '68' }),
      ],
      [
        slot({ setCode: 'STA', collectorNumber: '21' }),
        slot({ setCode: 'LTR', collectorNumber: '99' }),
      ],
    );
    expect(swapped.printingChanges).toHaveLength(1);
    expect(swapped.printingChanges[0]).toMatchObject({ before: 'DMU 68', after: 'LTR 99' });
    expect(swapped.summary.cosmeticChangeCount).toBe(1);
    expect(swapped.summary.functionalChangeCount).toBe(0);

    // Dropping one printing copy reduces the total quantity: a functional
    // change, never a cosmetic one (quantities are authoritative).
    const reduced = diffRevisionSlots(
      [
        slot({ setCode: 'STA', collectorNumber: '21' }),
        slot({ setCode: 'DMU', collectorNumber: '68' }),
      ],
      [slot({ setCode: 'STA', collectorNumber: '21' })],
    );
    expect(reduced.printingChanges).toHaveLength(0);
    expect(reduced.functional.quantityChanged).toHaveLength(1);
    expect(reduced.functional.quantityChanged[0]).toMatchObject({
      before: 2,
      after: 1,
      printingBefore: null, // two printings on the "before" side; no single label
      printingAfter: 'STA 21',
    });
  });

  it('computes per-board totals and the main count separately (D06)', () => {
    const before = [slot(), slot({ rawName: 'Forest', quantity: 24 })];
    const after = [
      slot(),
      slot({ rawName: 'Forest', quantity: 23 }),
      slot({ rawName: 'Pongify', board: 'sideboard' }),
    ];
    const diff = diffRevisionSlots(before, after);
    expect(diff.mainCountBefore).toBe(25);
    expect(diff.mainCountAfter).toBe(24); // sideboard is not part of the main count
    expect(diff.totalsAfter).toContainEqual({ board: 'sideboard', distinct: 1, quantity: 1 });
  });

  it('formats printing labels deterministically', () => {
    expect(
      printingLabel({ setCode: 'STA', collectorNumber: '22', finish: 'foil', language: null }),
    ).toBe('STA 22 (foil)');
    expect(
      printingLabel({ setCode: null, collectorNumber: null, finish: 'unknown', language: null }),
    ).toBe('(unspecified printing)');
  });
});
