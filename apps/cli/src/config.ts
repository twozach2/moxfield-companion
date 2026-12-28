import dotenv from 'dotenv';
import { invalidInput } from '@moxfield-companion/domain';
import {
  MOXFIELD_MAX_REQUESTS_PER_MINUTE,
  spellbookAdapterConfigFromEnv,
  validateMoxfieldBaseUrl,
  type MoxfieldAdapterConfig,
  type SpellbookAdapterConfig,
} from '@moxfield-companion/providers';

export interface CompanionConfig {
  databasePath: string;
  exportDir: string;
  rulesetId: string;
  rulesetsDir: string;
  gauntlet: GauntletConfig;
}

/**
 * Gauntlet simulation settings (GAUNTLET-PLAN.md §8). Launching the engine
 * is a local-compute action, so it still fails closed: `gauntlet benchmark`
 * refuses to run unless GAUNTLET_ENABLED=true, while read-only commands
 * (doctor, packs list) work regardless.
 */
interface GauntletConfig {
  enabled: boolean;
  /** Pinned Forge install directory (containing the desktop jar + res/). */
  forgeHome: string;
  /** Explicit jar override when the directory holds several builds. */
  forgeJar: string;
  packsDir: string;
  runsDir: string;
  /**
   * Directory holding explicit local readiness review artifacts (JSON).
   * Read-only input for `gauntlet readiness`; reviews are hand-authored —
   * generated classifications or proposals never constitute review.
   */
  reviewsDir: string;
  /**
   * Path to the real Forge fixture-suite evidence artifact (the machine
   * report scripts/test-forge-pilot.sh writes). Read-only input for
   * `gauntlet readiness`; empty means no evidence is loaded, which keeps
   * every reviewed qualification fixture-pending instead of assuming it.
   */
  readinessEvidencePath: string;
  gamesPerBatch: number;
  timeLimitPerGameMs: number;
  memoryMb: number;
  /**
   * CPU count each engine JVM should believe the machine has
   * (FORGE_ACTIVE_PROCESSORS; 0 = JVM default, i.e. every core). Concurrent
   * engine processes size GC and boot thread pools from this number, so
   * parallel runs need it small: eight JVMs that each think they own 16 cores
   * spawn a hundred-plus threads and starve the scheduler. 0 keeps single-run
   * benchmark behavior unchanged.
   */
  forgeActiveProcessors: number;
  /**
   * Maximum concurrent engine processes per benchmark run (GAUNTLET-PLAN.md
   * §5.4). Each worker still plays its batch sequentially inside one JVM;
   * memory use is roughly this × FORGE_MEMORY_MB, so keep workers × memory
   * inside the machine's RAM.
   */
  maxParallelBatches: number;
  /**
   * AI pilot configuration (ADR-0010): engine profile name ('' = engine
   * default) and Monte-Carlo refinement. These change how every seat plays
   * and therefore define an evidence era; the experiment key binds them.
   */
  aiProfile: string;
  aiMonteCarlo: 'off' | 'on' | 'max';
}

/**
 * AI profiles shipped in res/ai on the pinned engine build
 * (2.0.17-SNAPSHOT-12.27; the 12.17 pin this replaces is retained as history
 * in ADR-0008). The engine loads profiles from that directory at
 * runtime; this list is the fail-closed validation surface for FORGE_AI_PROFILE.
 */
const FORGE_AI_PROFILES = [
  'Cautious',
  'Default',
  'Experimental',
  'Hard',
  'Hardest',
  'Reckless',
] as const;

function envEnum<T extends string>(name: string, fallback: T, allowed: readonly T[]): T {
  const raw = (process.env[name] ?? '').trim();
  if (raw === '') {
    return fallback;
  }
  if (!(allowed as readonly string[]).includes(raw)) {
    throw invalidInput(
      `${name}=${raw} is not one of: ${allowed.join(', ')} (keep it empty for the default)`,
    );
  }
  return raw as T;
}

