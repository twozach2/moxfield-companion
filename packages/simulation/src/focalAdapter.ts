import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { forgeFocalResultSchema } from '@moxfield-companion/contracts';
import {
  compareStrings,
  invalidInput,
  sha256Hex,
  stableStringify,
} from '@moxfield-companion/domain';
import {
  ForgeSimAdapter,
  terminateProcess,
  type BatchRunResult,
  type ForgeAdapterOptions,
  type RunBatchRequest,
  type SimulationEngineAdapter,
} from './adapter.js';
import { linkDirectory } from './dirLink.js';
import type { EngineLocation } from './engineLocator.js';

export type FocalArm = 'stock' | 'custom';
interface FocalOptions extends ForgeAdapterOptions {
  arm: FocalArm;
  launcherJar: string;
  recipeFile?: string;
}

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_RECIPES_BYTES = 16 * 1024;
const ENTRY = 'companion.forgepilot.PilotMatch';

/**
 * The pinned candidate engine the focal launcher requires (mission-approved
 * Forge 2.0.17-SNAPSHOT-12.27; the 12.17 pin this replaces survives only as
 * history in ADR-0008 and phase-0 findings). Readiness binds reviews and
 * evidence against these constants; the adapter refuses any other build.
 */
export const GAUNTLET_PINNED_ENGINE_VERSION = '2.0.17-SNAPSHOT';
export const GAUNTLET_PINNED_ENGINE_BUILD = '2026-12-27 18:13:59';

function fileDigest(file: string, buffer: Buffer): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    for (let n = fs.readSync(fd, buffer); n > 0; n = fs.readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function treeDigest(dir: string, buffer: Buffer): string {
  const files: Array<[string, string]> = [];
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const key = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(key);
      else if (entry.isFile()) files.push([key, fileDigest(path.join(dir, key), buffer)]);
      else throw invalidInput('the focal launcher requires a regular Forge resource tree');
    }
  };
  walk('');
  return sha256Hex(stableStringify(files.sort(([a], [b]) => compareStrings(a, b))));
}

/** Read and bound the same opened file for admission and focal execution. */
export function readPilotRecipeBytes(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RECIPES_BYTES) {
      throw invalidInput('the focal recipe file must be a nonempty TSV no larger than 16 KiB');
    }
    // Allow one sentinel byte to detect growth without following an unbounded write.
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(fd, bytes, read, bytes.length - read, null);
      if (count === 0) break;
      read += count;
    }
    if (read !== stat.size) throw invalidInput('the focal recipe file changed while being read');
    return bytes.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function readRecipes(file: string | undefined, arm: FocalArm): Buffer | undefined {
  if (file === undefined) return undefined;
  if (arm === 'stock') throw invalidInput('the focal stock arm does not take recipes');
  return readPilotRecipeBytes(file);
}

/**
 * Identity of a Forge install's resources tree (`res/`): sha256 over the
 * canonical sorted relative-path/file-hash pairs. Shared by the focal
 * adapter's runtime identity and by qualified admission so both bind the
 * exact same resources bytes.
 */
export function resourcesTreeDigest(resourcesDir: string): string {
  return treeDigest(resourcesDir, Buffer.allocUnsafe(1024 * 1024));
}

/**
 * The focal adapter's composite runtime identity for one verified
 * component set — exactly the string the durable ledger binds in
 * experiment keys. Shared so admission and the adapter can never derive
 * two different meanings of "the same runtime".
 */
export function focalRuntimeVersion(
  engineJarSha256: string,
  launcherSha256: string,
  resourcesDigest: string,
): string {
  return `forge-focal-v1:${sha256Hex(
    stableStringify({
      engine: engineJarSha256,
      launcher: launcherSha256,
      resources: resourcesDigest,
      opponentProfile: 'Default',
      opponentMonteCarlo: 'off',
    }),
  )}`;
}

function runtimeVersion(jar: string, launcher: string, resources: string): string {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  return focalRuntimeVersion(
    fileDigest(jar, buffer),
    fileDigest(launcher, buffer),
    treeDigest(resources, buffer),
  );
}

