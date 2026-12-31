/// <reference lib="es2024.promise" />

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  forgeCompetitiveResultSchema,
  gauntletCompetitiveManifestSchema,
  type ForgeCompetitiveResult,
  type GauntletCompetitiveManifest,
} from '@moxfield-companion/contracts';
import { AppError, internalError, invalidInput } from '@moxfield-companion/domain';
import type { GauntletDeckInput } from './benchmark.js';
import { forgeCardName, toForgeDeckContent } from './deckConverter.js';
import { resolveEngineLocation } from './engineLocator.js';
import {
  GAUNTLET_PINNED_ENGINE_BUILD,
  GAUNTLET_PINNED_ENGINE_VERSION,
  resourcesTreeDigest,
} from './focalAdapter.js';
import { countDeckMatchingRecipes, parsePilotRecipes } from './pilotRecipes.js';

export const COMPETITIVE_ADAPTER_VERSION = 'forge-competitive-v1';

const MAX_WATCHDOG_MS = 2_147_483_647;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_RECIPE_BYTES = 16 * 1024;
const STOCK_POLICY = 'forge-default';
const MARKER = 'PILOT_COMPETITIVE_RESULT ';
const MARKER_LINE = /^PILOT_COMPETITIVE_RESULT(?:\s|$)/m;
const INVALID_ENGINE_OUTPUT = /An unsupported card was requested:|Stopping slow match as draw/;

type Seat = GauntletCompetitiveManifest['seats'][number];

export interface RunCompetitiveGameOptions {
  manifest: GauntletCompetitiveManifest;
  decks: readonly GauntletDeckInput[];
  recipes: readonly (Buffer | null)[];
  forgeHome?: string;
  forgeJar?: string;
  launcherJar: string;
  memoryMb: number;
  activeProcessors: number;
  spawnFn?: typeof spawn;
}

export type CompetitiveGameResult =
  | { endReason: 'natural'; result: ForgeCompetitiveResult; wallMs: number }
  | { endReason: 'watchdog'; wallMs: number };

function positiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function validateTable(options: RunCompetitiveGameOptions): GauntletCompetitiveManifest {
  const parsed = gauntletCompetitiveManifestSchema.safeParse(options.manifest);
  if (!parsed.success) throw invalidInput('invalid competitive table manifest');
  const { runtime, seats } = parsed.data;
  if (runtime.adapterVersion !== COMPETITIVE_ADAPTER_VERSION) {
    throw invalidInput(`competitive Forge requires adapter ${COMPETITIVE_ADAPTER_VERSION}`);
  }
  if (!positiveInt(runtime.timeLimitPerGameMs) || runtime.timeLimitPerGameMs > MAX_WATCHDOG_MS) {
    throw invalidInput(`competitive Forge watchdog must be between 1 and ${MAX_WATCHDOG_MS} ms`);
  }
  if (!positiveInt(options.memoryMb) || !positiveInt(options.activeProcessors)) {
    throw invalidInput(
      'competitive Forge memory and active processor count must be positive integers',
    );
  }
  if (options.decks.length !== 4 || options.recipes.length !== 4) {
    throw invalidInput(
      'competitive Forge requires four deck and recipe entries in physical seat order',
    );
  }
  for (const [index, seat] of seats.entries()) {
    const deck = options.decks[index];
    const { pilot } = seat;
    if (
      seat.seat !== index + 1 ||
      deck === undefined ||
      deck.deckId !== seat.deckId ||
      deck.revisionId !== seat.revisionId ||
      deck.functionalHash !== seat.functionalHash
    ) {
      throw invalidInput(`competitive deck snapshot does not match physical seat ${index + 1}`);
    }
    if (
      pilot.monteCarlo !== 'off' ||
      (pilot.arm === 'stock') !== (pilot.policyId === STOCK_POLICY) ||
      !/^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(pilot.policyId)
    ) {
      throw invalidInput(`unsupported competitive pilot binding at seat ${seat.seat}`);
    }
  }
  return parsed.data;
}

function stageDeck(file: string, deck: GauntletDeckInput, seat: number): void {
  // The .dck format embeds names without escaping. Refuse names that could
  // introduce a new line or change the parsed card/printing fields.
  if (/[\r\n\0]/.test(deck.name) || deck.slots.some(({ rawName }) => /[\r\n\0|]/.test(rawName))) {
    throw invalidInput(`invalid Forge deck text at competitive seat ${seat}`);
  }
  fs.writeFileSync(file, toForgeDeckContent(deck.name, deck.slots), { flag: 'wx', mode: 0o400 });
}

