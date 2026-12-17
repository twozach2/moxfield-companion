/**
 * Canonical name normalization used for the functional identity of unresolved
 * cards (PLAN.md §6.3). Punctuation, split-card faces and accents are
 * preserved in raw names; the key additionally folds typographic apostrophes
 * and dashes to their ASCII equivalents so renamed printings of the same card
 * (e.g. a Secret Lair variant) resolve identically.
 */
const APOSTROPHES = /[\u2018\u2019\u02BB\u02BC\u2032\u2035]/g;
const DASHES = /[\u2013\u2014\u2212]/g;

export function nameKey(rawName: string): string {
  return rawName
    .normalize('NFKC')
    .replace(APOSTROPHES, "'")
    .replace(DASHES, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}
