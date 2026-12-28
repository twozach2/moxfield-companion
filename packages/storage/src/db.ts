import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { AppError, incompleteData } from '@moxfield-companion/domain';
import { flagLegacyGauntletEvidence } from './repositories/gauntletLegacy.js';
import * as schema from './schema.js';

/** SQL migration files live beside the built package (dist/../migrations). */
const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export type DbExecutor = BetterSQLite3Database<typeof schema>;

/**
 * Drizzle's transaction handle is structurally the same sync client; this is
 * the single controlled cast used to run repository code inside transactions.
 */
export function asExecutor(tx: unknown): DbExecutor {
  return tx as DbExecutor;
}

export interface DatabaseHandle {
  db: DbExecutor;
  sqlite: Database.Database;
}

export interface DatabaseOptions {
  /** Apply pending SQL migrations on open (default true). */
  migrate?: boolean;
}

export function runMigrations(db: DbExecutor): void {
  migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}

export function openDatabase(file: string, options: DatabaseOptions = {}): DatabaseHandle {
  // better-sqlite3's in-memory magic string must not go through path
  // resolution; resolving it would silently create a file named ":memory:".
  const isInMemory = file === ':memory:';
  const resolved = isInMemory ? file : path.resolve(file);
  if (!isInMemory) {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const sqlite = new Database(resolved);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  const db = drizzle(sqlite, { schema });
  if (options.migrate !== false) {
    runMigrations(db);
    flagLegacyGauntletEvidence(db);
  }
  return { db, sqlite };
}

export function closeDatabase(handle: DatabaseHandle): void {
  handle.sqlite.close();
}

/**
 * Genuine read-only open for report commands (accounting reconciliation):
 * the archive must already exist and carry the current schema. Unlike
 * `openDatabase` this never creates the file or its parent directory,
 * never touches the journal mode, never migrates, and never runs the
 * legacy-classification backfill — `migrate: false` alone is insufficient
 * because the default open still creates directories and switches the
 * journal. Missing archives and prior/uninitialized schemas fail usefully
 * instead of being silently created or migrated.
 */
export function openDatabaseReadOnly(file: string): DatabaseHandle {
  const resolved = path.resolve(file);
  let sqlite: Database.Database;
  try {
    sqlite = new Database(resolved, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new AppError(
      'not_found',
      `database not found or unreadable: ${resolved} (read-only report commands never create, migrate or modify databases; run the writer command that owns this archive first)`,
      { cause: error },
    );
  }
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema });
  if (!migrationsApplied({ db, sqlite })) {
    sqlite.close();
    throw incompleteData(
      `database schema is missing or out of date: ${resolved}; run \`companion db migrate\` before reading reports (read-only report commands never migrate)`,
    );
  }
  return { db, sqlite };
}

export function migrationsApplied(handle: DatabaseHandle): boolean {
  const row = handle.sqlite
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
    )
    .get() as { n: number } | undefined;
  if ((row?.n ?? 0) === 0) {
    return false;
  }
  // A journal table alone does not prove the schema is current: a database
  // migrated before newer migration files existed carries fewer journal rows
  // than there are migration files (drizzle records one row per file). Such
  // a database must be reported as not-yet-migrated so callers migrate or
  // warn instead of querying tables that do not exist yet.
  const applied = handle.sqlite.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as {
    n: number;
  };
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith('.sql')).length;
  return applied.n >= files;
}

export { schema };
