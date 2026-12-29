import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@moxfield-companion/domain';
import { linkDirectory } from './dirLink.js';

describe('linkDirectory', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('exposes the frozen target directory through a real resolvable link', () => {
    const target = makeTempDir('mfc-link-target-');
    const owner = makeTempDir('mfc-link-owner-');
    fs.writeFileSync(path.join(target, 'cardsfolder.zip'), 'frozen resources');
    const link = path.join(owner, 'res');
    linkDirectory(target, link);
    // The link resolves to the exact target directory, not a copy.
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(target));
    expect(fs.readFileSync(path.join(link, 'cardsfolder.zip'), 'utf8')).toBe('frozen resources');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('refuses an unexpected preexisting link path without replacing it', () => {
    const target = makeTempDir('mfc-link-target-');
    const owner = makeTempDir('mfc-link-owner-');
    const link = path.join(owner, 'res');
    fs.writeFileSync(link, 'unexpected occupant');
    expect(() => linkDirectory(target, link)).toThrow(AppError);
    expect(() => linkDirectory(target, link)).toThrow(/already exists/);
    expect(fs.readFileSync(link, 'utf8')).toBe('unexpected occupant');
  });

  it('refuses a dangling link path that exists only as a reparse point', () => {
    const owner = makeTempDir('mfc-link-owner-');
    const link = path.join(owner, 'dangling');
    // A junction (Windows) or directory symlink (POSIX) may dangle; the link
    // helper must still refuse to replace it even though existsSync misses it.
    fs.symlinkSync(
      path.join(owner, 'missing-target'),
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const target = makeTempDir('mfc-link-target-');
    expect(() => linkDirectory(target, link)).toThrow(/already exists/);
    expect(fs.readlinkSync(link)).toBeDefined();
  });

  it('refuses a missing or non-directory target and creates no link', () => {
    const owner = makeTempDir('mfc-link-owner-');
    const missing = path.join(owner, 'missing-target');
    const link = path.join(owner, 'res');
    expect(() => linkDirectory(missing, link)).toThrow(/unreadable/);
    const fileTarget = path.join(owner, 'plain.txt');
    fs.writeFileSync(fileTarget, 'not a directory');
    expect(() => linkDirectory(fileTarget, link)).toThrow(/not a directory/);
    expect(fs.existsSync(link)).toBe(false);
  });

  it('removing the owning scratch directory deletes only the link, never the target', () => {
    const target = makeTempDir('mfc-link-target-');
    const owner = makeTempDir('mfc-link-owner-');
    fs.mkdirSync(path.join(target, 'cardsfolder'), { recursive: true });
    fs.writeFileSync(path.join(target, 'cardsfolder', 'sample'), 'engine resource');
    const link = path.join(owner, 'res');
    linkDirectory(target, link);
    // What runBatch's finally-block does to its scratch directory.
    fs.rmSync(owner, { recursive: true, force: true });
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(path.join(owner))).toBe(false);
    // The shared frozen target must survive untouched.
    expect(fs.readFileSync(path.join(target, 'cardsfolder', 'sample'), 'utf8')).toBe(
      'engine resource',
    );
  });
});
