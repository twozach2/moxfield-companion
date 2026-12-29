/**
 * Feature-gate (environment flag) audit (policy: AGENTS.md "Conventions",
 * fail-closed gates per PLAN.md §2 and docs/access-policy.md).
 *
 * The repository's "feature flags" are its environment gates. This script
 * keeps that surface honest by cross-checking three sources — runtime code,
 * the declaration layer (config.ts and the provider adapters) and
 * .env.example — and failing CI when they drift:
 *
 *   1. Read-but-undeclared: an env var accessed in runtime code that is
 *      neither declared in the declaration layer nor documented in
 *      .env.example.
 *   2. Declared-but-unconsumed: a declared flag with no runtime reference
 *      outside its declaration file and no boundary justification
 *      (BOUNDARY_FLAGS: fail-closed master gates whose off-check IS their
 *      consumption, and pass-throughs whose value flows onward via a config
 *      field). This is the dead-flag case — e.g. a gate parsed into config
 *      but whose config field nothing reads.
 *   3. Documented-but-unimplemented: a .env.example entry no code reads,
 *      unless acknowledged as future configuration (KNOWN_FUTURE_FLAGS).
 *   4. Bookkeeping drift: a boundary flag that no longer exists in code
 *      (remove it from BOUNDARY_FLAGS), or a KNOWN_FUTURE_FLAGS entry that
 *      code now reads (graduate it out of the exception list).
 *
 * Retiring a gate means removing it from code, .env.example and any
 * allowlist in the same change; this script fails until all three agree.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const DECLARATION_FILES = new Set([
  'apps/cli/src/config.ts',
  'packages/providers/src/spellbook/adapter.ts',
]);

/**
 * Flags whose only runtime reference is their own declaration site, with the
 * reason that is sound. Anything not listed here and not referenced outside
 * its declaration file is reported as dead.
 */
const BOUNDARY_FLAGS = {
  MOXFIELD_ENABLED: 'fail-closed master gate: consumed by the resolveMoxfieldRuntime enabled check',
  SPELLBOOK_ENABLED: 'fail-closed master gate: consumed by spellbookAdapterConfigFromEnv',
  MOXFIELD_ACCESS_APPROVED: 'fail-closed approval validation consumed by resolveMoxfieldRuntime',
  MOXFIELD_APPROVED_USER_AGENT:
    'fail-closed approval validation consumed by resolveMoxfieldRuntime',
  MOXFIELD_USERNAME: 'fail-closed approval validation consumed by resolveMoxfieldRuntime',
  MOXFIELD_BASE_URL:
    'pass-through: validated in resolveMoxfieldRuntime, passed to the sync adapter',
  DATABASE_PATH: 'pass-through: consumed as config.databasePath (db override, openDatabase)',
  EXPORT_DIR: 'pass-through: consumed as config.exportDir (export command)',
  RULESET_ID: 'pass-through: consumed as config.rulesetId (audit, doctor, gauntlet)',
  RULESETS_DIR: 'pass-through: consumed as config.rulesetsDir (audit, doctor, gauntlet)',
  FORGE_AI_PROFILE: 'pass-through: consumed as config.gauntlet.aiProfile (focal pilot)',
  FORGE_HOME: 'pass-through: consumed as config.gauntlet.forgeHome (engine locator)',
  FORGE_JAR: 'pass-through: consumed as config.gauntlet.forgeJar (engine locator)',
  GAUNTLET_PACKS_DIR: 'pass-through: consumed as config.gauntlet.packsDir',
  GAUNTLET_RUNS_DIR: 'pass-through: consumed as config.gauntlet.runsDir',
  GAUNTLET_REVIEWS_DIR: 'pass-through: consumed as config.gauntlet.reviewsDir (readiness)',
  GAUNTLET_READINESS_EVIDENCE:
    'pass-through: consumed as config.gauntlet.readinessEvidencePath (readiness)',
  GAUNTLET_GAMES_PER_BATCH: 'pass-through: consumed as config.gauntlet.gamesPerBatch',
  GAUNTLET_TIME_LIMIT_PER_GAME_MS: 'pass-through: consumed as config.gauntlet.timeLimitPerGameMs',
  FORGE_MEMORY_MB: 'pass-through: consumed as config.gauntlet.memoryMb',
  FORGE_ACTIVE_PROCESSORS: 'pass-through: consumed as config.gauntlet.forgeActiveProcessors',
  GAUNTLET_MAX_PARALLEL_BATCHES: 'pass-through: consumed as config.gauntlet.maxParallelBatches',
  FORGE_AI_MC: 'pass-through: consumed as config.gauntlet.aiMonteCarlo (ADR-0010)',
  SPELLBOOK_BASE_URL: 'pass-through: consumed by spellbookAdapterConfigFromEnv',
  SPELLBOOK_API_URL: 'pass-through: consumed by spellbookAdapterConfigFromEnv',
  SPELLBOOK_USER_AGENT: 'pass-through: consumed by spellbookAdapterConfigFromEnv',
  SPELLBOOK_TIMEOUT_MS: 'pass-through: consumed by spellbookAdapterConfigFromEnv',
  MOXFIELD_TIMEOUT_MS: 'pass-through: consumed as the sync adapter request timeout',
  MOXFIELD_MAX_PAGES: 'pass-through: consumed as the sync adapter page cap',
};

