import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@moxfield-companion/domain';
import { assertResolvesInsideDir, loadManifest } from './manifest.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../../fixtures/synthetic');

/**
 * Probe whether a native link kind can actually be created on this host.
 * Windows needs Developer Mode or an elevated token for real symlinks; file
 * symlinks are therefore genuinely unavailable here and the limitation is
 * disclosed by the gated test instead of being silently skipped. Junctions
 * need no privileges on Windows, so they remain available as a real
 * filesystem escape integration.
 */
function probeLinkCapability(
  makeLink: (target: string, link: string) => void,
  verify: (link: string) => boolean,
): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-link-probe-'));
  try {
    const target = path.join(dir, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'probe.txt'), 'probe');
    const link = path.join(dir, 'link');
    try {
      makeLink(target, link);
      return verify(link);
    } catch {
      return false;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let fileSymlinkCapable: boolean | undefined;
function canCreateFileSymlinks(): boolean {
  fileSymlinkCapable ??= probeLinkCapability(
    (target, link) => fs.symlinkSync(target, link, process.platform === 'win32' ? 'file' : 'dir'),
    (link) => fs.statSync(link).isFile(),
  );
  return fileSymlinkCapable;
}

let junctionCapable: boolean | undefined;
function canCreateDirectoryJunctions(): boolean {
  junctionCapable ??= probeLinkCapability(
    (target, link) => fs.symlinkSync(target, link, 'junction'),
    (link) => fs.statSync(link).isDirectory(),
  );
  return junctionCapable;
}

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

  it('rejects symlink escapes out of the manifest directory', async (ctx) => {
    // Disclosure: without Developer Mode or an elevated token, Windows cannot
    // create real file symlinks at all. When that native operation is
    // unavailable this case is skipped with this named reason, and the same
    // rejection boundary stays covered by the junction escape integration and
    // the deterministic realpath-boundary tests below. This is not a
    // capability-only pass: the security logic itself is what those tests
    // exercise.
    ctx.skip(
      !canCreateFileSymlinks(),
      'this host cannot create native file symlinks (Windows requires Developer Mode or an elevated token); the same rejection is covered by the junction escape integration and the deterministic realpath boundary tests',
    );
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

  it('rejects directory-junction escapes out of the manifest directory', async (ctx) => {
    ctx.skip(
      process.platform !== 'win32',
      'junctions are a Windows reparse point; other platforms exercise the same boundary through native symlinks',
    );
    ctx.skip(
      !canCreateDirectoryJunctions(),
      'this host cannot create directory junctions; no available native escape remains to integrate against',
    );
    const dir = makeTempDir();
    const outsideDir = makeTempDir();
    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'Deck\n1 Sol Ring\n');
    // A junction needs no privileges on Windows, so this is a real filesystem
    // escape: the referenced file only exists through the reparse point.
    fs.symlinkSync(outsideDir, path.join(dir, 'linked-decks'), 'junction');
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        decks: [
          {
            localKey: 'sneaky',
            name: 'Sneaky',
            file: 'linked-decks/outside.txt',
            format: 'commander',
          },
        ],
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

describe('manifest realpath boundary (deterministic symlink-escape coverage)', () => {
  // These cases run on every host because they exercise the exact comparison
  // that a resolved symlink escape hits, with no native link creation.
  const label = 'deck "sneaky"';
  const relativeFile = 'link-deck.txt';
  const dir = path.resolve(os.tmpdir(), 'mfc-manifest-boundary');
  const dirPrefix = dir + path.sep;

  it('accepts a resolved path that stays inside the manifest directory', () => {
    expect(() =>
      assertResolvesInsideDir(path.join(dir, 'link-deck.txt'), dirPrefix, label, relativeFile),
    ).not.toThrow();
  });

  it('rejects a resolved path outside the manifest directory', () => {
    const outside = path.resolve(path.dirname(dir), 'outside', relativeFile);
    expect(() => assertResolvesInsideDir(outside, dirPrefix, label, relativeFile)).toThrow(
      `${label}: file "${relativeFile}" resolves outside the manifest directory (symlink escape rejected)`,
    );
  });

  it('rejects sibling directories whose names extend the manifest directory prefix', () => {
    const sibling = path.resolve(`${dir}-evil`, relativeFile);
    expect(() => assertResolvesInsideDir(sibling, dirPrefix, label, relativeFile)).toThrow(
      /symlink escape rejected/,
    );
  });

  it('rejects a resolved path equal to the manifest directory itself', () => {
    expect(() => assertResolvesInsideDir(dir, dirPrefix, label, relativeFile)).toThrow(
      /symlink escape rejected/,
    );
  });
});
