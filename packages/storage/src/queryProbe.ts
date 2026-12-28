/**
 * Query-count instrumentation for N+1 regression tests (test support only;
 * never imported by production code paths).
 *
 * Wraps the better-sqlite3 `prepare` of an open DatabaseHandle so tests can
 * assert that a read model's STATEMENT EXECUTION count stays constant as the
 * data set grows — the defining property of set-based reads. Drizzle compiles
 * every repository query through this single entry point, so the wrapper sees
 * raw `sql` templates too. Statements prepared inside a
 * better-sqlite3 `.transaction()` callback are still counted; only the
 * transaction control statements themselves bypass `prepare`.
 */
import type { Statement } from 'better-sqlite3';
import type { DatabaseHandle } from './db.js';

export interface QueryCount {
  /** Distinct `prepare` calls observed while tracking. */
  statements: number;
  /** Statement executions (run/get/all/iterate) observed while tracking. */
  executions: number;
}

export interface QueryTracking {
  /** Live counters. Read after exercising the operation under test. */
  readonly count: QueryCount;
  /** Restore the original prepare; the handle remains fully usable. */
  stop(): void;
}

type CountedMethod = 'run' | 'get' | 'all' | 'iterate';

const COUNTED_METHODS: readonly CountedMethod[] = ['run', 'get', 'all', 'iterate'];

export function trackQueries(handle: DatabaseHandle): QueryTracking {
  const sqlite = handle.sqlite;
  type Prepare = (source: string | { source: string }) => Statement;
  const originalPrepare = sqlite.prepare.bind(sqlite) as Prepare;
  const setPrepare = (value: Prepare): void => {
    (sqlite as unknown as { prepare: Prepare }).prepare = value;
  };
  const count: QueryCount = { statements: 0, executions: 0 };
  const countingPrepare: Prepare = (source) => {
    count.statements += 1;
    const statement = originalPrepare(source);
    for (const method of COUNTED_METHODS) {
      const originalMethod = (statement[method] as (...args: unknown[]) => unknown).bind(statement);
      Object.defineProperty(statement, method, {
        value: (...args: unknown[]) => {
          count.executions += 1;
          return originalMethod(...args);
        },
      });
    }
    return statement;
  };
  setPrepare(countingPrepare);
  return {
    count,
    stop() {
      setPrepare(originalPrepare);
    },
  };
}
