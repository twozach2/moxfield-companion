import fs from 'node:fs';
import path from 'node:path';
import { invalidInput, internalError } from '@moxfield-companion/domain';
import type { ConverterSlot } from './deckConverter.js';
import { forgeCardName } from './deckConverter.js';
import { iterateZipEntries } from './zipCards.js';

/**
 * Index over the engine's local card database (`res/cardsfolder`). Deck
 * validation MUST gate on this database, never on the engine itself: Forge
 * silently drops unknown cards and still "runs" the game (verified in
 * Phase 0), so an unvalidated deck produces silently wrong simulations.
 */
export interface ForgeCardIndex {
  /** Case-insensitive lookup over card names and face/alternate names. */
  hasCard(name: string): boolean;
  /** Set-code lookup over the engine's edition files (Code + ScryfallCode). */
  hasEdition(setCode: string): boolean;
  /** Number of indexed card files. */
  fileCount: number;
}

function extractCardNames(fileContent: string): string[] {
  const names: string[] = [];
  for (const line of fileContent.split('\n')) {
    const trimmed = line.trim();
    // Card files capitalize field names ("Name:Sol Ring"); match both cases.
    if (/^name:/i.test(trimmed)) {
      names.push(trimmed.slice(5).trim());
    } else if (/^alt:/i.test(trimmed)) {
      names.push(trimmed.slice(4).trim());
    }
  }
  return names.filter((n) => n !== '');
}

function walkCardFiles(dir: string, files: string[]): void {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    throw internalError(`cannot read engine cardsfolder directory "${dir}"`, { cause: error });
  }
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCardFiles(entryPath, files);
    } else if (entry.isFile() && entry.name.endsWith('.txt')) {
      files.push(entryPath);
    }
  }
}

/**
 * Build the index from the engine's card database. The pinned release
 * ships definitions as `cardsfolder/cardsfolder.zip` (which the engine
 * itself reads); loose `.txt` files, when present, are indexed too. The
 * editions directory contributes set codes: edition files are named by set
 * NAME but declare `Code=` / `ScryfallCode=` inside, so both are mapped.
 */
export function buildForgeCardIndex(cardsfolderPath: string, editionsPath: string): ForgeCardIndex {
  if (!fs.existsSync(cardsfolderPath)) {
    throw invalidInput(`engine cardsfolder not found at "${cardsfolderPath}"`);
  }
  if (!fs.existsSync(editionsPath)) {
    throw invalidInput(`engine editions not found at "${editionsPath}"`);
  }
  const names = new Set<string>();
  let fileCount = 0;
  const zipPath = path.join(cardsfolderPath, 'cardsfolder.zip');
  if (fs.existsSync(zipPath)) {
    for (const entry of iterateZipEntries(fs.readFileSync(zipPath))) {
      fileCount += 1;
      for (const name of extractCardNames(entry.content.toString('utf8'))) {
        names.add(name.toLowerCase());
      }
    }
  }
  const files: string[] = [];
  walkCardFiles(cardsfolderPath, files);
  for (const file of files) {
    fileCount += 1;
    const content = fs.readFileSync(file, 'utf8');
    for (const name of extractCardNames(content)) {
      names.add(name.toLowerCase());
    }
  }
  const editions = new Set<string>();
  for (const entry of fs.readdirSync(editionsPath, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.txt')) {
      continue;
    }
    const head = fs.readFileSync(path.join(editionsPath, entry.name), 'utf8').slice(0, 2048);
    for (const line of head.split('\n')) {
      const trimmed = line.trim();
      const code = /^Code=(.+)$/i.exec(trimmed);
      if (code?.[1]) {
        editions.add(code[1].trim().toUpperCase());
      }
      const scryfall = /^ScryfallCode=(.+)$/i.exec(trimmed);
      if (scryfall?.[1]) {
        editions.add(scryfall[1].trim().toUpperCase());
      }
    }
  }
  return {
    hasCard: (name: string) => names.has(name.trim().toLowerCase()),
    hasEdition: (setCode: string) => editions.has(setCode.trim().toUpperCase()),
    fileCount,
  };
}

/**
 * Whether the engine knows a set code — now part of the card index; this
 * helper remains for direct checks in tests.
 */
export function forgeKnowsEdition(index: ForgeCardIndex, setCode: string): boolean {
  return index.hasEdition(setCode);
}

export interface DeckForgeValidation {
  valid: boolean;
  /** Cards whose names the engine database does not know. */
  unknownCards: string[];
  /**
   * Set codes the engine's editions do not declare. These are warnings, not
   * failures: the engine silently falls back to any printing when a deck
   * line names a set it does not know (observed in Phase 0 games with no
   * set-related warnings), while unknown CARD names are dropped silently
   * and must block the run.
   */
  unknownSets: string[];
}

/**
 * Validate a converted deck against the engine's card database before any
 * spawn. Names are matched the way the converter emits them (left face of
 * multi-face cards). Fails closed on unknown cards; unknown set codes are
 * reported but tolerated, mirroring the engine's real behavior.
 */
export function validateForgeDeck(
  index: ForgeCardIndex,
  deckName: string,
  slots: readonly ConverterSlot[],
): DeckForgeValidation {
  const unknownCards = new Set<string>();
  const unknownSets = new Set<string>();
  for (const slot of slots) {
    if (!index.hasCard(forgeCardName(slot.rawName))) {
      unknownCards.add(slot.rawName);
    }
    const setCode = slot.setCode?.trim() ?? '';
    if (setCode !== '' && !index.hasEdition(setCode)) {
      unknownSets.add(setCode);
    }
  }
  const valid = unknownCards.size === 0 && slots.length > 0 && deckName.trim() !== '';
  return {
    valid,
    unknownCards: [...unknownCards].sort(),
    unknownSets: [...unknownSets].sort(),
  };
}
