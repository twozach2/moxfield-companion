import { invalidInput } from '@moxfield-companion/domain';

/** The slot fields the converter needs (a subset of a resolved revision). */
export interface ConverterSlot {
  board: string;
  quantity: number;
  rawName: string;
  setCode: string | null;
}

export interface ForgeDeckFiles {
  /** File name (no directory) inside the engine deck directory. */
  fileName: string;
  /** Full .dck file content. */
  content: string;
}

/**
 * The card name the engine resolves: Forge stores multi-face cards (splits,
 * MDFCs, transforms, adventures) as the left face only (e.g. the file for
 * "Fire // Ice" is named `Name:Fire`), so a full "A // B" deck line is an
 * unsupported card for the engine. Verified against the pinned database.
 */
export function forgeCardName(rawName: string): string {
  const separator = rawName.indexOf(' // ');
  return separator === -1 ? rawName : rawName.slice(0, separator);
}

/**
 * Forge set codes are the uppercase Scryfall set codes; the archive stores
 * lowercase. Printings without a set degrade to a name-only line and Forge
 * picks a printing (recorded in the run manifest for transparency).
 */
function forgeLine(slot: ConverterSlot): string {
  if (!Number.isInteger(slot.quantity) || slot.quantity <= 0) {
    throw invalidInput(`invalid card quantity for "${slot.rawName}": ${slot.quantity}`);
  }
  const setCode = slot.setCode === null || slot.setCode.trim() === '' ? null : slot.setCode;
  if (setCode !== null && !/^[a-z0-9]+$/i.test(setCode)) {
    throw invalidInput(`invalid set code for "${slot.rawName}": "${setCode}"`);
  }
  const cardName = forgeCardName(slot.rawName);
  return setCode === null
    ? `${slot.quantity} ${cardName}`
    : `${slot.quantity} ${cardName}|${setCode.toUpperCase()}`;
}

/** File name safe to hand to the engine: alphanumerics and dashes only. */
export function sanitizeDeckFileName(name: string): string {
  const cleaned = [...name]
    .map((c) => (/[a-zA-Z0-9]/.test(c) ? c : '-'))
    .join('')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const base = cleaned === '' ? 'deck' : cleaned;
  return `${base}.dck`;
}

/**
 * Convert a deck revision's slots into Forge .dck content (format verified
 * against the pinned build's own decks and validated live in Phase 0).
 *
 * Commander slots become the [Commander] section, mainboard slots the
 * [Main] section. Sideboard/maybeboard and other boards are rejected: a
 * simulated Commander game is played from the maindeck and commanders only,
 * and silently ignoring boards would misrepresent the deck. Guaranteeing
 * that the result is a legal deck is the audit engine's job, not this
 * converter's.
 */
export function toForgeDeckContent(deckName: string, slots: readonly ConverterSlot[]): string {
  if (deckName.trim() === '') {
    throw invalidInput('deck name is required');
  }
  const commanders: ConverterSlot[] = [];
  const mainboard: ConverterSlot[] = [];
  for (const slot of slots) {
    if (slot.board === 'commanders') {
      commanders.push(slot);
    } else if (slot.board === 'mainboard') {
      mainboard.push(slot);
    } else {
      throw invalidInput(
        `board "${slot.board}" on "${slot.rawName}" cannot be simulated; ` +
          'only commanders and mainboard cards run in a simulated game',
      );
    }
  }
  if (commanders.length === 0) {
    throw invalidInput(`deck "${deckName}" has no commander; Forge needs a [Commander] section`);
  }
  const lines: string[] = ['[metadata]', `Name=${deckName}`, '[Commander]'];
  for (const slot of commanders) {
    lines.push(forgeLine(slot));
  }
  lines.push('[Main]');
  for (const slot of mainboard) {
    lines.push(forgeLine(slot));
  }
  return `${lines.join('\n')}\n`;
}