function resolveGauntletConfig(): GauntletConfig {
  const enabled = (process.env.GAUNTLET_ENABLED ?? '').trim().toLowerCase() === 'true';
  const aiProfile = (process.env.FORGE_AI_PROFILE ?? '').trim();
  if (aiProfile !== '' && !(FORGE_AI_PROFILES as readonly string[]).includes(aiProfile)) {
    throw invalidInput(
      `FORGE_AI_PROFILE=${aiProfile} is not one of the profiles shipped in the pinned engine: ${FORGE_AI_PROFILES.join(', ')} (leave empty for the engine default)`,
    );
  }
  return {
    enabled,
    forgeHome: (process.env.FORGE_HOME ?? '').trim(),
    forgeJar: (process.env.FORGE_JAR ?? '').trim(),
    packsDir: (process.env.GAUNTLET_PACKS_DIR ?? '').trim() || 'data/gauntlet/packs',
    runsDir: (process.env.GAUNTLET_RUNS_DIR ?? '').trim() || 'data/gauntlet/runs',
    reviewsDir: (process.env.GAUNTLET_REVIEWS_DIR ?? '').trim() || 'data/gauntlet/reviews',
    readinessEvidencePath: (process.env.GAUNTLET_READINESS_EVIDENCE ?? '').trim(),
    gamesPerBatch: envInt('GAUNTLET_GAMES_PER_BATCH', 50),
    timeLimitPerGameMs: envInt('GAUNTLET_TIME_LIMIT_PER_GAME_MS', 120_000),
    memoryMb: envInt('FORGE_MEMORY_MB', 4096),
    forgeActiveProcessors: envInt('FORGE_ACTIVE_PROCESSORS', 0),
    maxParallelBatches: envInt('GAUNTLET_MAX_PARALLEL_BATCHES', 1),
    aiProfile,
    aiMonteCarlo: envEnum<'off' | 'on' | 'max'>('FORGE_AI_MC', 'off', ['off', 'on', 'max']),
  };
}

/** Provider flags that must stay false until their milestone is implemented. */
const STILL_DISABLED_FLAGS: Array<[string, string]> = [
  ['SCRYFALL_ENABLED', 'M2 (card catalog enrichment)'],
  ['MCP_ENABLED', 'M5 (MCP read tools)'],
];

/**
 * Spellbook runtime gate (PLAN.md §11, M7). Importing the public bulk combo
 * dataset downloads third-party data but discloses nothing; the external
 * estimate-bracket path additionally requires an explicit per-query opt-in
 * flag (`--external`) because sending a deck list to a third party is a
 * separate data disclosure (PLAN.md §11: minimal card list only).
 */
export interface SpellbookRuntime {
  state: 'disabled' | 'blocked' | 'approved';
  reason: string | null;
  adapter: SpellbookAdapterConfig | null;
}

export function resolveSpellbookRuntime(): SpellbookRuntime {
  dotenv.config({ quiet: true });
  const enabled = (process.env.SPELLBOOK_ENABLED ?? '').trim().toLowerCase() === 'true';
  if (!enabled) {
    return { state: 'disabled', reason: null, adapter: null };
  }
  const adapter = spellbookAdapterConfigFromEnv(process.env);
  if (adapter === null) {
    return { state: 'disabled', reason: null, adapter: null };
  }
  return { state: 'approved', reason: null, adapter };
}

export interface MoxfieldRuntime {
  state: 'disabled' | 'blocked' | 'approved';
  reason: string | null;
  adapter: MoxfieldAdapterConfig | null;
  requestsPerMinute: number;
  pageSize: number;
  maxPages: number;
}

