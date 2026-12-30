import fs from 'node:fs';
import path from 'node:path';
import type { GauntletPackManifest } from '@moxfield-companion/contracts';
import { gauntletPackManifestSchema } from '@moxfield-companion/contracts';
import { packManifestDigest } from '@moxfield-companion/simulation';

/**
 * Shared benchmark-pack manifest loading for the gauntlet commands (enqueue,
 * preview, packs list): read-and-validate one pack manifest file, with the
 * canonical digest (from @moxfield-companion/simulation, the same function
 * the enqueue path has always bound) that pins experiments to the exact
 * frozen plan. Failures come back as structured error text so callers
 * refuse with precise messages instead of throwing mid-collection.
 */

/** Read and validate one pack manifest file; returns parse errors as text. */
export function readPackManifest(
  filePath: string,
): { manifest: GauntletPackManifest; digest: string } | { error: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    return { error: `cannot read manifest ${(error as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { error: `manifest is not valid JSON: ${(error as Error).message}` };
  }
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    'league' in parsed &&
    parsed.league === 'competitive'
  ) {
    return { error: 'competitive match manifests are not runnable reference packs' };
  }
  const check = gauntletPackManifestSchema.safeParse(parsed);
  if (!check.success) {
    return {
      error: `manifest fails schema: ${check.error.issues.map((i) => i.path.join('.')).join(', ') || check.error.message}`,
    };
  }
  return { manifest: check.data, digest: packManifestDigest(raw) };
}

export function listPackManifests(
  packsDir: string,
): Array<
  { file: string; manifest: GauntletPackManifest; digest: string } | { file: string; error: string }
> {
  const results: Array<
    | { file: string; manifest: GauntletPackManifest; digest: string }
    | { file: string; error: string }
  > = [];
  let entries: string[] = [];
  if (fs.existsSync(packsDir)) {
    entries = fs.readdirSync(packsDir).filter((name) => name.endsWith('.json'));
  }
  for (const name of entries) {
    const filePath = path.join(packsDir, name);
    const outcome = readPackManifest(filePath);
    if ('error' in outcome) {
      results.push({ file: filePath, error: outcome.error });
    } else {
      results.push({ file: filePath, ...outcome });
    }
  }
  return results;
}
