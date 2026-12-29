import { describe, expect, it } from 'vitest';
import { countDeckMatchingRecipes, parsePilotRecipes } from './pilotRecipes.js';

/**
 * QUAL-SCR-014 pre-enqueue custom-binding validation: the TS-side parser
 * and focal-applicability check mirror the strict `ManaLoopRecipe.loadFile`
 * rules and the `selectPlans` deck filters the Java launcher applies, so a
 * garbage or focal-unmatched recipe TSV is refused at enqueue time instead
 * of materializing slots whose rejection waits for Java worker startup.
 */

const line = (...fields: string[]): string => fields.join('\t');

describe('parsePilotRecipes mirrors the strict ManaLoopRecipe.loadFile syntax', () => {
  it('parses every supported row kind, supports and the strategy flag', () => {
    const recipes = parsePilotRecipes(
      [
        '# a comment',
        '',
        '@strategy\tstock-first',
        line('mana-1', 'Basalt Monolith', 'Kinnan, Bandit Prodigy', 'Walking Ballista'),
        line('mana-2', 'Sol Ring', 'Kinnan', 'Walking Ballista', 'Basalt Monolith'),
        line('@recast', 'recast-1', 'Island', 'Goblin', 'Mountain'),
        line('@recast-damage', 'recast-d1', 'A', 'B', 'C', 'D'),
        line('@life-recast', 'life-1', 'A', 'B', 'C'),
        line('@persist-mill', 'pm-1', 'Creature', 'Outlet', 'Support'),
        line('@persist-mill-tutors', 'pmt-1', 'Creature', 'Outlet', 'Support'),
        line('@persist-damage', 'pd-1', 'Creature', 'Outlet', 'Support'),
        line('@sac-drain', 'sd-1', 'A', 'B', 'C'),
        line('@life-feedback', 'nf-1', 'A', 'B'),
        line('@flicker-mana', 'nf5-1', 'A', 'B', 'C'),
      ].join('\n') + '\n',
    );
    expect(recipes.stockFirst).toBe(true);
    expect(recipes.mana.map((recipe) => recipe.id)).toEqual(['mana-1', 'mana-2']);
    expect(recipes.mana[1]?.supports).toEqual(['Basalt Monolith']);
    expect(recipes.top).toHaveLength(3);
    expect(recipes.persist).toHaveLength(3);
    expect(recipes.sacDrain).toHaveLength(1);
    expect(recipes.nativePayoffs).toHaveLength(2);
  });

  it('parses CRLF and UTF-8 content exactly as the Java reader sees it', () => {
    const recipes = parsePilotRecipes(
      `m-1\tThassa's Oracle\tDemonic Consultation\tTolaria West\r\n`,
    );
    expect(recipes.mana).toHaveLength(1);
    expect(recipes.mana[0]?.payoff).toBe('Tolaria West');
  });

  it('rejects an empty recipe population, including a strategy-only file', () => {
    expect(() => parsePilotRecipes('')).toThrow(/Pilot recipe file is empty/);
    expect(() => parsePilotRecipes('# only a comment\n')).toThrow(/Pilot recipe file is empty/);
    expect(() => parsePilotRecipes('@strategy\tstock-first\n')).toThrow(
      /Pilot recipe file is empty/,
    );
  });

  it('rejects invalid strategy rows and duplicates', () => {
    expect(() => parsePilotRecipes('@strategy\trecast\n')).toThrow(/Invalid strategy at line 1/);
    expect(() => parsePilotRecipes('@strategy\tstock-first\textra\n')).toThrow(
      /Invalid strategy at line 1/,
    );
    expect(() => parsePilotRecipes('@strategy\tstock-first\n@strategy\tstock-first\n')).toThrow(
      /Invalid strategy at line 2/,
    );
  });

  it('rejects more than the maximum recipe count', () => {
    const rows = Array.from({ length: 17 }, (_, index) =>
      line(`m-${String(index)}`, 'A', 'B', 'C'),
    );
    expect(() => parsePilotRecipes(rows.join('\n') + '\n')).toThrow(/Too many pilot recipes/);
    expect(parsePilotRecipes(rows.slice(0, 16).join('\n') + '\n').mana).toHaveLength(16);
  });

  it('rejects malformed mana rows with the Java messages', () => {
    expect(() => parsePilotRecipes(line('m-1', 'A', 'B') + '\n')).toThrow(
      /Invalid mana recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', 'A', 'B', 'C', 'D', 'E') + '\n')).toThrow(
      /Invalid mana recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', 'A', 'B', 'A') + '\n')).toThrow(
      /Invalid mana recipe at line 1/,
    );
    // Duplicate recipe ids collide.
    expect(() =>
      parsePilotRecipes(line('m-1', 'A', 'B', 'C') + '\n' + line('m-1', 'A', 'B', 'D') + '\n'),
    ).toThrow(/Invalid mana recipe at line 2/);
    // The id regex rejects punctuation outside the reviewed alphabet.
    expect(() => parsePilotRecipes(line('m 1!', 'A', 'B', 'C') + '\n')).toThrow(
      /Invalid mana recipe at line 1/,
    );
  });

  it('rejects malformed mana supports with the Java messages', () => {
    expect(() => parsePilotRecipes(line('m-1', 'A', 'B', 'C', 'A') + '\n')).toThrow(
      /Invalid mana recipe support at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', 'A', 'B', 'C', 'C') + '\n')).toThrow(
      /Invalid mana recipe support at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', 'A', 'B', 'C', 'S;S') + '\n')).toThrow(
      /Invalid mana recipe support at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', 'A', 'B', 'C', 'S1;S2;S3;S4;S5') + '\n')).toThrow(
      /Invalid mana recipe support at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', 'A', 'B', 'C', ' ') + '\n')).toThrow(
      /Invalid mana recipe support at line 1/,
    );
  });

  it('rejects malformed tagged rows with their tag in the message', () => {
    expect(() => parsePilotRecipes(line('@recast', 'r-1', 'A', 'B') + '\n')).toThrow(
      /Invalid @recast recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('@recast-damage', 'r-1', 'A', 'B', 'C') + '\n')).toThrow(
      /Invalid @recast-damage recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('@sac-drain', 'r-1', 'A', 'B', 'A') + '\n')).toThrow(
      /Invalid @sac-drain recipe at line 1/,
    );
    expect(() =>
      parsePilotRecipes(line('@persist-mill', 'r-1', 'A', 'B', 'C', 'D') + '\n'),
    ).toThrow(/Invalid @persist-mill recipe at line 1/);
  });

  it('rejects malformed native-payoff rows with their tag in the message', () => {
    expect(() => parsePilotRecipes(line('@life-feedback', 'n-1', 'A') + '\n')).toThrow(
      /Invalid @life-feedback recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('@flicker-mana', 'n-1', 'A', 'B') + '\n')).toThrow(
      /Invalid @flicker-mana recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('@treasure-win', 'n-1', 'A', 'B', 'A') + '\n')).toThrow(
      /Invalid @treasure-win recipe at line 1/,
    );
  });

  it('rejects card names carrying control characters, padding or excess length', () => {
    expect(() => parsePilotRecipes(line('m-1', 'A\u0007', 'B', 'C') + '\n')).toThrow(
      /Invalid mana recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', ' A', 'B', 'C') + '\n')).toThrow(
      /Invalid mana recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', 'A'.repeat(161), 'B', 'C') + '\n')).toThrow(
      /Invalid mana recipe at line 1/,
    );
    expect(() => parsePilotRecipes(line('m-1', 'A'.repeat(160), 'B', 'C') + '\n')).not.toThrow();
  });
});

