import { spawn } from 'node:child_process';
import { internalError, invalidInput } from '@moxfield-companion/domain';
import type { ConverterSlot } from './deckConverter.js';
import {
  buildForgeCardIndex,
  validateForgeDeck,
  type DeckForgeValidation,
  type ForgeCardIndex,
} from './cardsfolder.js';
import { parseSimOutput, type ParsedSimOutput } from './consoleParser.js';
import { assertEngineLayout, resolveEngineLocation, type EngineLocation } from './engineLocator.js';

/**
 * The engine-facing surface (GAUNTLET-PLAN.md §7.4). Every operation is
 * local: no network access, no Moxfield traffic, no secrets in the child
 * environment.
 */
export interface SimulationEngineAdapter {
  /** Resolved engine location (home/jar/version) backing this adapter. */
  readonly engineLocation: EngineLocation;
  /** The pilot configuration every batch from this adapter plays with. */
  readonly pilotOptions: SimPilotOptions;
  /** Only the single-game focal launcher carries a distinct execution era. */
  readonly focalExecution?: { adapterVersion: string; pilotProfile: string };
  probe(): Promise<EngineProbeResult>;
  validateDeck(request: ValidateDeckRequest): Promise<DeckForgeValidation>;
  runBatch(request: RunBatchRequest): Promise<BatchRunResult>;
  stop(): void;
}

export interface EngineProbeResult {
  ok: boolean;
  home: string;
  jar: string;
  /** Build banner string from the deep probe; jar-name fallback otherwise. */
  build: string | null;
  /** Size of the engine's local card database (validation source of truth). */
  cardFiles: number | null;
  detail: string | null;
}

export interface ValidateDeckRequest {
  deckName: string;
  slots: readonly ConverterSlot[];
}

/** Options for one multi-game batch inside a single JVM process. */
export interface RunBatchRequest {
  /** Absolute directory containing the staged .dck files. */
  deckDir: string;
  /** Deck file names in seat order (seat 1 first). */
  deckFiles: string[];
  /** Format path inside the engine (always Commander for this project). */
  format: string;
  games: number;
  /** Seed from the run's schedule; recorded even though the pinned build
   * does not reproduce games from it (Phase 0 finding). */
  seed: number | null;
  /** Wall-clock cap for the whole batch; the engine clock flag is never used. */
  timeoutMs: number;
  /** Durable seat schedule, 1-based. Stock sim ignores it. */
  focalSeat?: number;
  /** Per-slot watchdog for the isolated one-game launcher. */
  timeLimitPerGameMs?: number;
}

export interface BatchRunResult {
  parsed: ParsedSimOutput;
  exitCode: number | null;
  killed: boolean;
  wallMs: number;
  stdout: string;
  stderr: string;
  /** Observed wall-clock expiry in the one-game launcher, not an engine result. */
  slotWatchdogExpired?: boolean;
}

export interface ForgeAdapterOptions {
  forgeHome?: string;
  forgeJar?: string;
  /** JVM max heap in MB (default 4096). */
  memoryMb?: number;
  /**
   * CPU count each JVM should believe the machine has (default: don't set,
   * JVM sees every core). Concurrent engine processes must share the host,
   * and per-JVM defaults otherwise size GC and boot thread pools from the
   * FULL core count: eight JVMs then spawn a hundred-plus scheduler-saturating
   * threads. Two is the measured optimum at parallel 8 on a 16-core host.
   */
  activeProcessors?: number;
  /** Injectable for tests; defaults to node:child_process spawn. */
  spawnFn?: typeof spawn;
  /** Injectable clock for tests. */
  now?: () => number;
  /**
   * AI pilot configuration (ADR-0010): engine profile name (one of the
   * profiles shipped in res/ai on the pinned build, e.g. 'Hardest') or
   * undefined for the engine default. Applies to every seat in the batch.
   */
  aiProfile?: string;
  /** Monte-Carlo search refinement for every batch: off (default), on, max. */
  aiMonteCarlo?: 'off' | 'on' | 'max';
}

