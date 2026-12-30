import {
  aggregateSlots,
  computeDeckHashes,
  invalidInput,
  NORMALIZATION_VERSION,
  type NormalizedDeck,
} from '@moxfield-companion/domain';
import type { DatabaseHandle, DeckMetadataInput } from '@moxfield-companion/storage';
import {
  asExecutor,
  countRevisions,
  findRevisionByContent,
  getRevisionCards,
  insertRevision,
  insertRevisionCards,
  recordObservation,
  revisionExists,
  setDeckCurrentRevision,
  setDeckStatus,
  upsertDeck,
  upsertDeckMetadata,
} from '@moxfield-companion/storage';

export interface IngestOptions {
  /** Provenance recorded on the observation row (e.g. "import:manifest"). */
  observationSource: string;
  /** Explicit observation time; export re-imports preserve their chronology. */
  observationAt?: string;
  metadata?: DeckMetadataInput;
  /** Replace user-declared metadata fields (local manifest imports only). */
  applyMetadata?: boolean;
  /** Placeholder ingest: deck is known by name only, contents missing. */
  placeholder?: boolean;
  /** Preserve an externally supplied revision id (export round-trips). */
  revisionId?: string;
  /** Skip the automatic observation write (export re-import records its own). */
  skipObservation?: boolean;
}

export interface IngestResult {
  deckId: string;
  revisionId: string | null;
  /** The current pointer before this ingest, not the most recently created revision. */
  previousCurrentRevisionId: string | null;
  /** True when this ingest introduced a revision that did not exist before. */
  revisionCreated: boolean;
  status: 'imported' | 'unchanged' | 'placeholder';
  cardCount: number;
  mainCount: number;
  unresolvedCount: number;
}

/**
 * Ingest one normalized deck snapshot atomically (PLAN.md §7.2):
 * upsert deck identity, deduplicate the revision by content hash, record an
 * observation, and move the current pointer. Idempotent: re-importing the
 * same content adds an observation but never duplicates revisions or cards.
 */
export function ingestDeck(
  handle: DatabaseHandle,
  normalized: NormalizedDeck,
  options: IngestOptions,
): IngestResult {
  const observedAt = options.observationAt ?? new Date().toISOString();
  return handle.db.transaction((tx) => {
    const db = asExecutor(tx);
    const deck = upsertDeck(db, {
      source: normalized.source,
      externalId: normalized.externalId,
      name: normalized.name,
      format: normalized.format,
      visibility: normalized.visibility,
      sourceUrl: null,
      lastSeenAt: observedAt,
    });

    if (options.placeholder === true) {
      if (countRevisions(db, deck.id) === 0) {
        setDeckStatus(db, deck.id, 'placeholder');
      }
      recordObservation(db, {
        deckId: deck.id,
        revisionId: null,
        observedAt,
        source: options.observationSource,
        warnings: [...normalized.warnings],
      });
      if (options.applyMetadata === true && options.metadata) {
        upsertDeckMetadata(db, deck.id, options.metadata);
      }
      return {
        deckId: deck.id,
        revisionId: null,
        previousCurrentRevisionId: deck.currentRevisionId,
        revisionCreated: false,
        status: 'placeholder',
        cardCount: 0,
        mainCount: 0,
        unresolvedCount: 0,
      } satisfies IngestResult;
    }

    const slots = aggregateSlots(normalized.slots);
    if (slots.length === 0) {
      throw invalidInput(
        `deck "${normalized.externalId}" has no card slots; refuse to store an empty deck as a successful import`,
      );
    }
    const hashes = computeDeckHashes(slots);
    const existing = findRevisionByContent(db, deck.id, hashes.printingHash, NORMALIZATION_VERSION);
    let revisionId: string;
    let revisionCreated: boolean;
    if (existing) {
      revisionId = existing.id;
      revisionCreated = false;
    } else {
      if (options.revisionId !== undefined) {
        const collision = revisionExists(db, options.revisionId);
        if (collision) {
          throw invalidInput(
            `export revision id "${options.revisionId}" already exists for a different deck or content`,
          );
        }
      }
      const inserted = insertRevision(db, {
        id: options.revisionId,
        deckId: deck.id,
        contentHash: hashes.printingHash,
        functionalHash: hashes.functionalHash,
        printingHash: hashes.printingHash,
        sourceUpdatedAt: normalized.sourceUpdatedAt,
        observedAt,
        normalizationVersion: NORMALIZATION_VERSION,
        rawRef: null,
        completeness: 'complete',
      });
      insertRevisionCards(db, inserted.id, slots);
      revisionId = inserted.id;
      revisionCreated = true;
    }

    if (options.skipObservation !== true) {
      recordObservation(db, {
        deckId: deck.id,
        revisionId,
        observedAt,
        source: options.observationSource,
        warnings: [...normalized.warnings],
      });
    }
    setDeckCurrentRevision(db, deck.id, revisionId, observedAt);
    setDeckStatus(db, deck.id, 'active');
    if (options.applyMetadata === true && options.metadata) {
      upsertDeckMetadata(db, deck.id, options.metadata);
    }

    const cards = getRevisionCards(db, revisionId);
    const cardCount = cards.reduce((sum, card) => sum + card.quantity, 0);
    const mainCount = cards
      .filter((card) => card.board === 'commanders' || card.board === 'mainboard')
      .reduce((sum, card) => sum + card.quantity, 0);
    const unresolvedCount = cards.filter((card) => card.oracleId === null).length;
    return {
      deckId: deck.id,
      revisionId,
      previousCurrentRevisionId: deck.currentRevisionId,
      revisionCreated,
      status: revisionCreated ? 'imported' : 'unchanged',
      cardCount,
      mainCount,
      unresolvedCount,
    } satisfies IngestResult;
  });
}
