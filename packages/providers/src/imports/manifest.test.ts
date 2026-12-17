import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@moxfield-companion/domain';
import { loadManifest } from './manifest.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../../fixtures/synthetic');

describe('loadManifest', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-manifest-'));
    tempDirs.push(dir);
    return dir;
  }

  it('loads the synthetic fixture manifest and resolves deck file paths', () => {
    const loaded = loadManifest(path.join(FIXTURE_DIR, 'manifest.json'));
    expect(loaded.manifest.schemaVersion).toBe(1);
    expect(loaded.manifest.expectedDeckCount).toBe(3);
    expect(loaded.entries).toHaveLength(3);
    const sunfall = loaded.entries.find((entry) => entry.entry.localKey === 'sunfall-vanguard');
    expect(sunfall?.files).toHaveLength(2);
    expect(sunfall?.files[0]?.sourceUpdatedAt).toBe('2026-11-02T10:00:00Z');
    expect(fs.existsSync(sunfall?.files[0]?.absolutePath ?? '')).toBe(true);
  });

  it('rejects path traversal out of the manifest directory', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'deck.txt'), 'Deck\n1 Sol Ring\n');
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        decks: [
          { localKey: 'escape', name: 'Escape', file: '../outside.txt', format: 'commander' },
        ],
      }),
    );
    expect(() => loadManifest(path.join(dir, 'manifest.json'))).toThrow(
      /escapes the manifest directory/,
    );
  });

  it('rejects symlink escapes out of the manifest directory', () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir();
    const outsideFile = path.join(outsideDir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'Deck\n1 Sol Ring\n');
    fs.symlinkSync(outsideFile, path.join(dir, 'link-deck.txt'));
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        decks: [{ localKey: 'sneaky', name: 'Sneaky', file: 'link-deck.txt', format: 'commander' }],
      }),
    );
    expect(() => loadManifest(path.join(dir, 'manifest.json'))).toThrow(/symlink escape rejected/);
  });

  it('rejects missing deck files with the offending deck named', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        decks: [{ localKey: 'ghost-file', name: 'Ghost', file: 'nope.txt', format: 'commander' }],
      }),
    );
    expect(() => loadManifest(path.join(dir, 'manifest.json'))).toThrow(AppError);
    expect(() => loadManifest(path.join(dir, 'manifest.json'))).toThrow(/ghost-file/);
  });

  it('rejects duplicate local keys and ambiguous file declarations', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'deck.txt'), 'Deck\n1 Sol Ring\n');
    const base = { schemaVersion: 1 };
    fs.writeFileSync(
      path.join(dir, 'dup.json'),
      JSON.stringify({
        ...base,
        decks: [
          { localKey: 'same', name: 'A', file: 'deck.txt', format: 'commander' },
          { localKey: 'same', name: 'B', file: 'deck.txt', format: 'commander' },
        ],
      }),
    );
    expect(() => loadManifest(path.join(dir, 'dup.json'))).toThrow(/duplicate localKey/);
    fs.writeFileSync(
      path.join(dir, 'both.json'),
      JSON.stringify({
        ...base,
        decks: [
          {
            localKey: 'both',
            name: 'Both',
            file: 'deck.txt',
            revisions: [{ file: 'deck.txt' }],
            format: 'commander',
          },
        ],
      }),
    );
    expect(() => loadManifest(path.join(dir, 'both.json'))).toThrow(/either "file" or "revisions"/);
  });

  it('rejects unknown schema versions and malformed manifests', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'bad-version.json'),
      JSON.stringify({ schemaVersion: 99, decks: [] }),
    );
    expect(() => loadManifest(path.join(dir, 'bad-version.json'))).toThrow(AppError);
    fs.writeFileSync(path.join(dir, 'not-json.json'), 'not json at all');
    expect(() => loadManifest(path.join(dir, 'not-json.json'))).toThrow(/not valid JSON/);
    expect(() => loadManifest(path.join(dir, 'does-not-exist.json'))).toThrow(
      /cannot read manifest/,
    );
  });
});