function stageRecipe(
  file: string,
  deck: GauntletDeckInput,
  seat: Seat,
  input: Buffer | null,
): string {
  const digest = seat.pilot.arm === 'custom' ? seat.pilot.recipesSha256 : null;
  if (digest === null) {
    if (input !== null)
      throw invalidInput(`unexpected recipe bytes at competitive seat ${seat.seat}`);
    return '';
  }
  if (!Buffer.isBuffer(input) || input.length === 0 || input.length > MAX_RECIPE_BYTES) {
    throw invalidInput(
      `competitive seat ${seat.seat} requires a nonempty recipe buffer of at most 16 KiB`,
    );
  }
  const bytes = Buffer.from(input);
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw invalidInput(`recipe bytes do not match competitive seat ${seat.seat}`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw invalidInput(`invalid UTF-8 recipe bytes at competitive seat ${seat.seat}`);
  }
  const names = { mainboard: new Set<string>(), commanders: new Set<string>() };
  for (const slot of deck.slots) {
    if (slot.board === 'mainboard' || slot.board === 'commanders') {
      names[slot.board].add(forgeCardName(slot.rawName));
    }
  }
  if (countDeckMatchingRecipes(parsePilotRecipes(text), names) === 0) {
    throw invalidInput(`no supplied recipe matches the deck at competitive seat ${seat.seat}`);
  }
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o400 });
  return file;
}

function copyRegularFile(source: string, destination: string): void {
  if (!fs.statSync(source).isFile())
    throw invalidInput(`not a regular Forge runtime file: ${source}`);
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(destination, 0o400);
}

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

function freezeRuntime(
  options: RunCompetitiveGameOptions,
  runtime: GauntletCompetitiveManifest['runtime'],
  cwd: string,
): void {
  const engine = resolveEngineLocation(options);
  const build = path.join(cwd, 'build.txt');
  if (engine.jarVersion !== GAUNTLET_PINNED_ENGINE_VERSION) {
    throw invalidInput(
      `competitive Forge requires the pinned ${GAUNTLET_PINNED_ENGINE_VERSION} engine`,
    );
  }
  copyRegularFile(path.join(engine.home, 'build.txt'), build);
  if (fs.readFileSync(build, 'utf8').trim() !== GAUNTLET_PINNED_ENGINE_BUILD) {
    throw invalidInput(
      `competitive Forge requires the pinned build ${GAUNTLET_PINNED_ENGINE_BUILD}`,
    );
  }
  const jar = path.join(cwd, 'forge.jar');
  const launcher = path.join(cwd, 'launcher.jar');
  const resources = path.join(cwd, 'res');
  copyRegularFile(engine.jar, jar);
  copyRegularFile(options.launcherJar, launcher);
  const hashBuffer = Buffer.allocUnsafe(1024 * 1024);
  if (fileDigest(jar, hashBuffer) !== runtime.engineJarSha256) {
    throw invalidInput('competitive Forge engine jar digest does not match the manifest');
  }
  if (fileDigest(launcher, hashBuffer) !== runtime.launcherSha256) {
    throw invalidInput('competitive Forge launcher jar digest does not match the manifest');
  }
  // Forge resolves res/ relative to cwd. Never expose the user's installation
  // to the subprocess, and verify only the private bytes that it will consume.
  fs.cpSync(path.join(engine.home, 'res'), resources, {
    recursive: true,
    mode: fs.constants.COPYFILE_FICLONE,
  });
  if (
    !fs.lstatSync(resources).isDirectory() ||
    !fs.lstatSync(path.join(resources, 'cardsfolder'), { throwIfNoEntry: false })?.isDirectory() ||
    !fs.lstatSync(path.join(resources, 'editions'), { throwIfNoEntry: false })?.isDirectory()
  ) {
    throw invalidInput(
      'competitive Forge requires a regular resource tree with cardsfolder and editions',
    );
  }
  if (resourcesTreeDigest(resources) !== runtime.resourcesSha256) {
    throw invalidInput('competitive Forge resources digest does not match the manifest');
  }
}

