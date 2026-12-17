import { describe, expect, it } from 'vitest';
import { parseTextDeck } from './text.js';

describe('parseTextDeck', () => {
  it('parses sections, quantities and commanders', () => {
    const result = parseTextDeck(
      [
        'Commander',
        '',
        '1 Atraxa, Grand Unifier (ONE) 196',
        '',
        'Deck',
        '',
        '1 Sol Ring',
        '5 Forest',
        '',
      ].join('\n'),
    );
    expect(result.hasCommanderSection).toBe(true);
    expect(result.commanderNames).toEqual(['Atraxa, Grand Unifier']);
    expect(result.slots).toHaveLength(3);
    expect(result.slots[0]).toMatchObject({
      board: 'commanders',
      quantity: 1,
      rawName: 'Atraxa, Grand Unifier',
      setCode: 'ONE',
      collectorNumber: '196',
    });
    expect(result.slots[1]).toMatchObject({
      board: 'mainboard',
      rawName: 'Sol Ring',
      setCode: null,
    });
    expect(result.slots[2]).toMatchObject({ board: 'mainboard', quantity: 5, rawName: 'Forest' });
    expect(result.warnings).toEqual([]);
  });

  it('accepts the "1x Name" quantity form', () => {
    const result = parseTextDeck('Deck\n1x Arcane Signet (MH2) 317\n');
    expect(result.slots[0]).toMatchObject({
      quantity: 1,
      rawName: 'Arcane Signet',
      setCode: 'MH2',
      collectorNumber: '317',
    });
  });

  it('extracts foil markers and reports unknown markers', () => {
    const result = parseTextDeck(
      'Deck\n1 Sol Ring (C21) 310 *F*\n1 Skirk Prospector (DOM) 124 *U*\n',
    );
    expect(result.slots[0]?.finish).toBe('foil');
    expect(result.slots[1]?.finish).toBe('unknown');
    expect(result.slots[1]?.tags).toEqual(['marker:*U*']);
    expect(
      result.warnings.some((warning) => warning.message.includes('unknown finish marker "*U*"')),
    ).toBe(true);
  });

  it('warns with line numbers on malformed lines and never drops silently', () => {
    const result = parseTextDeck('Deck\n1 Sol Ring\n2\n1x\n1 Goblin Matron\n');
    expect(result.warnings.map((warning) => warning.line)).toEqual([3, 4]);
    expect(result.slots).toHaveLength(2); // Sol Ring and Goblin Matron parsed
    expect(result.warnings.every((warning) => warning.message.length > 0)).toBe(true);
  });

  it('assumes mainboard for cards before any header and warns once', () => {
    const result = parseTextDeck('1 Orphan Card\nDeck\n1 Sol Ring\n');
    expect(result.usedDefaultBoard).toBe(true);
    expect(result.slots[0]?.board).toBe('mainboard');
    expect(
      result.warnings.some(
        (warning) => warning.line === null && warning.message.includes('assumed mainboard'),
      ),
    ).toBe(true);
  });

  it('skips comments and blank lines silently', () => {
    const result = parseTextDeck('# a comment\nDeck\n\n1 Sol Ring\n');
    expect(result.warnings).toEqual([]);
    expect(result.slots).toHaveLength(1);
  });

  it('preserves split-card names and punctuation', () => {
    const result = parseTextDeck("Deck\n1 Emeria's Call // Emeria, Shattered Skyclaw (ZNR) 12\n");
    expect(result.slots[0]?.rawName).toBe("Emeria's Call // Emeria, Shattered Skyclaw");
  });

  it('handles markdown-bold section headers', () => {
    const result = parseTextDeck('**Commander**\n1 Atraxa\n**Deck**\n1 Sol Ring\n');
    expect(result.commanderNames).toEqual(['Atraxa']);
    expect(result.slots[1]?.board).toBe('mainboard');
  });

  it('keeps unrecognized parenthetical text in the name with a warning', () => {
    const result = parseTextDeck('Deck\n1 Weird Card (Showcase) X\n');
    expect(result.slots[0]?.rawName).toContain('(Showcase)');
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});