/** Pilot flags appended after the base sim arguments (ADR-0010). */
export interface SimPilotOptions {
  /** Engine AI profile name, '' for the engine default. */
  profile: string;
  monteCarlo: 'off' | 'on' | 'max';
}

/** Pure argument builder so the exact engine contract is testable offline. */
export function buildSimArgs(request: RunBatchRequest, pilot?: SimPilotOptions): string[] {
  if (!Number.isInteger(request.games) || request.games <= 0) {
    throw invalidInput(`batch games must be a positive integer, got ${request.games}`);
  }
  if (request.deckFiles.length === 0) {
    throw invalidInput('a batch needs at least one deck file');
  }
  if (request.format.trim() === '') {
    throw invalidInput('batch format is required');
  }
  const args = ['sim', '-f', request.format, '-D', request.deckDir, '-d', ...request.deckFiles];
  args.push('-n', String(request.games));
  if (request.seed !== null) {
    args.push('-S', String(request.seed));
  }
  if (pilot !== undefined && pilot.profile.trim() !== '') {
    // Exactly one profile name for every seat (engine usage: "-a Default
    // Experimental"); profile names are single words in the pinned build.
    const profile = pilot.profile.trim();
    if (!/^[A-Za-z]+$/.test(profile)) {
      throw invalidInput(`AI profile must be a single word, got "${profile}"`);
    }
    args.push('-a', ...request.deckFiles.map(() => profile));
  }
  if (pilot !== undefined && pilot.monteCarlo !== 'off') {
    args.push('-mc', pilot.monteCarlo);
  }
  args.push('-q');
  return args;
}

interface RawProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  killed: boolean;
  wallMs: number;
}

const STOP_GRACE_MS = 5_000;

type Killable = { kill(signal: NodeJS.Signals): boolean };

/** SIGTERM first, then SIGKILL after the grace window. */
export function terminateProcess(target: Killable): NodeJS.Timeout {
  target.kill('SIGTERM');
  const hardTimer = setTimeout(() => target.kill('SIGKILL'), STOP_GRACE_MS);
  hardTimer.unref();
  return hardTimer;
}

/**
 * Forge simulation adapter: spawns one JVM per batch with an argument array
 * (never a shell), enforces its own watchdog (the engine's clock flag
 * fabricates winners, so it is never passed), and parses engine output into
 * structured records for trial recording. Multiple batches may run
 * concurrently; every process is tracked and terminated individually.
 */
export class ForgeSimAdapter implements SimulationEngineAdapter {
  private readonly location: EngineLocation;
  private readonly memoryMb: number;
  private readonly activeProcessors: number | null;
  private readonly aiProfile: string | undefined;
  private readonly aiMonteCarlo: 'off' | 'on' | 'max' | undefined;
  private readonly spawnFn: typeof spawn;
  private readonly now: () => number;
  private cardIndex: ForgeCardIndex | null = null;
  private readonly activeProcesses = new Set<Killable>();

  constructor(options: ForgeAdapterOptions = {}) {
    this.location = resolveEngineLocation({
      forgeHome: options.forgeHome,
      forgeJar: options.forgeJar,
    });
    assertEngineLayout(this.location);
    this.memoryMb = options.memoryMb ?? 4096;
    this.activeProcessors =
      options.activeProcessors !== undefined && options.activeProcessors > 0
        ? Math.floor(options.activeProcessors)
        : null;
    this.aiProfile = options.aiProfile;
    this.aiMonteCarlo = options.aiMonteCarlo;
    this.spawnFn = options.spawnFn ?? spawn;
    this.now = options.now ?? Date.now;
  }

  get engineLocation(): EngineLocation {
    return this.location;
  }

  /** The pilot configuration every batch from this adapter plays with. */
  get pilotOptions(): SimPilotOptions {
    return { profile: this.aiProfile ?? '', monteCarlo: this.aiMonteCarlo ?? 'off' };
  }

  private cardDatabase(): ForgeCardIndex {
    if (this.cardIndex === null) {
      this.cardIndex = buildForgeCardIndex(
        `${this.location.home}/res/cardsfolder`,
        `${this.location.home}/res/editions`,
      );
    }
    return this.cardIndex;
  }

