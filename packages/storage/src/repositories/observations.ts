import { asc, eq } from 'drizzle-orm';
import { sha256Hex } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import type { DeckObservationRow } from '../schema.js';
import { deckObservations } from '../schema.js';

export function observationId(
  deckId: string,
  revisionId: string | null,
  observedAt: string,
  source: string,
): string {
  return sha256Hex([deckId, revisionId ?? 'none', observedAt, source].join('|'));
}

export interface ObservationInput {
  deckId: string;
  revisionId: string | null;
  observedAt: string;
  source: string;
  warnings: string[];
}

/** Idempotent chronology entry; returns true when a new row was written. */
export function recordObservation(db: DbExecutor, input: ObservationInput): boolean {
  const row: DeckObservationRow = {
    id: observationId(input.deckId, input.revisionId, input.observedAt, input.source),
    deckId: input.deckId,
    revisionId: input.revisionId,
    observedAt: input.observedAt,
    source: input.source,
    warningsJson: JSON.stringify(input.warnings),
  };
  const result = db.insert(deckObservations).values(row).onConflictDoNothing().run();
  return result.changes > 0;
}

export function listObservations(db: DbExecutor, deckId: string): DeckObservationRow[] {
  return db
    .select()
    .from(deckObservations)
    .where(eq(deckObservations.deckId, deckId))
    .orderBy(asc(deckObservations.observedAt))
    .all();
}
