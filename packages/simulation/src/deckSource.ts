import { incompleteData, notFound } from '@moxfield-companion/domain';
import {
  findDeck,
  getRevision,
  getRevisionCards,
  type DbExecutor,
} from '@moxfield-companion/storage';
import type { GauntletDeckInput } from './benchmark.js';

/**
 * Load one deck revision from the local archive as a simulation input.
 * With no explicit revision the deck's committed current revision is used;
 * the returned functionalHash is what run records and pack manifests pin.
 */
export function loadGauntletDeck(
  db: DbExecutor,
  deckId: string,
  revisionId?: string,
): GauntletDeckInput {
  const deck = findDeck(db, { deckId });
  if (!deck) {
    throw notFound(`deck not found: ${deckId}`);
  }
  const resolvedRevisionId = revisionId ?? deck.currentRevisionId;
  if (resolvedRevisionId === null) {
    throw incompleteData(`deck "${deck.name}" has no committed revision to simulate`);
  }
  const revision = getRevision(db, resolvedRevisionId);
  if (!revision || revision.deckId !== deck.id) {
    throw notFound(`revision ${resolvedRevisionId} not found for deck ${deck.id}`);
  }
  // A simulated game plays commanders + mainboard only; sideboard and
  // maybeboard slots are archive data and must never reach the engine.
  const slots = getRevisionCards(db, revision.id)
    .filter((row) => row.board === 'commanders' || row.board === 'mainboard')
    .map((row) => ({
      board: row.board,
      quantity: row.quantity,
      rawName: row.rawName,
      setCode: row.setCode,
    }));
  return {
    deckId: deck.id,
    name: deck.name,
    revisionId: revision.id,
    functionalHash: revision.functionalHash,
    slots,
  };
}
