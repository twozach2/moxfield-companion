import dotenv from 'dotenv';
import { invalidInput } from '@moxfield-companion/domain';

export interface CompanionConfig {
  databasePath: string;
  exportDir: string;
  logLevel: string;
  rulesetId: string;
}

/** Provider flags that must stay false until their milestone is implemented. */
const DISABLED_PROVIDER_FLAGS: Array<[string, string]> = [
  ['MOXFIELD_ENABLED', 'M3 (approved library sync)'],
  ['SCRYFALL_ENABLED', 'M2 (card catalog enrichment)'],
  ['SPELLBOOK_ENABLED', 'M7 (external combo analysis)'],
  ['MCP_ENABLED', 'M5 (MCP read tools)'],
];

/**
 * Load configuration from the environment (and .env when present).
 * Fails closed: enabling a provider that M1 does not implement is an error,
 * never a silent no-op (PLAN.md §4.1).
 */
export function loadConfig(dbPathOverride?: string): CompanionConfig {
  dotenv.config({ quiet: true });
  for (const [flag, milestone] of DISABLED_PROVIDER_FLAGS) {
    const value = (process.env[flag] ?? '').trim().toLowerCase();
    if (value === 'true' || value === '1') {
      throw invalidInput(
        `${flag}=true is not supported in M1 (local import/export only); that capability arrives in ${milestone}. Keep the flag false.`,
      );
    }
  }
  const databasePath =
    dbPathOverride?.trim() || (process.env.DATABASE_PATH ?? '').trim() || 'data/companion.sqlite';
  const exportDir = (process.env.EXPORT_DIR ?? '').trim() || 'exports';
  const logLevel = (process.env.LOG_LEVEL ?? '').trim() || 'info';
  const rulesetId = (process.env.RULESET_ID ?? '').trim() || 'commander-2026-12-14';
  return { databasePath, exportDir, logLevel, rulesetId };
}
