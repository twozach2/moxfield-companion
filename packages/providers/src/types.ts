import type { NormalizedDeck, Visibility } from '@moxfield-companion/domain';

/**
 * Provider abstractions from PLAN.md §5.1. Live implementations (Moxfield,
 * Scryfall, Spellbook) are gated behind explicit configuration and approval;
 * nothing performs network I/O unless the caller wires a real transport.
 */
export interface SourceDeckRef {
  externalId: string;
  name: string;
  visibility: Visibility;
  format: string | null;
  updatedAt: string | null;
  sourceUrl?: string;
}

export interface DiscoveryPage {
  decks: SourceDeckRef[];
  /** Opaque provider-owned pagination value. */
  nextCursor: string | null;
  reportedTotal: number | null;
  coverage: 'public-only' | 'authorized-account' | 'manifest-only' | 'unknown';
}

export interface DeckProvider {
  readonly source: string;
  discover(input: { cursor?: string; pageSize: number }): Promise<DiscoveryPage>;
  fetchDeck(externalId: string): Promise<NormalizedDeck>;
}
