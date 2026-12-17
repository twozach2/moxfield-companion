import { describe, expect, it } from 'vitest';
import { nameKey } from './naming.js';

describe('nameKey', () => {
  it('case-folds and collapses whitespace', () => {
    expect(nameKey('  Sol   Ring ')).toBe('sol ring');
  });

  it('unifies typographic and plain apostrophes', () => {
    expect(nameKey('Oathkeeper\u2019s Blade')).toBe(nameKey("Oathkeeper's Blade"));
  });

  it('normalizes unicode forms (NFKC)', () => {
    expect(nameKey('\u2163')).toBe(nameKey('IV')); // Roman numeral forms
  });

  it('preserves punctuation and split-card faces', () => {
    expect(nameKey('Fire // Ice')).toBe('fire // ice');
    expect(nameKey("K'rrik, Son of Yawgmoth")).not.toBe(nameKey('Krrik, Son of Yawgmoth'));
  });
});
