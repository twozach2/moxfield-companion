import fs from 'node:fs';
import path from 'node:path';
import { invalidInput } from '@moxfield-companion/domain';
import type { LibraryManifest, ManifestDeckEntry } from '@moxfield-companion/contracts';
import { manifestSchema } from '@moxfield-companion/contracts';

export interface ResolvedDeckFile {
  absolutePath: string;
  relativePath: string;
  sourceUpdatedAt: string | null;
  observedAt: string | null;
}

export interface ResolvedManifestEntry {
  entry: ManifestDeckEntry;
  files: ResolvedDeckFile[];
}

export interface LoadedManifest {
  manifest: LibraryManifest;
  dir: string;
  entries: ResolvedManifestEntry[];
}

/**
 * Require a resolved real path to stay beneath the manifest directory.
 *
 * This is the symlink-security boundary: on hosts that can create file
 * symlinks, an escaping link resolves here and is rejected; the deterministic
 * boundary tests and the available-native escape integrations both exercise
 * exactly this comparison. Exported for those tests.
 */
export function assertResolvesInsideDir(
  real: string,
  dirPrefix: string,
  label: string,
  relativeFile: string,
): void {
  if (!real.startsWith(dirPrefix)) {
    throw invalidInput(
      `${label}: file "${relativeFile}" resolves outside the manifest directory (symlink escape rejected)`,
    );
  }
}

function resolveSafeFile(
  dir: string,
  relativeFile: string,
  label: string,
): { absolutePath: string; relativePath: string } {
  const absolute = path.resolve(dir, relativeFile);
  const dirPrefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!absolute.startsWith(dirPrefix)) {
    throw invalidInput(`${label}: file "${relativeFile}" escapes the manifest directory`);
  }
  if (!fs.existsSync(absolute)) {
    throw invalidInput(`${label}: deck file not found: ${relativeFile}`);
  }
  assertResolvesInsideDir(fs.realpathSync(absolute), dirPrefix, label, relativeFile);
  return { absolutePath: absolute, relativePath: path.relative(dir, absolute) };
}

/**
 * Load and validate a project-owned import manifest (PLAN.md §5.3).
 * Deck file paths must stay beneath the manifest directory; path traversal
 * and symlink escapes are rejected for the whole import.
 */
export function loadManifest(manifestPath: string): LoadedManifest {
  const absolute = path.resolve(manifestPath);
  let raw: string;
  try {
    raw = fs.readFileSync(absolute, 'utf8');
  } catch (cause) {
    throw invalidInput(`cannot read manifest "${manifestPath}": ${(cause as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (cause) {
    throw invalidInput(`manifest "${manifestPath}" is not valid JSON: ${(cause as Error).message}`);
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw invalidInput(`manifest "${manifestPath}" failed validation: ${summary}`);
  }
  const manifest = parsed.data;
  const dir = fs.realpathSync(path.dirname(absolute));
  const seenKeys = new Set<string>();
  const entries: ResolvedManifestEntry[] = [];
  for (const entry of manifest.decks) {
    if (entry.file !== undefined && entry.revisions !== undefined) {
      throw invalidInput(`deck "${entry.localKey}": use either "file" or "revisions", not both`);
    }
    if (seenKeys.has(entry.localKey)) {
      throw invalidInput(`duplicate localKey "${entry.localKey}" in manifest`);
    }
    seenKeys.add(entry.localKey);
    const label = `deck "${entry.localKey}"`;
    let files: ResolvedDeckFile[];
    if (entry.revisions !== undefined) {
      files = entry.revisions.map((revision) => {
        const resolved = resolveSafeFile(dir, revision.file, label);
        return {
          absolutePath: resolved.absolutePath,
          relativePath: resolved.relativePath,
          sourceUpdatedAt: revision.sourceUpdatedAt ?? null,
          observedAt: revision.observedAt ?? null,
        };
      });
    } else if (entry.file !== undefined) {
      const resolved = resolveSafeFile(dir, entry.file, label);
      files = [{ ...resolved, sourceUpdatedAt: null, observedAt: null }];
    } else {
      // Placeholder entry: an inventory row without contents yet (PLAN.md §2.4).
      files = [];
    }
    entries.push({ entry, files });
  }
  return { manifest, dir, entries };
}
