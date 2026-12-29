import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@moxfield-companion/domain';
import { closeDatabase, migrationsApplied, openDatabase, openDatabaseReadOnly } from './db.js';
import { registerBenchmarkPack } from './repositories/benchmarkPacks.js';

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

describe('openDatabaseReadOnly', () => {
  it('reads a migrated archive without writing anything (rows, file bytes, no journal side files)', () => {
    const dbPath = tempDbPath();
    const writer = openDatabase(dbPath);
    try {
      registerBenchmarkPack(writer.db, {
        id: 'pack-ro',
        name: 'Readonly pack',
        digest: 'd'.repeat(64),
        seatPolicy: 'trial-balanced-24-v2',
        createdAt: '2026-01-01T00:00:00.000Z',
        scenarios: [
          {
            slug: 'only',
            archetype: 'aggro',
            opponentDeckIds: ['a', 'b', 'c'],
            opponents: [
              { deckId: 'a', revisionId: 'r1', functionalHash: 'h1' },
              { deckId: 'b', revisionId: 'r2', functionalHash: 'h2' },
              { deckId: 'c', revisionId: 'r3', functionalHash: 'h3' },
            ],
          },
        ],
      });
    } finally {
      closeDatabase(writer);
    }
    const before = fs.readFileSync(dbPath);
    const reader = openDatabaseReadOnly(dbPath);
    try {
      // Query through the read-only handle to prove it is usable.
      const rows = reader.sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_packs').get() as {
        n: number;
      };
      expect(rows.n).toBe(1);
      expect(migrationsApplied(reader)).toBe(true);
    } finally {
      closeDatabase(reader);
    }
    // The archive itself is untouched by the read: no checkpoint, no
    // journal-mode change, no backfill. (Reading a WAL-mode archive makes
    // SQLite create empty -shm/-wal concurrency side files; they carry no
    // data and a 0-byte -wal proves no write ever flowed through the
    // reader. immutable opens would avoid even those but silently break
    // concurrent-writer snapshot reads.)
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      expect(fs.statSync(walPath).size).toBe(0);
    }
  });

  it('fails with not_found for a missing archive without creating the file or its parent', () => {
    const root = path.join(os.tmpdir(), `mfc-storage-missing-${Date.now()}`);
    const dbPath = path.join(root, 'nested', 'absent.sqlite');
    try {
      expect(() => openDatabaseReadOnly(dbPath)).toThrowError(AppError);
      let message = '';
      try {
        openDatabaseReadOnly(dbPath);
      } catch (error) {
        message = (error as AppError).message;
        expect((error as AppError).code).toBe('not_found');
      }
      expect(message).toContain('never create, migrate or modify');
      expect(fs.existsSync(dbPath)).toBe(false);
      expect(fs.existsSync(path.dirname(dbPath))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails with incomplete_data for an uninitialized empty archive without migrating it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-storage-empty-'));
    const dbPath = path.join(dir, 'empty.sqlite');
    fs.writeFileSync(dbPath, '');
    try {
      let code: string | null = null;
      try {
        openDatabaseReadOnly(dbPath);
      } catch (error) {
        code = (error as AppError).code;
      }
      expect(code).toBe('incomplete_data');
      // Still an empty file: nothing was created or migrated.
      expect(fs.statSync(dbPath).size).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails with incomplete_data for a prior-schema archive instead of migrating it', () => {
    const dbPath = tempDbPath();
    const writer = openDatabase(dbPath);
    try {
      // Simulate a database migrated before later migration files existed.
      writer.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE rowid > 1').run();
    } finally {
      closeDatabase(writer);
    }
    let code: string | null = null;
    let message = '';
    try {
      openDatabaseReadOnly(dbPath);
    } catch (error) {
      code = (error as AppError).code;
      message = (error as AppError).message;
    }
    expect(code).toBe('incomplete_data');
    expect(message).toContain('companion db migrate');
  });
});
