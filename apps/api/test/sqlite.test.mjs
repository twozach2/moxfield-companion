import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { openSqliteProof } from '../src/sqlite.mjs';

function temporaryDirectory(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'companion-api-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SQLite proof writes a disposable database without modifying an existing archive', (t) => {
  const dataDir = temporaryDirectory(t);
  const archivePath = path.join(dataDir, 'companion.sqlite');
  const archive = new Database(archivePath);
  try {
    archive.exec("create table fixture (name text); insert into fixture values ('synthetic')");
    const proof = openSqliteProof(dataDir);
    try {
      const scratchDir = readdirSync(dataDir).find((name) => name.startsWith('sqlite-proof-'));
      assert.ok(scratchDir);
      if (process.platform !== 'win32') {
        assert.equal(statSync(path.join(dataDir, scratchDir)).mode & 0o077, 0);
      }
      const probe = new Database(path.join(dataDir, scratchDir, 'probe.sqlite'), {
        readonly: true,
      });
      try {
        assert.equal(probe.pragma('user_version', { simple: true }), 1);
        assert.match(proof.sqliteVersion, /^\d+\.\d+\.\d+$/);
        assert.equal(probe.prepare('select sqlite_version()').pluck().get(), proof.sqliteVersion);
      } finally {
        probe.close();
      }
    } finally {
      proof.close();
    }
    assert.deepEqual(readdirSync(dataDir), ['companion.sqlite']);
    assert.equal(archive.prepare('select name from fixture').pluck().get(), 'synthetic');
    assert.equal(archive.pragma('user_version', { simple: true }), 0);
  } finally {
    archive.close();
  }
});

test('SQLite proof rejects paths that cannot name a private application directory', (t) => {
  const root = temporaryDirectory(t);
  assert.throws(() => openSqliteProof('relative/path'), /absolute path/);
  assert.throws(() => openSqliteProof(path.parse(root).root), /filesystem root/);
  if (process.platform === 'win32') return;

  const sharedDir = path.join(root, 'shared');
  mkdirSync(sharedDir);
  chmodSync(sharedDir, 0o755);
  assert.throws(() => openSqliteProof(sharedDir), /private, user-owned directory/);

  const symlink = path.join(root, 'symlink');
  symlinkSync(root, symlink, 'dir');
  assert.throws(() => openSqliteProof(symlink), /private, user-owned directory/);
});
