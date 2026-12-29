import type { ComboDeckSnapshot } from '@moxfield-companion/domain';
import type { DeckCardRow } from '../schema.js';
import type { ResolvedCatalogCard } from '../catalog/resolve.js';

/**
 * Deck surface for offline combo matching (PLAN.md §11.1), shared by the
 * `combos` CLI report and the readiness service: commanders plus mainboard
 * only, with the unresolved slots carried along so an unresolvable slot can
 * never silently fail a combo piece check.
 */
export interface DeckSurface {
  commanderOracleIds: string[];
  mainboardCount: number;
  commanderCount: number;
  unresolvedSlotCount: number;
  unresolvedCommanderCount: number;
  unresolvedNames: string[];
  snapshot: ComboDeckSnapshot;
}

/**
 * Deck surface via the same query-time catalog resolution audits use
 * (deck_cards.oracle_id is stored null by the sync ingest path by design —
 * c5667d2 — so resolution must happen here, not from the column).
 */
export function buildDeckSurface(
  rows: DeckCardRow[],
  resolved: ResolvedCatalogCard[],
): DeckSurface {
  const commanderOracleIds: string[] = [];
  const unresolvedNames: string[] = [];
  let unresolvedSlotCount = 0;
  let unresolvedCommanderCount = 0;
  let mainboardCount = 0;
  const cardQuantities = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 1) {
    const card = rows[index];
    const catalog = resolved[index];
    if (
      card === undefined ||
      catalog === undefined ||
      catalog.status !== 'resolved' ||
      catalog.oracleId === null
    ) {
      unresolvedSlotCount += 1;
      unresolvedNames.push(card?.canonicalName ?? card?.rawName ?? '(unknown)');
      if (card?.board === 'commanders') {
        unresolvedCommanderCount += 1;
      }
      continue;
    }
    if (card.board === 'commanders') {
      commanderOracleIds.push(catalog.oracleId);
    } else if (card.board === 'mainboard') {
      mainboardCount += 1;
    } else {
      continue;
    }
    cardQuantities.set(
      catalog.oracleId,
      (cardQuantities.get(catalog.oracleId) ?? 0) + card.quantity,
    );
  }
  return {
    commanderOracleIds,
    mainboardCount,
    commanderCount: commanderOracleIds.length,
    unresolvedSlotCount,
    unresolvedCommanderCount,
    unresolvedNames,
    snapshot: {
      commanders: commanderOracleIds,
      cards: cardQuantities,
      unresolvedSlotCount,
      unresolvedNames,
    },
  };
}