function envInt(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  if (raw === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Resolve the Moxfield runtime gate (PLAN.md §4.1): enabling live sync
 * requires written provider permission recorded as MOXFIELD_ACCESS_APPROVED,
 * a configured approved User-Agent, and the account username. Anything less
 * is `blocked` and fails closed.
 */
export function resolveMoxfieldRuntime(): MoxfieldRuntime {
  dotenv.config({ quiet: true });
  const defaults = { requestsPerMinute: 12, pageSize: 100, maxPages: 10 };
  const enabled = (process.env.MOXFIELD_ENABLED ?? '').trim().toLowerCase() === 'true';
  if (!enabled) {
    return { state: 'disabled', reason: null, adapter: null, ...defaults };
  }
  const problems: string[] = [];
  if ((process.env.MOXFIELD_ACCESS_APPROVED ?? '').trim().toLowerCase() !== 'true') {
    problems.push(
      'MOXFIELD_ACCESS_APPROVED=true is not set; set it only after Moxfield confirms permission in writing',
    );
  }
  const userAgent = (process.env.MOXFIELD_APPROVED_USER_AGENT ?? '').trim();
  if (userAgent === '') {
    problems.push('MOXFIELD_APPROVED_USER_AGENT is not configured');
  }
  const username = (process.env.MOXFIELD_USERNAME ?? '').trim();
  if (username === '') {
    problems.push('MOXFIELD_USERNAME is not configured');
  }
  const baseUrl = (process.env.MOXFIELD_BASE_URL ?? '').trim() || 'https://api2.moxfield.com';
  try {
    validateMoxfieldBaseUrl(baseUrl);
  } catch (error) {
    problems.push((error as Error).message);
  }
  const requestsPerMinute = envInt('MOXFIELD_REQUESTS_PER_MINUTE', 12);
  if (requestsPerMinute > MOXFIELD_MAX_REQUESTS_PER_MINUTE) {
    problems.push(
      `MOXFIELD_REQUESTS_PER_MINUTE=${requestsPerMinute} exceeds the provider ceiling of ${MOXFIELD_MAX_REQUESTS_PER_MINUTE} (Moxfield allows at most 1 request/second; see docs/access-policy.md)`,
    );
  }
  if (problems.length > 0) {
    return {
      state: 'blocked',
      reason: `Moxfield live sync is blocked: ${problems.join('; ')}`,
      adapter: null,
      ...defaults,
    };
  }
  return {
    state: 'approved',
    reason: null,
    adapter: {
      baseUrl,
      userAgent,
      username,
      timeoutMs: envInt('MOXFIELD_TIMEOUT_MS', 15000),
    },
    requestsPerMinute,
    pageSize: 100,
    maxPages: envInt('MOXFIELD_MAX_PAGES', 10),
  };
}

/**
 * Load configuration from the environment (and .env when present).
 * Fails closed: enabling a provider that is not implemented and approved is
 * an error, never a silent no-op (PLAN.md §4.1).
 */
export function loadConfig(dbPathOverride?: string): CompanionConfig {
  dotenv.config({ quiet: true });
  for (const [flag, milestone] of STILL_DISABLED_FLAGS) {
    const value = (process.env[flag] ?? '').trim().toLowerCase();
    if (value === 'true' || value === '1') {
      throw invalidInput(
        `${flag}=true is not supported yet; that capability arrives in ${milestone}. Keep the flag false.`,
      );
    }
  }
  const moxfield = resolveMoxfieldRuntime();
  if (moxfield.state === 'blocked') {
    throw invalidInput(
      `${moxfield.reason} (keep MOXFIELD_ENABLED=false to run offline-only commands)`,
    );
  }
  const databasePath =
    dbPathOverride?.trim() || (process.env.DATABASE_PATH ?? '').trim() || 'data/companion.sqlite';
  const exportDir = (process.env.EXPORT_DIR ?? '').trim() || 'exports';
  const rulesetId = (process.env.RULESET_ID ?? '').trim() || 'commander-2026-12-14';
  const rulesetsDir = (process.env.RULESETS_DIR ?? '').trim() || 'rulesets';
  return {
    databasePath,
    exportDir,
    rulesetId,
    rulesetsDir,
    gauntlet: resolveGauntletConfig(),
  };
}
