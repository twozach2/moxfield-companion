import {
  invalidInput,
  type Board,
  type Finish,
  type NormalizedCardSlot,
} from '@moxfield-companion/domain';
import type { ImportWarning } from '@moxfield-companion/contracts';

export interface CsvDeckParseResult {
  slots: NormalizedCardSlot[];
  commanderNames: string[];
  warnings: ImportWarning[];
  hasBoardColumn: boolean;
}

const BOARD_ALIASES: Record<string, Board> = {
  commander: 'commanders',
  commanders: 'commanders',
  deck: 'mainboard',
  main: 'mainboard',
  mainboard: 'mainboard',
  sideboard: 'sideboard',
  maybeboard: 'maybeboard',
  'maybe board': 'maybeboard',
  companions: 'companions',
  companion: 'companions',
  other: 'other',
};

const FINISH_VALUES: Record<string, Finish> = {
  nonfoil: 'nonfoil',
  normal: 'nonfoil',
  foil: 'foil',
  etched: 'etched',
};

/** Minimal RFC-4180-style CSV reader (quoted fields, escaped quotes, CRLF). */
function parseCsvRows(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (content.charAt(i + 1) === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Parse a deck CSV with explicit columns. Required: `quantity`, `name`.
 * Optional: `board` (defaults to mainboard with a warning), `set`,
 * `collector_number`, `finish`, `language`, `tags` (semicolon-separated).
 */
export function parseCsvDeck(content: string): CsvDeckParseResult {
  const rows = parseCsvRows(content);
  const warnings: ImportWarning[] = [];
  const slots: NormalizedCardSlot[] = [];
  const commanderNames: string[] = [];
  const header = rows.shift() ?? [];
  const columnIndex = new Map<string, number>();
  header.forEach((rawName, index) => {
    columnIndex.set(rawName.trim().toLowerCase(), index);
  });
  const quantityIndex = columnIndex.get('quantity');
  const nameIndex = columnIndex.get('name');
  if (quantityIndex === undefined || nameIndex === undefined) {
    throw invalidInput('CSV deck files must include "quantity" and "name" columns');
  }
  const boardIndex = columnIndex.get('board');
  const setIndex = columnIndex.get('set') ?? columnIndex.get('set_code');
  const collectorIndex =
    columnIndex.get('collector_number') ??
    columnIndex.get('collector') ??
    columnIndex.get('collectornumber');
  const finishIndex = columnIndex.get('finish');
  const languageIndex = columnIndex.get('language');
  const tagsIndex = columnIndex.get('tags');
  const hasBoardColumn = boardIndex !== undefined;
  if (!hasBoardColumn) {
    warnings.push({ line: null, message: 'CSV has no "board" column; all rows assumed mainboard' });
  }

  rows.forEach((row, rowIndex) => {
    const lineNo = rowIndex + 2; // header is line 1
    if (row.every((cell) => cell.trim() === '')) {
      return;
    }
    const quantityText = (row[quantityIndex] ?? '').trim();
    const quantity = Number.parseInt(quantityText, 10);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      warnings.push({ line: lineNo, message: `invalid quantity "${quantityText}"` });
      return;
    }
    const name = (row[nameIndex] ?? '').trim();
    if (name === '') {
      warnings.push({ line: lineNo, message: 'missing card name' });
      return;
    }
    let board: Board = 'mainboard';
    if (boardIndex !== undefined) {
      const rawBoard = (row[boardIndex] ?? '').trim().toLowerCase();
      if (rawBoard === '') {
        warnings.push({ line: lineNo, message: 'empty board value; assumed mainboard' });
      } else {
        const mapped = BOARD_ALIASES[rawBoard];
        if (mapped === undefined) {
          warnings.push({
            line: lineNo,
            message: `unknown board "${rawBoard}"; placed on "other"`,
          });
          board = 'other';
        } else {
          board = mapped;
        }
      }
    }
    let finish: Finish = 'unknown';
    if (finishIndex !== undefined) {
      const rawFinish = (row[finishIndex] ?? '').trim().toLowerCase();
      if (rawFinish !== '') {
        const mapped = FINISH_VALUES[rawFinish];
        if (mapped === undefined) {
          warnings.push({
            line: lineNo,
            message: `unknown finish "${rawFinish}"; stored as unknown`,
          });
        } else {
          finish = mapped;
        }
      }
    }
    const setCode = setIndex !== undefined ? orNull(row[setIndex]) : null;
    const collectorNumber = collectorIndex !== undefined ? orNull(row[collectorIndex]) : null;
    const language = languageIndex !== undefined ? orNull(row[languageIndex]) : null;
    const tags =
      tagsIndex !== undefined
        ? (row[tagsIndex] ?? '')
            .split(';')
            .map((tag) => tag.trim())
            .filter((tag) => tag !== '')
        : [];
    if (board === 'commanders') {
      commanderNames.push(name);
    }
    slots.push({
      board,
      quantity,
      rawName: name,
      canonicalName: null,
      oracleId: null,
      printingId: null,
      sourceCardId: null,
      setCode,
      collectorNumber,
      finish,
      language,
      tags,
    });
  });
  return { slots, commanderNames, warnings, hasBoardColumn };
}

function orNull(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}
