import { invalidInput } from '@moxfield-companion/domain';

export type DeckFileFormat = 'text' | 'csv';

/** Resolve the parser to use for a deck file; JSON manifests/exports are separate. */
export function detectDeckFileFormat(filePath: string, explicit?: string): DeckFileFormat {
  if (explicit !== undefined && explicit !== 'auto') {
    if (explicit !== 'text' && explicit !== 'csv') {
      throw invalidInput(`unsupported --format "${explicit}" (use auto, text or csv)`);
    }
    return explicit;
  }
  const extension = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase();
  if (extension === 'csv' || extension === 'tsv') {
    return 'csv';
  }
  if (extension === 'json') {
    throw invalidInput(
      `JSON files are handled via --manifest (import manifests) or the export re-import path, not as plain deck files: ${filePath}`,
    );
  }
  return 'text';
}
