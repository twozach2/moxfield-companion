import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDatabase, migrationsApplied, openDatabase } from './db.js';

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-storage-'));
  tempDirs.push(dir);
  return path.join(dir, 'test.sqlite');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('migrationsApplied', () => {
  it('returns true for a fully migrated database', () => {
    const handle = openDatabase(tempDbPath());
    try {
      expect(migrationsApplied(handle)).toBe(true);
    } finally {
      closeDatabase(handle);
    }
  });

  it('returns false when no migration journal exists', () => {
    const handle = openDatabase(tempDbPath(), { migrate: false });
    try {
      expect(migrationsApplied(handle)).toBe(false);
    } finally {
      closeDatabase(handle);
    }
  });

  it('returns false when the journal has fewer rows than migration files (partial migration)', () => {
    // Regression: a database migrated before later migration files were
    // added has a journal table, so existence alone proved nothing and
    // callers went on to query tables that did not exist yet.
    const handle = openDatabase(tempDbPath(), { migrate: false });
    try {
      handle.sqlite.exec(
        'CREATE TABLE __drizzle_migrations (hash TEXT PRIMARY KEY, created_at INTEGER)',
      );
      handle.sqlite.exec(
        "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('stub-first-migration', 0)",
      );
      expect(migrationsApplied(handle)).toBe(false);
    } finally {
      closeDatabase(handle);
    }
  });
});