  /**
   * Deep probe: run `sim` with no decks. The engine loads its full card
   * database, prints the exact build banner, and exits 0 without playing
   * anything (verified ~4.7s on the pinned build).
   */
  async probe(): Promise<EngineProbeResult> {
    const base: EngineProbeResult = {
      ok: false,
      home: this.location.home,
      jar: this.location.jar,
      build: this.location.jarVersion,
      cardFiles: null,
      detail: null,
    };
    try {
      const result = await this.spawnJvmAndWait(['sim', '-q'], 120_000);
      const parsed = parseSimOutput(result.stdout, result.stderr);
      const cardDatabase = this.cardDatabase();
      const ok = result.exitCode === 0 && !result.killed;
      return {
        ...base,
        ok,
        build: parsed.engineBuild ?? base.build,
        cardFiles: cardDatabase.fileCount,
        detail: ok
          ? 'engine loads its card database and reports its build'
          : `engine exited with code ${String(result.exitCode)}${result.killed ? ' (watchdog kill)' : ''}`,
      };
    } catch (error) {
      return { ...base, detail: `deep probe failed: ${(error as Error).message}` };
    }
  }

  validateDeck(request: ValidateDeckRequest): Promise<DeckForgeValidation> {
    // Synchronous resolution against the local card database, wrapped in the
    // async adapter contract so callers can treat every operation uniformly.
    return Promise.resolve(validateForgeDeck(this.cardDatabase(), request.deckName, request.slots));
  }

  /** Kill every active engine process (SIGTERM, then SIGKILL). */
  stop(): void {
    for (const process of this.activeProcesses) {
      terminateProcess(process);
    }
  }

  /**
   * Run one multi-game batch. Resolves with everything the engine produced
   * before a watchdog kill; callers classify unfinished games as timeouts.
   * Both output streams are parsed: unsupported-card warnings print on
   * stderr (Phase 0), and the engine-clock marker can appear on stdout.
   */
  async runBatch(request: RunBatchRequest): Promise<BatchRunResult> {
    const pilot: SimPilotOptions | undefined =
      (this.aiProfile !== undefined && this.aiProfile.trim() !== '') ||
      (this.aiMonteCarlo !== undefined && this.aiMonteCarlo !== 'off')
        ? {
            profile: this.aiProfile ?? '',
            monteCarlo: this.aiMonteCarlo ?? 'off',
          }
        : undefined;
    const args = buildSimArgs(request, pilot);
    const result = await this.spawnJvmAndWait(args, request.timeoutMs);
    return { ...result, parsed: parseSimOutput(result.stdout, result.stderr) };
  }

  private spawnJvm(args: string[]): ReturnType<typeof spawn> {
    const jvmFlags = [`-Xmx${this.memoryMb}m`];
    if (this.activeProcessors !== null) {
      jvmFlags.push(`-XX:ActiveProcessorCount=${this.activeProcessors}`);
    }
    return this.spawnFn('java', [...jvmFlags, '-jar', this.location.jar, ...args], {
      cwd: this.location.home,
      // Deliberately empty: the engine gets no secrets, no provider keys.
      env: {},
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
  }

  private spawnJvmAndWait(args: string[], timeoutMs: number): Promise<RawProcessResult> {
    return new Promise((resolve, reject) => {
      const child = this.spawnJvm(args);
      this.activeProcesses.add(child);
      let stdout = '';
      let stderr = '';
      let killed = false;
      const started = this.now();
      // The watchdog terminates only this batch's process; concurrent
      // batches keep theirs.
      const timer = setTimeout(() => {
        killed = true;
        terminateProcess(child);
      }, timeoutMs);
      const release = () => {
        clearTimeout(timer);
        this.activeProcesses.delete(child);
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => {
        release();
        reject(
          internalError(`failed to start the engine process: ${error.message}`, { cause: error }),
        );
      });
      child.on('close', (code) => {
        release();
        resolve({
          stdout,
          stderr,
          exitCode: code,
          killed,
          wallMs: this.now() - started,
        });
      });
    });
  }
}
