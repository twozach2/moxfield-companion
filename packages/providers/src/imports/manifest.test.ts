import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@moxfield-companion/domain';
import { assertResolvesInsideDir, loadManifest } from './manifest.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../../fixtures/synthetic');

/**
 * Errnos that recognize a genuine "this host cannot create this native link
 * kind" condition: privilege/Developer-Mode restrictions (EPERM/EACCES),
 * filesystems without link support (ENOTSUP/EOPNOTSUPP) and platforms without
 * the syscall (ENOSYS). Only these may be disclosed as a capability limit;
 * any other failure describes a broken host environment and must propagate.
 */
const RECOGNIZED_UNAVAILABLE_CODES = new Set([
  'EPERM',
  'EACCES',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
]);

/** The result of probing one native link kind on this host. */
interface LinkProbeOutcome {
  /** Whether the native link kind is genuinely creatable and resolvable here. */
  capable: boolean;
  /** The recognized errno that established unavailability, when not capable. */
  unavailableCode?: string;
}

/** One native link kind's probe: target shape, creation call and verification. */
interface LinkProbeSpec {
  /** Create the link target with the kind the link requires; return its path. */
  makeTarget: (dir: string) => string;
  /** Create the native link; a recognized unavailability errno ends the probe. */
  makeLink: (target: string, link: string) => void;
  /** Confirm the created link genuinely resolves to the intended target. */
  verify: (link: string) => boolean;
}

/**
 * Probe whether a native link kind can actually be created and resolved on
 * this host.
 *
 * Windows needs Developer Mode or an elevated token for real symlinks; where
 * that genuinely applies the gated tests disclose it instead of silently
 * skipping. Junctions need no privileges on Windows, so they remain available
 * as a real filesystem escape integration. The probe must agree with reality:
 * a recognized creation errno is the only "unavailable" outcome, while
 * unexpected creation errors and verification failures propagate — they
 * describe a broken host, not a native limitation, and skipping on them would
 * hide real failures.
 */
