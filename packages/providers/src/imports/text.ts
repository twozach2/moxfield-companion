import type { Board, Finish, NormalizedCardSlot } from '@moxfield-companion/domain';
import type { ImportWarning } from '@moxfield-companion/contracts';

export interface TextDeckParseResult {
  slots: NormalizedCardSlot[];
  /** Raw commander names listed under a commander section header. */
  commanderNames: string[];
  warnings: ImportWarning[];
  hasCommanderSection: boolean;
  /** True when cards appeared before any section header (assumed mainboard). */
  usedDefaultBoard: boolean;
}

const SECTION_ALIASES: Record<string, Board> = {
  commander: 'commanders',
  commanders: 'commanders',
  deck: 'mainboard',
  mainboard: 'mainboard',
  sideboard: 'sideboard',
  maybeboard: 'maybeboard',
  'maybe board': 'maybeboard',
  companions: 'companions',
  companion: 'companions',
  other: 'other',
};

const FINISH_MARKERS: Record<string, Finish> = { F: 'foil', E: 'etched' };

/** "1 Sol Ring", "1x Sol Ring", "10 Snow-Covered Island". */
const CARD_LINE = /^(\d+)\s*x?\s+(.+)$/i;

/** Trailing "(SET) COLLECTOR" edition annotation. */
const ANNOTATION = /\s*\(([^()]+)\)\s*([A-Za-z0-9][A-Za-z0-9.+-]*)\s*$/;

function truncate(text: string): string {
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

function stripFinishMarkers(
  text: string,
  warnings: ImportWarning[],
  lineNo: number,
): { text: string; finish: Finish | null; tags: string[] } {
  const tags: string[] = [];
  let finish: Finish | null = null;
  const tokens: string[] = [];
  for (const match of text.matchAll(/(?:^|\s)\*([A-Za-z])\*(?=\s|$)/g)) {
    tokens.push(match[0]);
    const letter = (match[1] ?? '').toUpperCase();
    const mapped = FINISH_MARKERS[letter];
    if (mapped) {
      if (finish !== null && finish !== mapped) {
        warnings.push({ line: lineNo, message: 'conflicting finish markers on one line' });
      }
      finish = mapped;
    } else {
      tags.push(`marker:*${letter}*`);
      warnings.push({ line: lineNo, message: `unknown finish marker "*${letter}*" kept as tag` });
    }
  }
  let working = text;
  for (const token of tokens) {
    working = working.replace(token, ' ');
  }
  return { text: working.replace(/\s+/g, ' ').trim(), finish, tags };
}

/**
 * Parse a Moxfield-style plain text decklist. Sections are headers on their
 * own line ("Commander", "Deck", "Sideboard", "Maybeboard", "Companions").
 * Lines starting with "#" are comments. Anything unparsable becomes a
 * warning with its line number; no card is ever silently dropped
 * (PLAN.md §5.3).
 */
export function parseTextDeck(content: string): TextDeckParseResult {
  const lines = content.split(/\r?\n/);
  const slots: NormalizedCardSlot[] = [];
  const warnings: ImportWarning[] = [];
  const commanderNames: string[] = [];
  let currentBoard: Board | null = null;
  let usedDefaultBoard = false;
  let hasCommanderSection = false;

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const line = rawLine.replaceAll('**', '').trim();
    if (line === '' || line.startsWith('#')) {
      return;
    }
    const headerBoard = SECTION_ALIASES[line.toLowerCase()];
    if (headerBoard !== undefined) {
      currentBoard = headerBoard;
      if (headerBoard === 'commanders') {
        hasCommanderSection = true;
      }
      return;
    }
    const match = CARD_LINE.exec(line);
    if (!match) {
      warnings.push({ line: lineNo, message: `unrecognized line: "${truncate(line)}"` });
      return;
    }
    const quantity = Number.parseInt(match[1] ?? '0', 10);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      warnings.push({ line: lineNo, message: 'quantity must be a positive integer' });
      return;
    }
    const finishInfo = stripFinishMarkers(match[2] ?? '', warnings, lineNo);
    let namePart = finishInfo.text;
    let setCode: string | null = null;
    let collectorNumber: string | null = null;
    const annotation = ANNOTATION.exec(namePart);
    if (annotation) {
      const setCandidate = annotation[1] ?? '';
      const collectorCandidate = annotation[2] ?? '';
      if (
        /^[A-Za-z0-9-]{2,6}$/.test(setCandidate) &&
        /^[A-Za-z0-9.+-]{1,12}$/.test(collectorCandidate)
      ) {
        setCode = setCandidate;
        collectorNumber = collectorCandidate;
        namePart = namePart.slice(0, annotation.index).trim();
      } else {
        warnings.push({
          line: lineNo,
          message: `unrecognized annotation kept in name: "${truncate(annotation[0].trim())}"`,
        });
      }
    }
    if (namePart === '') {
      warnings.push({ line: lineNo, message: 'missing card name after quantity' });
      return;
    }
    const board: Board = currentBoard ?? 'mainboard';
    if (currentBoard === null) {
      usedDefaultBoard = true;
    }
    if (board === 'commanders') {
      commanderNames.push(namePart);
    }
    slots.push({
      board,
      quantity,
      rawName: namePart,
      canonicalName: null,
      oracleId: null,
      printingId: null,
      sourceCardId: null,
      setCode,
      collectorNumber,
      finish: finishInfo.finish ?? 'unknown',
      language: null,
      tags: finishInfo.tags,
    });
  });

  if (usedDefaultBoard) {
    warnings.push({
      line: null,
      message: 'cards appeared before any section header; assumed mainboard',
    });
  }
  return { slots, commanderNames, warnings, hasCommanderSection, usedDefaultBoard };
}