/**
 * Standard OS environment variables that runtime code may read (e.g. tests
 * simulating a Unix home layout). They are platform surface, not feature
 * gates, and are exempt from the declaration requirement.
 */
const OS_STANDARD_ENV = new Set([
  'HOME',
  'PATH',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'LANG',
  'TZ',
  'SHELL',
  'USERNAME',
  'COMPUTERNAME',
  'OS',
]);

/**
 * .env.example entries that are acknowledged future configuration: documented
 * ahead of their milestone, not yet read by any code. Each entry needs a
 * reason pointing at the plan; graduate entries out of this list (and delete
 * or wire the flag) when the milestone lands.
 */
const KNOWN_FUTURE_FLAGS = {
  MOXFIELD_CONCURRENCY:
    'documented for the M3 sync engine; the rate limiter currently floors spacing instead (PLAN.md §7)',
  MOXFIELD_SYNC_INTERVAL_HOURS:
    'documented for the M3 refresh scheduler; not yet read (PLAN.md §7)',
  SCRYFALL_USER_AGENT: 'future M2 catalog enrichment configuration (PLAN.md §5)',
  SCRYFALL_REQUESTS_PER_SECOND: 'future M2 catalog enrichment configuration (PLAN.md §5)',
  HTTP_HOST: 'future M6 REST API configuration (DESKTOP-PLAN.md)',
  HTTP_PORT: 'future M6 REST API configuration (DESKTOP-PLAN.md)',
  MCP_TRANSPORT: 'future M5 MCP transport configuration (PLAN.md §10)',
  MCP_PUBLIC_URL: 'future M5 MCP transport configuration (PLAN.md §10)',
  MCP_AUTH_ISSUER: 'future M5 MCP auth configuration (PLAN.md §10)',
  MCP_AUTH_AUDIENCE: 'future M5 MCP auth configuration (PLAN.md §10)',
};

const ENV_ACCESS_PATTERNS = [
  /\b(?:process\.)?env\.([A-Z][A-Z0-9_]*)/g,
  /\b(?:process\.)?env\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g,
  /\benv(?:Int|Enum)(?:<[^>]*>)?\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
  /\bstubEnv\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
];
const MILESTONE_HELD_BLOCK = /const STILL_DISABLED_FLAGS[\s\S]*?\];/;

const trackedFiles = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
  .split('\n')
  .map((file) => file.trim())
  .filter((file) => /\.(ts|tsx|js|mjs|cjs)$/.test(file));

/**
 * Assignment targets (`env.FLAG = value`) are writes that provide a value to
 * the environment (e.g. test fixtures seeding a child process); they are not
 * gate consumption. The audit tracks reads only.
 */
function isAssignmentTarget(content, match) {
  const rest = content.slice(match.index + match[0].length);
  const assignment = /^\s*=(?!=)/.exec(rest);
  return assignment !== null;
}