describe('focal applicability mirrors the selectPlans deck filters', () => {
  const deck = {
    mainboard: new Set(['Basalt Monolith', 'Kinnan', 'Walking Ballista', 'Island', 'Creature']),
    commanders: new Set(['Commander Support']),
  };

  const file = (rows: string[]): ReturnType<typeof parsePilotRecipes> =>
    parsePilotRecipes(rows.join('\n') + '\n');

  it('counts rows whose pieces sit on the right boards', () => {
    // Mana: producer/untapper/payoff in main; supports may sit on commanders.
    expect(
      countDeckMatchingRecipes(
        file([line('m-1', 'Basalt Monolith', 'Kinnan', 'Walking Ballista', 'Commander Support')]),
        deck,
      ),
    ).toBe(1);
    // A support on neither board leaves the row unmatched.
    expect(
      countDeckMatchingRecipes(
        file([line('m-1', 'Basalt Monolith', 'Kinnan', 'Walking Ballista', 'Absent')]),
        deck,
      ),
    ).toBe(0);
    // A payoff in the commander zone is not a mainboard piece.
    expect(
      countDeckMatchingRecipes(
        file([line('m-1', 'Basalt Monolith', 'Kinnan', 'Commander Support')]),
        deck,
      ),
    ).toBe(0);
  });

  it('counts tagged rows only when every piece is on the mainboard', () => {
    expect(
      countDeckMatchingRecipes(
        file([line('@recast', 'r-1', 'Island', 'Kinnan', 'Creature')]),
        deck,
      ),
    ).toBe(1);
    expect(
      countDeckMatchingRecipes(
        file([line('@recast', 'r-1', 'Island', 'Kinnan', 'Commander Support')]),
        deck,
      ),
    ).toBe(0);
    // Persist allows its support on the commander board.
    expect(
      countDeckMatchingRecipes(
        file([line('@persist-mill', 'p-1', 'Creature', 'Island', 'Commander Support')]),
        deck,
      ),
    ).toBe(1);
    expect(
      countDeckMatchingRecipes(
        file([line('@persist-mill', 'p-1', 'Creature', 'Island', 'Absent')]),
        deck,
      ),
    ).toBe(0);
    expect(
      countDeckMatchingRecipes(
        file([line('@sac-drain', 's-1', 'Creature', 'Island', 'Kinnan')]),
        deck,
      ),
    ).toBe(1);
  });

  it('applies the per-mode native piece-board rules', () => {
    // Default native rows need every piece on the mainboard.
    expect(
      countDeckMatchingRecipes(file([line('@life-feedback', 'n-1', 'Island', 'Kinnan')]), deck),
    ).toBe(1);
    expect(
      countDeckMatchingRecipes(
        file([line('@life-feedback', 'n-1', 'Commander Support', 'Kinnan')]),
        deck,
      ),
    ).toBe(0);
    // Commander-tolerant modes take the first piece from either board and
    // the rest from the mainboard.
    expect(
      countDeckMatchingRecipes(
        file([line('@upkeep-recur', 'n-1', 'Commander Support', 'Island')]),
        deck,
      ),
    ).toBe(1);
    expect(
      countDeckMatchingRecipes(
        file([line('@upkeep-recur', 'n-1', 'Island', 'Commander Support')]),
        deck,
      ),
    ).toBe(0);
    // CLONE_DAMAGE needs its third piece mainboard and the first two anywhere.
    expect(
      countDeckMatchingRecipes(
        file([line('@clone-damage', 'n-1', 'Commander Support', 'Kinnan', 'Island')]),
        deck,
      ),
    ).toBe(1);
    expect(
      countDeckMatchingRecipes(
        file([line('@clone-damage', 'n-1', 'Commander Support', 'Kinnan', 'Absent')]),
        deck,
      ),
    ).toBe(0);
  });

  it('counts mixed files only by their matching rows', () => {
    const recipes = file([
      line('m-1', 'Absent Producer', 'Kinnan', 'Walking Ballista'),
      line('@recast', 'r-1', 'Island', 'Kinnan', 'Creature'),
      line('@life-feedback', 'n-1', 'Commander Support', 'Absent'),
    ]);
    expect(countDeckMatchingRecipes(recipes, deck)).toBe(1);
  });
});
