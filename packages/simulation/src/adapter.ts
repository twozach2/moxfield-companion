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
}

export interface BatchRunResult {
  parsed: ParsedSimOutput;
  exitCode: number | null;
  killed: boolean;
  wallMs: number;
  stdout: string;
  stderr: string;
}

export interface ForgeAdapterOptions {
  forgeHome?: string;
  forgeJar?: string;
  /** JVM max heap in MB (default 4096). */
  memoryMb?: number;
  /** Injectable for tests; defaults to node:child_process spawn. */
  spawnFn?: typeof spawn;
  /** Injectable clock for tests. */
  now?: () => number;
}

/** Pure argument builder so the exact engine contract is testable offline. */
export function buildSimArgs(request: RunBatchRequest): string[] {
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

/**
 * Forge simulation adapter: spawns one JVM per batch with an argument array
 * (never a shell), enforces its own watchdog (the engine's clock flag
 * fabricates winners, so it is never passed), and parses engine output into
 * structured records for trial recording.
 */
export class ForgeSimAdapter implements SimulationEngineAdapter {
  private readonly location: EngineLocation;
  private readonly memoryMb: number;
  private readonly spawnFn: typeof spawn;
  private readonly now: () => number;
  private cardIndex: ForgeCardIndex | null = null;
  private active: { kill(signal: NodeJS.Signals): boolean } | null = null;

  constructor(options: ForgeAdapterOptions = {}) {
    this.location = resolveEngineLocation({
      forgeHome: options.forgeHome,
      forgeJar: options.forgeJar,
    });
    assertEngineLayout(this.location);
    this.memoryMb = options.memoryMb ?? 4096;
    this.spawnFn = options.spawnFn ?? spawn;
    this.now = options.now ?? Date.now;
  }

  get engineLocation(): EngineLocation {
    return this.location;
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
      const parsed = parseSimOutput(result.stdout);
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

  /** Kill the active engine process, if any (SIGTERM, then SIGKILL). */
  stop(): void {
    const active = this.active;
    if (active === null) {
      return;
    }
    active.kill('SIGTERM');
    const hardTimer = setTimeout(() => active.kill('SIGKILL'), STOP_GRACE_MS);
    hardTimer.unref();
  }

  /**
   * Run one multi-game batch. Resolves with everything the engine produced
   * before a watchdog kill; callers classify unfinished games as timeouts.
   */
  async runBatch(request: RunBatchRequest): Promise<BatchRunResult> {
    const args = buildSimArgs(request);
    const result = await this.spawnJvmAndWait(args, request.timeoutMs);
    return { ...result, parsed: parseSimOutput(result.stdout) };
  }

  private spawnJvm(args: string[]): ReturnType<typeof spawn> {
    return this.spawnFn('java', [`-Xmx${this.memoryMb}m`, '-jar', this.location.jar, ...args], {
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
      let stdout = '';
      let stderr = '';
      let killed = false;
      const started = this.now();
      const timer = setTimeout(() => {
        killed = true;
        this.stop();
      }, timeoutMs);
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        this.active = null;
        reject(
          internalError(`failed to start the engine process: ${error.message}`, { cause: error }),
        );
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        this.active = null;
        resolve({
          stdout,
          stderr,
          exitCode: code,
          killed,
          wallMs: this.now() - started,
        });
      });
      this.active = child;
    });
  }
}
