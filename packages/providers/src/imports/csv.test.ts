import { describe, expect, it } from 'vitest';
import { AppError } from '@moxfield-companion/domain';
import { parseCsvDeck } from './csv.js';

describe('parseCsvDeck', () => {
  it('parses explicit quantity/name/board columns', () => {
    const content = [
      'quantity,name,board,set,collector_number,finish',
      '1,"Atraxa, Grand Unifier",commanders,ONE,196,nonfoil',
      '5,Forest,mainboard,,,',
      '1,Sol Ring,sideboard,C21,310,foil',
    ].join('\n');
    const result = parseCsvDeck(content);
    expect(result.slots).toHaveLength(3);
    expect(result.commanderNames).toEqual(['Atraxa, Grand Unifier']);
    expect(result.slots[0]).toMatchObject({
      board: 'commanders',
      rawName: 'Atraxa, Grand Unifier',
      setCode: 'ONE',
      collectorNumber: '196',
      finish: 'nonfoil',
    });
    expect(result.slots[1]).toMatchObject({ quantity: 5, board: 'mainboard', rawName: 'Forest' });
    expect(result.slots[2]).toMatchObject({ board: 'sideboard', finish: 'foil' });
    expect(result.warnings).toEqual([]);
  });

  it('defaults to mainboard with a warning when the board column is missing', () => {
    const result = parseCsvDeck('quantity,name\n1,Sol Ring\n');
    expect(result.hasBoardColumn).toBe(false);
    expect(result.slots[0]?.board).toBe('mainboard');
    expect(result.warnings.some((warning) => warning.message.includes('no "board" column'))).toBe(
      true,
    );
  });

  it('places unknown board values on "other" with a warning', () => {
    const result = parseCsvDeck('quantity,name,board\n1,Sol Ring,weirdboard\n');
    expect(result.slots[0]?.board).toBe('other');
    expect(result.warnings.some((warning) => warning.message.includes('unknown board'))).toBe(true);
  });

  it('warns (with row line numbers) on invalid rows instead of dropping silently', () => {
    const result = parseCsvDeck(
      'quantity,name,board\n1,Sol Ring,mainboard\nnotanumber,Bad Row,mainboard\n,Bad Row 2,mainboard\n',
    );
    expect(result.slots).toHaveLength(1);
    expect(result.warnings.map((warning) => warning.line)).toEqual([3, 4]);
  });

  it('throws invalid input when required columns are missing', () => {
    expect(() => parseCsvDeck('name,board\nSol Ring,mainboard\n')).toThrow(AppError);
  });

  it('parses quoted fields containing commas and escaped quotes', () => {
    const result = parseCsvDeck('quantity,name\n1,"Alice, the ""Pirate"" Mage"\n');
    expect(result.slots[0]?.rawName).toBe('Alice, the "Pirate" Mage');
  });
});
