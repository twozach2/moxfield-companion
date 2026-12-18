import { internalError } from '@moxfield-companion/domain';

/**
 * One parsed game outcome from the engine's simulation output. Mirrors the
 * empirical output format verified against the pinned build (Phase 0):
 *
 *   Game Outcome: Match Duration 0m : 11s
 *   Game Outcome: Turn 19
 *   Game Outcome: Ai(1)-Muad'Dib has lost because life total reached 0
 *   Game Outcome: Ai(2)-Big Butts has won because all opponents have lost
 *   Game Result: Game 1 ended in 11902 ms. Ai(2)-Big Butts has won!
 */
export interface EngineGameRecord {
  /** Game number as printed by the engine (1-based). */
  gameNumber: number;
  /** Seat number (1-based) of the winning player, or null for a draw. */
  winnerSeat: number | null;
  /** Winner label as printed (e.g. "Big Butts"), or null for a draw. */
  winnerLabel: string | null;
  /** Player labels per seat index (seat 1 = index 0) observed in the block. */
  seatLabels: string[];
  turns: number | null;
  durationMs: number | null;
  /** Free-text outcome summary from the `Game Result` line. */
  resultText: string;
}

export interface ParsedSimOutput {
  engineBuild: string | null;
  games: EngineGameRecord[];
  /** Card requests the engine could not resolve (deck must be rejected). */
  unsupportedCards: Array<{ name: string; set: string }>;
  /** Number of outcome blocks that lacked a completion line (killed games). */
  incompleteBlocks: number;
}

const BANNER_PATTERN = /APP:\s*Forge v\.([^\s]+)/;
const OUTCOME_DURATION_PATTERN = /Game Outcome: Match Duration (\d+)m : (\d+)s/;
const OUTCOME_TURN_PATTERN = /Game Outcome: Turn (\d+)/;
const OUTCOME_SEAT_PATTERN = /^Game Outcome: Ai\((\d+)\)-(.+?) (has won|has lost) ?(.*)$/;
const RESULT_PATTERN = /^Game Result: Game (\d+) ended in (\d+) ms\. (.*)$/;
const UNSUPPORTED_PATTERN = /An unsupported card was requested: "([^"]+)"(?: from "([^"]*)")?/;

/**
 * Parse the quiet-mode simulation output of the pinned engine build.
 *
 * The parser fails closed on material it cannot classify: an outcome block
 * that ends without a `Game Result` completion line counts as incomplete
 * (killed or truncated), and a completion line whose tail is neither a win
 * nor a recognizable draw raises — silently inventing outcomes is the one
 * failure mode this project must never have.
 */
export function parseSimOutput(output: string): ParsedSimOutput {
  const lines = output.split('\n');
  const result: ParsedSimOutput = {
    engineBuild: null,
    games: [],
    unsupportedCards: [],
    incompleteBlocks: 0,
  };

  let turns: number | null = null;
  let durationMs: number | null = null;
  const seatLabels = new Map<number, string>();
  let blockOpen = false;

  const closeBlock = () => {
    if (!blockOpen) {
      return;
    }
    result.incompleteBlocks += 1;
    blockOpen = false;
    turns = null;
    durationMs = null;
    seatLabels.clear();
  };

  for (const line of lines) {
    const banner = BANNER_PATTERN.exec(line);
    if (banner) {
      result.engineBuild = banner[1] ?? null;
      continue;
    }
    const unsupported = UNSUPPORTED_PATTERN.exec(line);
    if (unsupported) {
      result.unsupportedCards.push({ name: unsupported[1] ?? '', set: unsupported[2] ?? '' });
      continue;
    }
    const durationMatch = OUTCOME_DURATION_PATTERN.exec(line);
    if (durationMatch) {
      durationMs = (Number(durationMatch[1]) * 60 + Number(durationMatch[2])) * 1000;
      blockOpen = true;
      continue;
    }
    const turnMatch = OUTCOME_TURN_PATTERN.exec(line);
    if (turnMatch) {
      turns = Number(turnMatch[1]);
      blockOpen = true;
      continue;
    }
    const seatMatch = OUTCOME_SEAT_PATTERN.exec(line);
    if (seatMatch) {
      const seat = Number(seatMatch[1]);
      const label = seatMatch[2] ?? '';
      seatLabels.set(seat, label);
      blockOpen = true;
      continue;
    }
    const resultMatch = RESULT_PATTERN.exec(line);
    if (resultMatch) {
      const gameNumber = Number(resultMatch[1]);
      const duration = Number(resultMatch[2]);
      const tail = resultMatch[3] ?? '';
      const winTail = /^Ai\((\d+)\)-(.+?) has won!$/.exec(tail);
      let winner: number | null = null;
      let label: string | null = null;
      if (winTail) {
        winner = Number(winTail[1]);
        label = winTail[2] ?? null;
      } else if (!/draw/i.test(tail)) {
        throw internalError(`unclassifiable engine game result line: "${line.trim()}"`);
      }
      result.games.push({
        gameNumber,
        winnerSeat: winner,
        winnerLabel: label,
        seatLabels: [...seatLabels.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
        turns,
        // The completion line carries the precise millisecond duration; the
        // outcome block only rounds to minutes and seconds.
        durationMs: duration ?? durationMs,
        resultText: tail,
      });
      blockOpen = false;
      turns = null;
      durationMs = null;
      seatLabels.clear();
    }
  }
  closeBlock();
  return result;
}
