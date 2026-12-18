import { describe, expect, it } from 'vitest';
import { parseSimOutput } from './consoleParser.js';

/** Real output shapes recorded from Forge 2.0.16 during Phase 0 runs. */
const BANNER = [
  'Error handling registered!',
  '18:13:51 [INFO ] GuiBase: ##########################################',
  '18:13:51 [INFO ] GuiBase: APP: Forge v.2.0.16-SNAPSHOT-11.11',
  '18:13:51 [INFO ] GuiBase: Java: 21.0.9 (Amazon.com Inc.)',
].join('\n');

const DECISIVE_GAME = [
  'Game Outcome: Match Duration 0m : 11s',
  'Game Outcome: Turn 19',
  "Game Outcome: Ai(1)-Muad'Dib has lost because life total reached 0",
  'Game Outcome: Ai(2)-Big Butts has won because all opponents have lost',
  'Game Outcome: Ai(3)-Tameshi, Reality Architect has lost because life total reached 0',
  'Game Outcome: Ai(4)-Bumble Hug has lost because life total reached 0',
  "Match Result: Ai(1)-Muad'Dib: 0 Ai(2)-Big Butts: 1 Ai(3)-Tameshi, Reality Architect: 0 Ai(4)-Bumble Hug: 0 ",
  '',
  'Game Result: Game 1 ended in 11902 ms. Ai(2)-Big Butts has won!',
].join('\n');

const COMMANDER_DAMAGE_LOSS = [
  'Game Outcome: Match Duration 0m : 33s',
  'Game Outcome: Turn 28',
  'Game Outcome: Ai(1)-Muad-Dib has lost due to accumulation of 21 damage from generals',
  'Game Outcome: Ai(2)-Big Butts has lost because life total reached 0',
  'Game Outcome: Ai(3)-Tameshi, Reality Architect has lost because life total reached 0',
  'Game Outcome: Ai(4)-Bumble Hug has won because all opponents have lost',
  'Match Result: Ai(1)-Muad-Dib: 0 Ai(2)-Big Butts: 0 Ai(3)-Tameshi, Reality Architect: 0 Ai(4)-Bumble Hug: 1 ',
  '',
  'Game Result: Game 2 ended in 34574 ms. Ai(4)-Bumble Hug has won!',
].join('\n');

describe('parseSimOutput', () => {
  it('extracts the build string from the banner', () => {
    const parsed = parseSimOutput(BANNER);
    expect(parsed.engineBuild).toBe('2.0.16-SNAPSHOT-11.11');
    expect(parsed.games).toEqual([]);
  });

  it('records winner seat, turns, and duration for a decisive game', () => {
    const parsed = parseSimOutput(`${BANNER}\n${DECISIVE_GAME}`);
    expect(parsed.games).toHaveLength(1);
    const game = parsed.games[0];
    expect(game?.gameNumber).toBe(1);
    expect(game?.winnerSeat).toBe(2);
    expect(game?.winnerLabel).toBe('Big Butts');
    expect(game?.turns).toBe(19);
    // The precise duration comes from the completion line, not the rounded
    // outcome block (real recorded values: 11902 ms vs "0m : 11s").
    expect(game?.durationMs).toBe(11_902);
    expect(game?.seatLabels).toEqual([
      "Muad'Dib",
      'Big Butts',
      'Tameshi, Reality Architect',
      'Bumble Hug',
    ]);
    expect(parsed.unsupportedCards).toEqual([]);
    expect(parsed.incompleteBlocks).toBe(0);
  });

  it('handles non-life-total loss reasons generically', () => {
    const parsed = parseSimOutput(`${DECISIVE_GAME}\n\n${COMMANDER_DAMAGE_LOSS}`);
    expect(parsed.games).toHaveLength(2);
    const second = parsed.games[1];
    expect(second?.winnerSeat).toBe(4);
    expect(second?.turns).toBe(28);
    expect(second?.durationMs).toBe(34_574);
  });

  it('counts outcome blocks without a completion line as incomplete', () => {
    const truncated = `${BANNER}\n${DECISIVE_GAME}\n\nGame Outcome: Turn 5\n`;
    const parsed = parseSimOutput(truncated);
    expect(parsed.games).toHaveLength(1);
    expect(parsed.incompleteBlocks).toBe(1);
  });

  it('collects unsupported card warnings', () => {
    const parsed = parseSimOutput(
      `${BANNER}\nAn unsupported card was requested: "Totally Fake Card Name XXQ" from "M21". \n` +
        'An unsupported card was requested: "Mystery Card" from "[N.A.]". \n',
    );
    expect(parsed.unsupportedCards).toEqual([
      { name: 'Totally Fake Card Name XXQ', set: 'M21' },
      { name: 'Mystery Card', set: '[N.A.]' },
    ]);
  });

  it('accepts a draw-shaped completion line', () => {
    const parsed = parseSimOutput('Game Result: Game 1 ended in 5000 ms. The game is a draw.');
    expect(parsed.games[0]?.winnerSeat).toBeNull();
    expect(parsed.games[0]?.resultText).toContain('draw');
  });

  it('fails closed on completion lines it cannot classify', () => {
    expect(() =>
      parseSimOutput('Game Result: Game 1 ended in 5000 ms. Something happened.'),
    ).toThrow(/unclassifiable/);
  });

  it('parses an empty invocation (deep probe) with no games', () => {
    const parsed = parseSimOutput(`${BANNER}\n\tsim - stands for simulation mode\n`);
    expect(parsed.engineBuild).toBe('2.0.16-SNAPSHOT-11.11');
    expect(parsed.games).toEqual([]);
    expect(parsed.incompleteBlocks).toBe(0);
  });
});
