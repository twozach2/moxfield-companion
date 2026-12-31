import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export function openSqliteProof(dataDir) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || dataDir.includes('\0')) {
    throw new Error('COMPANION_DESKTOP_DATA_DIR must be an absolute path.');
  }
  const privateDir = path.resolve(dataDir);
  if (privateDir === path.parse(privateDir).root) {
    throw new Error('COMPANION_DESKTOP_DATA_DIR must not be a filesystem root.');
  }

  mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  const info = lstatSync(privateDir);
  if (
    !info.isDirectory() ||
    (typeof process.getuid === 'function' &&
      (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
  ) {
    throw new Error('COMPANION_DESKTOP_DATA_DIR must be a private, user-owned directory.');
  }

  const scratchDir = mkdtempSync(path.join(privateDir, 'sqlite-proof-'));
  let db;
  function close() {
    try {
      db?.close();
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }

  try {
    db = new Database(path.join(scratchDir, 'probe.sqlite'));
    // Force SQLite to write a header so this proves a disk-backed database.
    db.pragma('user_version = 1');
    const sqliteVersion = db.prepare('select sqlite_version()').pluck().get();
    return { sqliteVersion, close };
  } catch (error) {
    close();
    throw error;
  }
}
