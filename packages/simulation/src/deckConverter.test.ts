import { describe, expect, it } from 'vitest';
import { sanitizeDeckFileName, toForgeDeckContent, type ConverterSlot } from './deckConverter.js';

const commander: ConverterSlot = {
  board: 'commanders',
  quantity: 1,
  rawName: "Muad'Dib, Prophet Foretold",
  setCode: 'sld',
};

const mainboard: ConverterSlot[] = [
  { board: 'mainboard', quantity: 5, rawName: 'Island', setCode: 'dds' },
  { board: 'mainboard', quantity: 1, rawName: 'Sol Ring', setCode: null },
];

describe('toForgeDeckContent', () => {
  it('produces the verified Forge deck format with uppercase set codes', () => {
    const content = toForgeDeckContent("Muad'Dib", [commander, ...mainboard]);
    const lines = content.split('\n');
    expect(lines[0]).toBe('[metadata]');
    expect(lines[1]).toBe("Name=Muad'Dib");
    expect(lines[2]).toBe('[Commander]');
    expect(lines[3]).toBe("1 Muad'Dib, Prophet Foretold|SLD");
    expect(lines[4]).toBe('[Main]');
    expect(lines[5]).toBe('5 Island|DDS');
    expect(lines[6]).toBe('1 Sol Ring');
  });

  it('converts multi-face card names to the engine left-face convention', () => {
    const withFaces: ConverterSlot[] = [
      commander,
      { board: 'mainboard', quantity: 1, rawName: 'Fire // Ice', setCode: 'ody' },
      {
        board: 'mainboard',
        quantity: 1,
        rawName: 'Icetill Explorer // Icetill Frontier',
        setCode: 'dsc',
      },
    ];
    const content = toForgeDeckContent('Faces', withFaces);
    expect(content).toContain('1 Fire|ODY');
    expect(content).toContain('1 Icetill Explorer|DSC');
    expect(content).not.toContain('//');
  });

  it('rejects decks without a commander (Forge needs the section)', () => {
    expect(() => toForgeDeckContent('NoCommander', mainboard)).toThrow(/no commander/);
  });

  it('rejects sideboard and maybeboard slots instead of dropping them silently', () => {
    const withSideboard: ConverterSlot[] = [
      commander,
      ...mainboard,
      { board: 'sideboard', quantity: 1, rawName: 'Rest in Peace', setCode: 'c15' },
    ];
    expect(() => toForgeDeckContent('Side', withSideboard)).toThrow(/sideboard/);
  });

  it('rejects non-positive quantities', () => {
    expect(() => toForgeDeckContent('Zero', [{ ...commander, quantity: 0 }])).toThrow(/quantity/);
  });

  it('requires a deck name', () => {
    expect(() => toForgeDeckContent('   ', [commander])).toThrow(/name/);
  });
});

describe('sanitizeDeckFileName', () => {
  it('replaces anything but alphanumerics with single dashes', () => {
    expect(sanitizeDeckFileName("Muad'Dib")).toBe('Muad-Dib.dck');
    expect(sanitizeDeckFileName('Tameshi, Reality Architect')).toBe(
      'Tameshi-Reality-Architect.dck',
    );
    expect(sanitizeDeckFileName('!!!')).toBe('deck.dck');
  });
});