function probeLinkCapability(spec: LinkProbeSpec): LinkProbeOutcome {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-link-probe-'));
  try {
    const target = spec.makeTarget(dir);
    const link = path.join(dir, 'link');
    try {
      spec.makeLink(target, link);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (typeof code === 'string' && RECOGNIZED_UNAVAILABLE_CODES.has(code)) {
        return { capable: false, unavailableCode: code };
      }
      throw cause;
    }
    if (!spec.verify(link)) {
      throw new Error(
        `native link capability probe created "${link}" but verification failed; ` +
          'this is an environment failure, not a genuine native-creation limitation',
      );
    }
    return { capable: true };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** File-symlink probe: a real regular-file target and the native file link. */
const FILE_SYMLINK_PROBE: LinkProbeSpec = {
  // A real file symlink points at a regular file: probe exactly that shape.
  // (The original probe created a directory target and then required
  // isFile(), which misreported capable hosts as unable to create links.)
  makeTarget: (dir) => {
    const target = path.join(dir, 'target.txt');
    fs.writeFileSync(target, 'probe');
    return target;
  },
  makeLink: (target, link) => fs.symlinkSync(target, link, 'file'),
  verify: (link) => fs.statSync(link).isFile() && fs.readFileSync(link, 'utf8') === 'probe',
};

/** Junction probe: a directory target whose contents resolve through the link. */
const JUNCTION_PROBE: LinkProbeSpec = {
  makeTarget: (dir) => {
    const target = path.join(dir, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'probe.txt'), 'probe');
    return target;
  },
  makeLink: (target, link) => fs.symlinkSync(target, link, 'junction'),
  verify: (link) =>
    fs.statSync(link).isDirectory() &&
    fs.readFileSync(path.join(link, 'probe.txt'), 'utf8') === 'probe',
};

let fileSymlinkProbe: LinkProbeOutcome | undefined;
function canCreateFileSymlinks(): LinkProbeOutcome {
  fileSymlinkProbe ??= probeLinkCapability(FILE_SYMLINK_PROBE);
  return fileSymlinkProbe;
}

let junctionProbe: LinkProbeOutcome | undefined;
function canCreateDirectoryJunctions(): LinkProbeOutcome {
  junctionProbe ??= probeLinkCapability(JUNCTION_PROBE);
  return junctionProbe;
}

// Shared owned-temporary management: every scratch directory is removed after
// each test, including the deterministic probe-policy cases at the bottom.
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

describe('loadManifest', () => {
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
    const dir = makeTempDir('mfc-manifest-');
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
    // create real file symlinks at all. The probe reports unavailable only
    // for a recognized genuine creation limitation, with the observed errno
    // named in the skip reason; unexpected creation errors and verification
    // failures fail the suite rather than skipping, so this gate can never
    // silently drop the supported-platform rejection assertion. Where the
    // native operation is unavailable, the same rejection boundary stays
    // covered by the junction escape integration and the deterministic
    // realpath-boundary tests below — not by a capability probe.
    const probe = canCreateFileSymlinks();
    ctx.skip(
      !probe.capable,
      `this host cannot create native file symlinks (creation failed with ${probe.unavailableCode}; Windows requires Developer Mode or an elevated token); the same rejection is covered by the junction escape integration and the deterministic realpath boundary tests`,
    );
    const dir = makeTempDir('mfc-manifest-');
    const outsideDir = makeTempDir('mfc-manifest-');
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
    const probe = canCreateDirectoryJunctions();
    ctx.skip(
      !probe.capable,
      `this host cannot create directory junctions (creation failed with ${probe.unavailableCode}); no available native escape remains to integrate against`,
    );
    const dir = makeTempDir('mfc-manifest-');
    const outsideDir = makeTempDir('mfc-manifest-');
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
    const dir = makeTempDir('mfc-manifest-');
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
    const dir = makeTempDir('mfc-manifest-');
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
    const dir = makeTempDir('mfc-manifest-');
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

describe('native link capability probe (deterministic disclosure policy)', () => {
  // These cases run on every host. The original probe created a directory
  // target and then required isFile(), so it misreported capable hosts as
  // unable to create file symlinks, and its broad catch turned unexpected
  // creation errors and verification failures into capability skips. The
  // target shapes below pin the corrected probe shapes, and the remaining
  // cases pin the disclosure policy with link creation injected, so the
  // policy is verified even where the native operation is genuinely
  // unavailable.

  function probeWith(overrides: Partial<LinkProbeSpec>): LinkProbeOutcome {
    return probeLinkCapability({ ...FILE_SYMLINK_PROBE, ...overrides });
  }

  it('probes file symlinks against a regular-file target', () => {
    const target = FILE_SYMLINK_PROBE.makeTarget(makeTempDir('mfc-link-probe-policy-'));
    expect(fs.statSync(target).isFile()).toBe(true);
  });

  it('probes junctions against a directory target holding resolvable content', () => {
    const target = JUNCTION_PROBE.makeTarget(makeTempDir('mfc-link-probe-policy-'));
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(target, 'probe.txt'), 'utf8')).toBe('probe');
  });

  it('reports success only when the created link genuinely verifies', () => {
    // Stand-in for link creation: materialize the same regular-file content
    // at the link path so the probe's real verification runs on every host,
    // including hosts where native link creation is unavailable. A probe
    // against a regular-file target verifies true here; the old directory
    // target could not, which was the false-incapability defect.
    const fileOutcome = probeWith({ makeLink: (target, link) => fs.cpSync(target, link) });
    expect(fileOutcome).toEqual({ capable: true });
    const junctionOutcome = probeLinkCapability({
      ...JUNCTION_PROBE,
      makeLink: (target, link) => fs.cpSync(target, link, { recursive: true }),
    });
    expect(junctionOutcome).toEqual({ capable: true });
  });

  it('discloses unavailability only for recognized genuine creation errnos', () => {
    for (const code of RECOGNIZED_UNAVAILABLE_CODES) {
      const denied = Object.assign(new Error(`denied: ${code}`), { code });
      expect(
        probeWith({
          makeLink: () => {
            throw denied;
          },
        }),
      ).toEqual({
        capable: false,
        unavailableCode: code,
      });
    }
  });

  it('propagates unexpected creation errors instead of disclosing a capability limit', () => {
    const unexpected = Object.assign(new Error('disk failure'), { code: 'EIO' });
    expect(() =>
      probeWith({
        makeLink: () => {
          throw unexpected;
        },
      }),
    ).toThrow(/disk failure/);
    const unclassified = new Error('exploded without an errno');
    expect(() =>
      probeWith({
        makeLink: () => {
          throw unclassified;
        },
      }),
    ).toThrow(/exploded without an errno/);
  });

  it('propagates verification failures instead of skipping', () => {
    expect(() => probeWith({ makeLink: () => undefined, verify: () => false })).toThrow(
      /verification failed/,
    );
    expect(() =>
      probeWith({
        makeLink: () => undefined,
        verify: () => {
          throw new Error('verify exploded');
        },
      }),
    ).toThrow(/verify exploded/);
  });
});
