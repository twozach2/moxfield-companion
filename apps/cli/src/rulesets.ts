import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { rulesetFileSchema, type RulesetFile } from '@moxfield-companion/contracts';
import { invalidInput, notFound, stableStringify } from '@moxfield-companion/domain';
import { isVerifiedRuleset, validateRuleset } from '@moxfield-companion/analysis';

/**
 * Ruleset loader (PLAN.md §10.1): rulesets are reviewed data files; the
 * loader verifies the file's digest, rejects structurally invalid or
 * semantically inconsistent rulesets, and reports whether the ruleset counts
 * as verified (status `reviewed`, no manual-review flag).
 */
export interface LoadedRuleset {
  ruleset: RulesetFile;
  filePath: string;
  verified: boolean;
}

export function rulesetPath(rulesetsDir: string, id: string): string {
  if (!/^[a-z0-9-]+$/.test(id)) {
    throw invalidInput(`invalid ruleset id "${id}"`);
  }
  return path.resolve(rulesetsDir, `${id}.json`);
}

export function loadRuleset(rulesetsDir: string, id: string): LoadedRuleset {
  const file = rulesetPath(rulesetsDir, id);
  if (!fs.existsSync(file)) {
    throw notFound(`ruleset "${id}" not found at ${file}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (cause) {
    throw invalidInput(`ruleset "${id}" is not valid JSON: ${(cause as Error).message}`);
  }
  const parsed = rulesetFileSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw invalidInput(`ruleset "${id}" failed schema validation: ${detail}`);
  }
  const ruleset = parsed.data;
  // Integrity: recompute the digest over the canonical serialization with an
  // empty digest field (same recipe as scripts/generate-rulesets.mjs).
  const recomputed = createHash('sha256')
    .update(stableStringify({ ...ruleset, digest: '' }), 'utf8')
    .digest('hex');
  if (recomputed !== ruleset.digest) {
    throw invalidInput(
      `ruleset "${id}" failed integrity check: digest mismatch (edit via scripts/generate-rulesets.mjs, not by hand)`,
    );
  }
  const issues = validateRuleset(ruleset);
  if (issues.length > 0) {
    const detail = issues.map((i) => `${i.code}: ${i.message}`).join('; ');
    throw invalidInput(`ruleset "${id}" is inconsistent: ${detail}`);
  }
  return { ruleset, filePath: file, verified: isVerifiedRuleset(ruleset) };
}

/** List available ruleset ids (filenames without extension), sorted. */
export function listRulesets(rulesetsDir: string): string[] {
  if (!fs.existsSync(rulesetsDir)) return [];
  return fs
    .readdirSync(rulesetsDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort();
}
