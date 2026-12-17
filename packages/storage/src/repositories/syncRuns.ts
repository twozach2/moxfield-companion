import { and, eq, sql } from 'drizzle-orm';
import { newId } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import type { SyncItemRow, SyncRunRow } from '../schema.js';
import { syncItems, syncRuns } from '../schema.js';

export type SyncRunStatus = 'running' | 'complete' | 'partial' | 'blocked' | 'failed';
export type SyncItemStatus = 'fetched' | 'unchanged' | 'skipped' | 'failed' | 'not_seen';

export function findRunningSyncRun(db: DbExecutor, source: string): SyncRunRow | undefined {
  return db
    .select()
    .from(syncRuns)
    .where(and(eq(syncRuns.source, source), eq(syncRuns.status, 'running')))
    .get();
}

export function insertSyncRun(db: DbExecutor, source: string, startedAt: string): SyncRunRow {
  const row: SyncRunRow = {
    id: newId(),
    source,
    status: 'running',
    startedAt,
    finishedAt: null,
    errorCode: null,
    discoveredCount: 0,
    fetchedCount: 0,
    unchangedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    notSeenCount: 0,
    warningsJson: '[]',
  };
  db.insert(syncRuns).values(row).run();
  return row;
}

export function updateSyncRun(
  db: DbExecutor,
  runId: string,
  patch: {
    status: SyncRunStatus;
    finishedAt?: string;
    errorCode?: string | null;
    discoveredCount?: number;
    fetchedCount?: number;
    unchangedCount?: number;
    skippedCount?: number;
    failedCount?: number;
    notSeenCount?: number;
    warnings?: string[];
  },
): void {
  db.update(syncRuns)
    .set({
      status: patch.status,
      ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
      ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
      ...(patch.discoveredCount !== undefined ? { discoveredCount: patch.discoveredCount } : {}),
      ...(patch.fetchedCount !== undefined ? { fetchedCount: patch.fetchedCount } : {}),
      ...(patch.unchangedCount !== undefined ? { unchangedCount: patch.unchangedCount } : {}),
      ...(patch.skippedCount !== undefined ? { skippedCount: patch.skippedCount } : {}),
      ...(patch.failedCount !== undefined ? { failedCount: patch.failedCount } : {}),
      ...(patch.notSeenCount !== undefined ? { notSeenCount: patch.notSeenCount } : {}),
      ...(patch.warnings !== undefined ? { warningsJson: JSON.stringify(patch.warnings) } : {}),
    })
    .where(eq(syncRuns.id, runId))
    .run();
}

export function insertSyncItem(
  db: DbExecutor,
  input: {
    runId: string;
    deckId: string | null;
    externalId: string;
    status: SyncItemStatus;
    attempts?: number;
    errorCode?: string | null;
    message?: string | null;
    observedAt: string;
  },
): void {
  const row: SyncItemRow = {
    id: newId(),
    runId: input.runId,
    deckId: input.deckId,
    externalId: input.externalId,
    status: input.status,
    attempts: input.attempts ?? 1,
    errorCode: input.errorCode ?? null,
    message: input.message ?? null,
    observedAt: input.observedAt,
  };
  db.insert(syncItems).values(row).run();
}

export function countSyncRuns(db: DbExecutor): number {
  const row = db
    .select({ n: sql<number>`COUNT(*)` })
    .from(syncRuns)
    .get();
  return row?.n ?? 0;
}