/** Require exactly one terminal marker from the selected arm and seat. */
export function parseFocalResult(
  stdout: string,
  stderr: string,
  arm: FocalArm,
  focalSeat: number,
  durationMs: number,
): NonNullable<BatchRunResult['parsed']['games'][number]> {
  const markers = stdout.split(/\r?\n/).filter((line) => line.startsWith('PILOT_RESULT '));
  if (
    markers.length !== 1 ||
    /(?:^|\n)PILOT_RESULT /.test(stderr) ||
    /An unsupported card was requested:|Stopping slow match as draw/.test(`${stdout}\n${stderr}`)
  ) {
    throw invalidInput('expected exactly one supported Forge focal terminal result');
  }
  let json: unknown;
  try {
    json = JSON.parse(markers[0]!.slice('PILOT_RESULT '.length));
  } catch {
    throw invalidInput('invalid Forge focal result JSON');
  }
  const parsed = forgeFocalResultSchema.safeParse(json);
  if (!parsed.success) throw invalidInput('invalid Forge focal result fields');
  const result = parsed.data;
  const winnerSeat = result.winnerSeat === 0 ? null : result.winnerSeat;
  const expected = winnerSeat === null ? 'draw' : winnerSeat === focalSeat ? 'win' : 'loss';
  const plans = new Set(result.plans);
  if (
    result.arm !== arm ||
    result.focalSeat !== focalSeat ||
    result.outcome !== expected ||
    (result.oracleWin && expected !== 'win') ||
    (arm === 'stock'
      ? result.policy !== 'forge-default' ||
        result.plans.length !== 0 ||
        result.decisions.length !== 0 ||
        (result.setup?.length ?? 0) !== 0 ||
        (result.engineExits?.length ?? 0) !== 0 ||
        (result.recastRejections?.length ?? 0) !== 0
      : result.policy === 'forge-default' ||
        plans.size === 0 ||
        plans.size !== result.plans.length ||
        result.decisions.some((decision) => !plans.has(decision.planId)) ||
        result.setup?.some((check) => !plans.has(check.planId)) ||
        result.recastRejections?.some((check) => !plans.has(check.planId)))
  ) {
    throw invalidInput('Forge focal result does not match its scheduled arm, seat, or outcome');
  }
  return {
    gameNumber: 1,
    winnerSeat,
    winnerLabel: winnerSeat === null ? null : `Seat ${String(winnerSeat)}`,
    seatLabels: ['Seat 1', 'Seat 2', 'Seat 3', 'Seat 4'],
    turns: result.turns,
    durationMs,
    endReason: 'natural',
    // Persist the launcher evidence with the slot, not in shared Forge logs.
    resultText: JSON.stringify(result),
  };
}

/** Run exactly one scheduled slot in a fresh JVM and private Forge home. */
export class ForgeFocalAdapter implements SimulationEngineAdapter {
  readonly pilotOptions = { profile: '', monteCarlo: 'off' } as const;
  readonly focalExecution: { adapterVersion: string; pilotProfile: string };
  private readonly base: ForgeSimAdapter;
  private readonly options: FocalOptions;
  private readonly launcher: string;
  private readonly recipes: Buffer | undefined;
  private readonly children = new Map<ReturnType<typeof spawn>, () => void>();
  private runtime: string | undefined;