/** flag -> set of runtime files that access it. */
const envAccessRefs = new Map();
for (const file of trackedFiles) {
  const content = readFileSync(file, 'utf8');
  for (const pattern of ENV_ACCESS_PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      if (isAssignmentTarget(content, match)) {
        continue;
      }
      const flag = match[1];
      if (OS_STANDARD_ENV.has(flag)) {
        continue;
      }
      if (!envAccessRefs.has(flag)) {
        envAccessRefs.set(flag, new Set());
      }
      envAccessRefs.get(flag).add(file);
    }
  }
}

// Milestone-held flags live behind dynamic `process.env[flag]` access in the
// STILL_DISABLED_FLAGS table; recover their names from that block.
const configContent = readFileSync('apps/cli/src/config.ts', 'utf8');
const milestoneHeld = new Set();
const heldBlock = MILESTONE_HELD_BLOCK.exec(configContent)?.[0] ?? '';
for (const match of heldBlock.matchAll(/\[\s*'([A-Z][A-Z0-9_]*)'\s*,/g)) {
  milestoneHeld.add(match[1]);
}

const declarationLayerFlags = new Set(milestoneHeld);
for (const [flag, files] of envAccessRefs) {
  for (const file of files) {
    if (DECLARATION_FILES.has(file)) {
      declarationLayerFlags.add(flag);
      break;
    }
  }
}

const exampleNames = new Set();
for (const line of readFileSync('.env.example', 'utf8').split(/\r?\n/)) {
  const match = /^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line);
  if (match) {
    exampleNames.add(match[1]);
  }
}

const violations = [];

// 1. Read-but-undeclared: env accesses outside the declaration layer that are
// neither declared there, milestone-held, nor documented in .env.example.
for (const [flag, files] of envAccessRefs) {
  const outsideOnly = [...files].every((file) => !DECLARATION_FILES.has(file));
  if (outsideOnly && !declarationLayerFlags.has(flag) && !exampleNames.has(flag)) {
    violations.push(
      `env var ${flag} is read in ${[...files].join(', ')} but never declared in the config/adapter layer or documented in .env.example`,
    );
  }
}

// 2. Declared-but-unconsumed (the dead-flag case). Milestone-held gates are
// exempt: their consumption IS the dynamic fail-closed check in config.ts.
for (const flag of declarationLayerFlags) {
  const files = envAccessRefs.get(flag) ?? new Set();
  const outside = [...files].filter((file) => !DECLARATION_FILES.has(file));
  if (outside.length === 0 && !BOUNDARY_FLAGS[flag] && !milestoneHeld.has(flag)) {
    violations.push(
      `flag ${flag} is declared in the config/adapter layer but never consumed outside it; wire it through, retire it, or justify it in BOUNDARY_FLAGS`,
    );
  }
}

// 3. Documented-but-unimplemented. Milestone-held gates are exempt: the
// config loader reads them dynamically (process.env[flag]) precisely so it
// can refuse them until their milestone lands.
for (const name of exampleNames) {
  if (!envAccessRefs.has(name) && !KNOWN_FUTURE_FLAGS[name] && !milestoneHeld.has(name)) {
    violations.push(
      `.env.example documents ${name} but no code reads it; implement it, remove the entry, or acknowledge it in KNOWN_FUTURE_FLAGS`,
    );
  }
}

// 4. Bookkeeping drift.
for (const flag of Object.keys(BOUNDARY_FLAGS)) {
  if (!declarationLayerFlags.has(flag)) {
    violations.push(
      `BOUNDARY_FLAGS lists ${flag} but it is no longer declared in the config/adapter layer; remove the stale entry`,
    );
  }
}
for (const flag of Object.keys(KNOWN_FUTURE_FLAGS)) {
  if (envAccessRefs.has(flag)) {
    violations.push(
      `KNOWN_FUTURE_FLAGS lists ${flag} but code now reads it; graduate it out of the exception list`,
    );
  }
}

if (violations.length > 0) {
  console.error('Feature-gate audit failed (policy: AGENTS.md "Conventions"):');
  for (const violation of violations) {
    console.error(`  - ${violation}`);
  }
  process.exit(1);
}
console.log(
  `Feature-gate audit OK: ${declarationLayerFlags.size} declared flags, ` +
    `${Object.keys(BOUNDARY_FLAGS).length} boundary-justified, ` +
    `${Object.keys(KNOWN_FUTURE_FLAGS).length} acknowledged future, ` +
    `${exampleNames.size} documented in .env.example, 0 drift.`,
);