function parseResult(
  stdout: string,
  stderr: string,
  seats: readonly Seat[],
): ForgeCompetitiveResult {
  const markers = stdout.split(/\r?\n/).filter((line) => MARKER_LINE.test(line));
  if (
    markers.length !== 1 ||
    !markers[0]?.startsWith(MARKER) ||
    MARKER_LINE.test(stderr) ||
    INVALID_ENGINE_OUTPUT.test(stdout) ||
    INVALID_ENGINE_OUTPUT.test(stderr)
  ) {
    throw internalError('expected exactly one supported Forge competitive terminal result');
  }
  let json: unknown;
  try {
    json = JSON.parse(markers[0].slice(MARKER.length));
  } catch {
    throw internalError('invalid Forge competitive result JSON');
  }
  const parsed = forgeCompetitiveResultSchema.safeParse(json);
  if (!parsed.success) throw internalError('invalid Forge competitive result fields');
  for (const [index, evidence] of parsed.data.seats.entries()) {
    const expected = seats[index]!;
    const plans = new Set(evidence.plans);
    if (
      evidence.seat !== expected.seat ||
      evidence.arm !== expected.pilot.arm ||
      evidence.policyId !== expected.pilot.policyId ||
      (evidence.arm === 'stock' ? plans.size !== 0 : plans.size === 0) ||
      plans.size !== evidence.plans.length ||
      evidence.decisions.some(({ planId }) => !plans.has(planId))
    ) {
      throw internalError(
        `Forge competitive result does not match the seat or plan binding at seat ${expected.seat}`,
      );
    }
  }
  return parsed.data;
}

function launch(
  spawnFn: typeof spawn,
  args: string[],
  cwd: string,
  home: string,
  manifest: GauntletCompetitiveManifest,
): Promise<CompetitiveGameResult> {
  const started = performance.now();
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
  const { promise, resolve, reject } = Promise.withResolvers<CompetitiveGameResult>();
  let stopped: 'watchdog' | 'overflow' | undefined;
  const stop = (reason: 'watchdog' | 'overflow'): void => {
    if (stopped !== undefined) return;
    stopped = reason;
    clearTimeout(watchdog);
    child.kill('SIGKILL');
  };
  const watchdog = setTimeout(() => stop('watchdog'), manifest.runtime.timeLimitPerGameMs);
  let bytes = 0;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const append =
    (chunks: Buffer[]) =>
    (chunk: Buffer): void => {
      if (stopped !== undefined) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) stop('overflow');
      else chunks.push(chunk);
    };
  child.stdout?.on('data', append(stdout));
  child.stderr?.on('data', append(stderr));
  child.once('error', (cause) => {
    clearTimeout(watchdog);
    reject(internalError('could not run the Forge competitive JVM', { cause }));
  });
  child.once('close', (code, signal) => {
    clearTimeout(watchdog);
    const wallMs = Math.round(performance.now() - started);
    if (stopped === 'watchdog') {
      resolve({ endReason: 'watchdog', wallMs });
    } else if (stopped === 'overflow') {
      reject(internalError('Forge competitive output exceeded the capture limit'));
    } else if (code !== 0 || signal !== null) {
      reject(internalError(`Forge competitive JVM exited unsuccessfully (${signal ?? code})`));
    } else {
      try {
        const result = parseResult(
          Buffer.concat(stdout).toString('utf8'),
          Buffer.concat(stderr).toString('utf8'),
          manifest.seats,
        );
        resolve({ endReason: 'natural', result, wallMs });
      } catch (error) {
        reject(error);
      }
    }
  });
  return promise;
}

/** Play one exact table without staging anything in the reference ledger. */
export async function runCompetitiveGame(
  options: RunCompetitiveGameOptions,
): Promise<CompetitiveGameResult> {
  const manifest = validateTable(options);
  try {
    const cwd = fs.mkdtempSync(path.resolve(os.tmpdir(), 'companion-competitive-'));
    try {
      const home = path.join(cwd, 'home');
      fs.mkdirSync(home, { mode: 0o700 });
      const args = [
        '-Djava.awt.headless=true',
        `-Duser.home=${home}`,
        `-Djava.io.tmpdir=${cwd}`,
        `-Xmx${options.memoryMb}m`,
        `-XX:ActiveProcessorCount=${options.activeProcessors}`,
        '-cp',
        ['launcher.jar', 'forge.jar'].join(path.delimiter),
        'companion.forgepilot.PilotMatch',
        '--competitive',
      ];
      for (const [index, seat] of manifest.seats.entries()) {
        const deck = options.decks[index]!;
        const deckFile = path.join(cwd, `seat-${seat.seat}.dck`);
        stageDeck(deckFile, deck, seat.seat);
        const recipeFile = stageRecipe(
          path.join(cwd, `seat-${seat.seat}.tsv`),
          deck,
          seat,
          options.recipes[index]!,
        );
        args.push(deckFile, seat.pilot.arm, seat.pilot.policyId, recipeFile);
      }
      freezeRuntime(options, manifest.runtime, cwd);
      return await launch(options.spawnFn ?? spawn, args, cwd, home, manifest);
    } finally {
      fs.rmSync(cwd, { force: true, recursive: true });
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw internalError('could not prepare or run the Forge competitive table', { cause: error });
  }
}