  constructor(options: FocalOptions) {
    if (
      (options.aiProfile && options.aiProfile !== 'Default') ||
      (options.aiMonteCarlo !== undefined && options.aiMonteCarlo !== 'off')
    ) {
      throw invalidInput(
        'the focal launcher requires Default stock opponents with Monte Carlo off',
      );
    }
    this.options = options;
    this.base = new ForgeSimAdapter(options);
    this.launcher = path.resolve(options.launcherJar);
    const { home, jar, jarVersion } = this.engineLocation;
    const resources = path.join(home, 'res');
    try {
      if (
        jarVersion !== GAUNTLET_PINNED_ENGINE_VERSION ||
        fs.readFileSync(path.join(home, 'build.txt'), 'utf8').trim() !==
          GAUNTLET_PINNED_ENGINE_BUILD
      ) {
        throw invalidInput(
          'the focal launcher requires the pinned Forge 2.0.17-SNAPSHOT-12.27 build',
        );
      }
      this.recipes = readRecipes(options.recipeFile, options.arm);
      this.focalExecution = Object.freeze({
        adapterVersion: runtimeVersion(jar, this.launcher, resources),
        // Reserved non-Forge profile names also fence workers predating this adapter.
        pilotProfile:
          options.arm === 'stock'
            ? 'focal:stock'
            : `focal:custom:${this.recipes === undefined ? 'reviewed' : createHash('sha256').update(this.recipes).digest('hex')}`,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        error.code.startsWith('E')
      ) {
        throw invalidInput(
          `cannot read focal launcher, recipes, or pinned Forge files: ${error.message}`,
        );
      }
      throw error;
    }
  }

  get engineLocation(): EngineLocation {
    return this.base.engineLocation;
  }

  probe() {
    return this.base.probe();
  }

  validateDeck(request: Parameters<ForgeSimAdapter['validateDeck']>[0]) {
    return this.base.validateDeck(request);
  }

  /** Freeze once per worker, before claiming slots. Verify bytes after copying. */
  prepare(): void {
    if (this.runtime !== undefined) return;
    const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-focal-runtime-'));
    try {
      fs.copyFileSync(this.engineLocation.jar, path.join(runtime, 'forge.jar'));
      fs.copyFileSync(this.launcher, path.join(runtime, 'launcher.jar'));
      fs.cpSync(path.join(this.engineLocation.home, 'res'), path.join(runtime, 'res'), {
        recursive: true,
      });
      if (
        runtimeVersion(
          path.join(runtime, 'forge.jar'),
          path.join(runtime, 'launcher.jar'),
          path.join(runtime, 'res'),
        ) !== this.focalExecution.adapterVersion
      ) {
        throw invalidInput('Forge runtime changed while preparing the focal worker');
      }
      if (this.recipes !== undefined)
        fs.writeFileSync(path.join(runtime, 'recipes.tsv'), this.recipes);
      this.runtime = runtime;
    } catch (error) {
      fs.rmSync(runtime, { recursive: true, force: true });
      throw error;
    }
  }

  /** Call only after every claimed process has exited. */
  dispose(): void {
    if (this.children.size !== 0)
      throw invalidInput('cannot dispose the focal runtime while games are active');
    if (this.runtime !== undefined) fs.rmSync(this.runtime, { recursive: true, force: true });
    this.runtime = undefined;
  }

  stop(): void {
    for (const stop of this.children.values()) stop();
  }

  async runBatch(request: RunBatchRequest): Promise<BatchRunResult> {
    const { focalSeat, timeLimitPerGameMs } = request;
    if (
      request.games !== 1 ||
      request.format !== 'Commander' ||
      focalSeat === undefined ||
      !Number.isInteger(focalSeat) ||
      focalSeat < 1 ||
      focalSeat > 4 ||
      request.deckFiles.length !== 4 ||
      !path.isAbsolute(request.deckDir) ||
      timeLimitPerGameMs === undefined ||
      !Number.isSafeInteger(timeLimitPerGameMs) ||
      timeLimitPerGameMs <= 0 ||
      timeLimitPerGameMs > 2_147_483_647
    ) {
      throw invalidInput(
        'focal Forge requires one Commander game with four decks, a scheduled seat and a per-game watchdog',
      );
    }
    const runtime = this.runtime;
    if (runtime === undefined) throw invalidInput('focal Forge runtime has not been prepared');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-focal-game-'));
    try {
      const home = path.join(scratch, 'home');
      fs.mkdirSync(home);
      // Directory symlinks need privileges on Windows; junctions do not.
      linkDirectory(path.join(runtime, 'res'), path.join(scratch, 'res'));
      const args = [
        '-Djava.awt.headless=true',
        `-Duser.home=${home}`,
        `-Djava.io.tmpdir=${scratch}`,
        `-Xmx${String(this.options.memoryMb ?? 2048)}m`,
        `-XX:ActiveProcessorCount=${String(this.options.activeProcessors ?? 2)}`,
        '-cp',
        [path.join(runtime, 'launcher.jar'), path.join(runtime, 'forge.jar')].join(path.delimiter),
        ENTRY,
        this.options.arm,
        String(focalSeat),
        ...request.deckFiles.map((file) => path.resolve(request.deckDir, file)),
        ...(this.recipes === undefined ? [] : [path.join(runtime, 'recipes.tsv')]),
      ];
      const raw = await this.launch(args, scratch, home, timeLimitPerGameMs);
      const games =
        raw.exitCode === 0 && !raw.killed
          ? [parseFocalResult(raw.stdout, raw.stderr, this.options.arm, focalSeat, raw.wallMs)]
          : [];
      return {
        ...raw,
        parsed: {
          games,
          engineBuild: this.engineLocation.jarVersion,
          unsupportedCards: [],
          incompleteBlocks: 0,
        },
      };
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  private launch(args: string[], cwd: string, home: string, watchdogMs: number) {
    const spawnFn = this.options.spawnFn ?? spawn;
    const now = this.options.now ?? Date.now;
    const started = now();
    return new Promise<Omit<BatchRunResult, 'parsed'>>((resolve, reject) => {
      const child = spawnFn('java', args, {
        cwd,
        env: {
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, 'config'),
          XDG_DATA_HOME: path.join(home, 'data'),
          XDG_CACHE_HOME: path.join(home, 'cache'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
      let killed = false;
      let slotWatchdogExpired = false;
      let overflow = false;
      let hardKill: NodeJS.Timeout | undefined;
      const stop = (): void => {
        if (killed) return;
        killed = true;
        clearTimeout(watchdog);
        hardKill = terminateProcess(child);
      };
      const watchdog = setTimeout(() => {
        slotWatchdogExpired = true;
        stop();
      }, watchdogMs);
      this.children.set(child, stop);
      let bytes = 0;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const append = (chunks: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) {
          overflow = true;
          stop();
        } else chunks.push(chunk);
      };
      child.stdout?.on('data', append(stdout));
      child.stderr?.on('data', append(stderr));
      const release = () => {
        clearTimeout(watchdog);
        clearTimeout(hardKill);
        this.children.delete(child);
      };
      child.once('error', (error) => {
        release();
        reject(error);
      });
      child.once('close', (exitCode) => {
        release();
        if (overflow && !slotWatchdogExpired) {
          reject(invalidInput('Forge focal output exceeded the capture limit'));
          return;
        }
        resolve({
          exitCode,
          killed,
          slotWatchdogExpired,
          wallMs: now() - started,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        });
      });
    });
  }
}
