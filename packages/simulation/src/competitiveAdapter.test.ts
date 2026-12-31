import type { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ForgeCompetitiveResult } from '@moxfield-companion/contracts';
import { AppError } from '@moxfield-companion/domain';
import type { GauntletDeckInput } from './benchmark.js';
import {
  COMPETITIVE_ADAPTER_VERSION,
  runCompetitiveGame,
  type RunCompetitiveGameOptions,
} from './competitiveAdapter.js';
import { resourcesTreeDigest } from './focalAdapter.js';

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { force: true, recursive: true });
});

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

interface CompetitiveFixture {
  options: RunCompetitiveGameOptions & {
    decks: GauntletDeckInput[];
    recipes: (Buffer | null)[];
  };
  result: ForgeCompetitiveResult;
  resource: string;
  build: string;
  engine: string;
  launcher: string;
}

function fixture(): CompetitiveFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-competitive-test-'));
  roots.push(root);
  const res = path.join(root, 'res');
  fs.mkdirSync(path.join(res, 'cardsfolder'), { recursive: true });
  fs.mkdirSync(path.join(res, 'editions'));
  const resource = path.join(res, 'cardsfolder', 'fixture.txt');
  fs.writeFileSync(resource, 'card data');
  const build = path.join(root, 'build.txt');
  fs.writeFileSync(build, '2026-12-28 18:15:08\n');
  const engine = path.join(root, 'forge-gui-desktop-2.0.17-SNAPSHOT-jar-with-dependencies.jar');
  const launcher = path.join(root, 'original-launcher.jar');
  fs.writeFileSync(engine, 'engine');
  fs.writeFileSync(launcher, 'launcher');
  const decks = [1, 2, 3, 4].map((seat) => ({
    deckId: `deck-${seat}`,
    revisionId: `rev-${seat}`,
    functionalHash: digest(`deck-${seat}`),
    name: `Fixture ${seat}`,
    slots: [
      { board: 'commanders', quantity: 1, rawName: 'Leader', setCode: null },
      { board: 'mainboard', quantity: 97, rawName: `Starter ${seat}`, setCode: null },
      { board: 'mainboard', quantity: 1, rawName: 'Untapper', setCode: null },
      { board: 'mainboard', quantity: 1, rawName: 'Payoff', setCode: null },
    ],
  }));
  const recipes = [
    null,
    Buffer.from('line-2\tStarter 2\tUntapper\tPayoff\n'),
    null,
    Buffer.from('line-4\tStarter 4\tUntapper\tPayoff\n'),
  ];
  const options = {
    manifest: {
      schemaVersion: 1,
      league: 'competitive',
      rules: { rulesetId: 'fixture-rules', rulesetDigest: digest('rules') },
      runtime: {
        adapterVersion: COMPETITIVE_ADAPTER_VERSION,
        timeLimitPerGameMs: 1_000,
        engineJarSha256: digest('engine'),
        launcherSha256: digest('launcher'),
        resourcesSha256: resourcesTreeDigest(res),
      },
      seats: decks.map(({ deckId, revisionId, functionalHash }, index) => {
        const recipe = recipes[index];
        const pilot = recipe
          ? {
              arm: 'custom' as const,
              policyId: 'fixture-custom-v1',
              monteCarlo: 'off' as const,
              reviewSha256: digest(`review-${index}`),
              recipesSha256: digest(recipe),
            }
          : {
              arm: 'stock' as const,
              policyId: 'forge-default',
              monteCarlo: 'off' as const,
              reviewSha256: digest(`review-${index}`),
            };
        return { seat: index + 1, deckId, revisionId, functionalHash, pilot };
      }),
    },
    decks,
    recipes,
    forgeHome: root,
    launcherJar: launcher,
    memoryMb: 512,
    activeProcessors: 1,
  } satisfies RunCompetitiveGameOptions;
  const result: ForgeCompetitiveResult = {
    winnerSeat: 4,
    turns: 35,
    seats: options.manifest.seats.map(({ seat, pilot }) => ({
      seat,
      arm: pilot.arm,
      policyId: pilot.policyId,
      plans: pilot.arm === 'custom' ? [`line-${seat}`] : [],
      decisions:
        pilot.arm === 'custom'
          ? [{ planId: `line-${seat}`, kind: 'DEPLOY', card: `Starter ${seat}` }]
          : [],
    })),
  };
  return { options, result, resource, build, engine, launcher };
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((signal: NodeJS.Signals) => {
    // Emit a plausible result even while dying; it must never become a win.
    this.stdout.write(this.onKillOutput);
    queueMicrotask(() => this.emit('close', null, signal));
    return true;
  });
  onKillOutput = '';

  finish(stdout: string, stderr = '', code = 0): void {
    this.stdout.write(stdout);
    this.stderr.write(stderr);
    this.emit('close', code, null);
  }
}

function launcherFake(action: (child: FakeChild, args: string[], cwd: string) => void) {
  const spy = vi.fn(
    (
      _cmd: string,
      args: string[],
      options: { cwd: string; shell: boolean; env: NodeJS.ProcessEnv },
    ) => {
      const child = new FakeChild();
      queueMicrotask(() => {
        try {
          action(child, args, options.cwd);
        } catch (error) {
          child.emit('error', error);
        }
      });
      return child;
    },
  );
  return { spy, spawnFn: spy as unknown as typeof spawn };
}

function terminal(result: unknown): string {
  return `PILOT_COMPETITIVE_RESULT ${JSON.stringify(result)}\n`;
}

async function expectRejected(run: Promise<unknown>, message: RegExp): Promise<void> {
  await expect(run).rejects.toThrow(message);
  await expect(run).rejects.toHaveProperty('name', 'AppError');
}

describe('exact-table competitive runner', () => {
  it('plays the scheduled mixed table from private frozen inputs and keeps seat-local evidence', async () => {
    const { options, result, resource, engine, launcher } = fixture();
    let scratch = '';
    const { spy, spawnFn } = launcherFake((child, args, cwd) => {
      scratch = cwd;
      // Rewrite the original files after staging. The Java process must see
      // the verified copy, never the source files or another seat's recipe.
      fs.writeFileSync(resource, 'changed resource');
      fs.writeFileSync(engine, 'changed engine');
      fs.writeFileSync(launcher, 'changed launcher');
      options.recipes[1]!.fill(0);
      const launch = args.slice(args.indexOf('--competitive') + 1);
      const seats = Array.from({ length: 4 }, (_, index) => {
        const [deckFile, arm, policyId, recipeFile] = launch.slice(index * 4, index * 4 + 4);
        return {
          deck: fs.readFileSync(deckFile!, 'utf8'),
          arm,
          policyId,
          recipe: recipeFile ? fs.readFileSync(recipeFile, 'utf8') : null,
        };
      });
      expect(seats.map(({ deck }) => deck.match(/Name=(.+)/)?.[1])).toEqual([
        'Fixture 1',
        'Fixture 2',
        'Fixture 3',
        'Fixture 4',
      ]);
      expect(seats.map(({ arm, policyId, recipe }) => [arm, policyId, recipe])).toEqual([
        ['stock', 'forge-default', null],
        ['custom', 'fixture-custom-v1', 'line-2\tStarter 2\tUntapper\tPayoff\n'],
        ['stock', 'forge-default', null],
        ['custom', 'fixture-custom-v1', 'line-4\tStarter 4\tUntapper\tPayoff\n'],
      ]);
      expect(fs.readFileSync(path.join(cwd, 'forge.jar'), 'utf8')).toBe('engine');
      expect(fs.readFileSync(path.join(cwd, 'launcher.jar'), 'utf8')).toBe('launcher');
      expect(fs.readFileSync(path.join(cwd, 'res', 'cardsfolder', 'fixture.txt'), 'utf8')).toBe(
        'card data',
      );
      child.finish(terminal(result));
    });
    const outcome = await runCompetitiveGame({ ...options, spawnFn });
    expect(outcome).toMatchObject({ endReason: 'natural', result });
    expect(outcome.wallMs).toBeGreaterThanOrEqual(0);
    const [executable, argv, spawnOptions] = spy.mock.calls[0]!;
    expect(executable).toBe('java');
    expect(argv).toContain('-Djava.awt.headless=true');
    expect(argv).toContain(`-Duser.home=${path.join(scratch, 'home')}`);
    expect(argv).toContain('companion.forgepilot.PilotMatch');
    expect(argv).toContain('--competitive');
    expect(spawnOptions.shell).toBe(false);
    expect(spawnOptions.env.HOME).toBe(path.join(scratch, 'home'));
    expect(fs.existsSync(scratch)).toBe(false);
  });

  it.each([
    [
      'deck ID',
      /deck snapshot/,
      (f) => {
        f.options.decks[0]!.deckId = 'another';
      },
    ],
    [
      'revision ID',
      /deck snapshot/,
      (f) => {
        f.options.decks[0]!.revisionId = 'another';
      },
    ],
    [
      'functional hash',
      /deck snapshot/,
      (f) => {
        f.options.decks[0]!.functionalHash = digest('other');
      },
    ],
    [
      'seat order',
      /physical seat/,
      (f) => {
        f.options.manifest.seats.reverse();
      },
    ],
    [
      'wrong recipe',
      /recipe bytes do not match/,
      (f) => {
        f.options.recipes[1] = f.options.recipes[3]!;
      },
    ],
    [
      'missing recipe',
      /requires a nonempty recipe buffer/,
      (f) => {
        f.options.recipes[1] = null;
      },
    ],
    [
      'stock recipe',
      /unexpected recipe bytes/,
      (f) => {
        f.options.recipes[0] = f.options.recipes[1]!;
      },
    ],
    [
      'nonmatching recipe',
      /no supplied recipe matches/,
      (f) => {
        f.options.decks[1]!.slots[1]!.rawName = 'Unrelated Card';
      },
    ],
    [
      'stock policy on a custom seat',
      /pilot binding/,
      (f) => {
        f.options.manifest.seats[1]!.pilot.policyId = 'forge-default';
      },
    ],
    [
      'Monte Carlo',
      /pilot binding/,
      (f) => {
        f.options.manifest.seats[0]!.pilot.monteCarlo = 'on';
      },
    ],
    [
      'adapter version',
      /requires adapter/,
      (f) => {
        f.options.manifest.runtime.adapterVersion = 'forge-focal-v1';
      },
    ],
    [
      'timer overflow',
      /watchdog must be between/,
      (f) => {
        f.options.manifest.runtime.timeLimitPerGameMs = 2_147_483_648;
      },
    ],
    ['build stamp', /requires the pinned build/, (f) => fs.writeFileSync(f.build, 'different')],
    ['engine bytes', /engine jar digest/, (f) => fs.writeFileSync(f.engine, 'different')],
    ['launcher bytes', /launcher jar digest/, (f) => fs.writeFileSync(f.launcher, 'different')],
    ['resource bytes', /resources digest/, (f) => fs.writeFileSync(f.resource, 'different')],
  ] satisfies [string, RegExp, (fixture: CompetitiveFixture) => void][])(
    'refuses %s before starting Java',
    async (_label, message, change) => {
      const f = fixture();
      change(f);
      const spawnFn = vi.fn();
      await expectRejected(
        runCompetitiveGame({ ...f.options, spawnFn: spawnFn as typeof spawn }),
        message,
      );
      expect(spawnFn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['duplicate terminal line', (r: ForgeCompetitiveResult) => [terminal(r).repeat(2), '']],
    ['stderr marker', (r: ForgeCompetitiveResult) => [terminal(r), terminal(r)]],
    ['legacy marker only', () => ['PILOT_RESULT {}\n', '']],
    ['invalid JSON', () => ['PILOT_COMPETITIVE_RESULT {broken\n', '']],
    ['extra field', (r: ForgeCompetitiveResult) => [terminal({ ...r, extra: true }), '']],
    ['impossible winner', (r: ForgeCompetitiveResult) => [terminal({ ...r, winnerSeat: 5 }), '']],
    ['impossible turn count', (r: ForgeCompetitiveResult) => [terminal({ ...r, turns: -1 }), '']],
    [
      'duplicate seat index',
      (r: ForgeCompetitiveResult) => {
        r.seats[1]!.seat = 1;
        return [terminal(r), ''];
      },
    ],
    [
      'seat with wrong arm',
      (r: ForgeCompetitiveResult) => {
        r.seats[1]!.arm = 'stock';
        return [terminal(r), ''];
      },
    ],
    [
      'wrong policy',
      (r: ForgeCompetitiveResult) => {
        r.seats[1]!.policyId = 'other';
        return [terminal(r), ''];
      },
    ],
    [
      'other seat decision plan',
      (r: ForgeCompetitiveResult) => {
        r.seats[1]!.decisions = r.seats[3]!.decisions;
        return [terminal(r), ''];
      },
    ],
    [
      'stock decision',
      (r: ForgeCompetitiveResult) => {
        r.seats[0]!.decisions = r.seats[3]!.decisions;
        return [terminal(r), ''];
      },
    ],
    [
      'synthetic draw',
      (r: ForgeCompetitiveResult) => [
        terminal({ ...r, winnerSeat: 0 }),
        'Stopping slow match as draw',
      ],
    ],
  ] as const)('rejects a result with %s', async (_label, output) => {
    const { options, result } = fixture();
    const { spawnFn } = launcherFake((child) => {
      const [stdout, stderr] = output(result);
      child.finish(stdout!, stderr);
    });
    await expect(runCompetitiveGame({ ...options, spawnFn })).rejects.toBeInstanceOf(AppError);
  });

  it('keeps an explicit built-in binding custom when no recipe file is supplied', async () => {
    const { options, result } = fixture();
    const binding = options.manifest.seats[1]!.pilot;
    if (binding.arm !== 'custom') throw new Error('expected a custom fixture seat');
    binding.recipesSha256 = null;
    options.recipes[1] = null;
    const { spawnFn } = launcherFake((child, args) => {
      const seat2 = args.indexOf('--competitive') + 5;
      expect(args.slice(seat2 + 1, seat2 + 4)).toEqual(['custom', binding.policyId, '']);
      child.finish(terminal(result));
    });
    await expect(runCompetitiveGame({ ...options, spawnFn })).resolves.toMatchObject({
      endReason: 'natural',
      result,
    });
  });

  it('records a natural draw without modifying the seat evidence', async () => {
    const { options, result } = fixture();
    result.winnerSeat = 0;
    const { spawnFn } = launcherFake((child) => child.finish(terminal(result)));
    await expect(runCompetitiveGame({ ...options, spawnFn })).resolves.toMatchObject({
      endReason: 'natural',
      result,
    });
  });

  it('never promotes an unsuccessful process exit to a win', async () => {
    const { options, result } = fixture();
    const { spawnFn } = launcherFake((child) =>
      child.finish(terminal(result), 'fixture engine failure', 1),
    );
    await expectRejected(runCompetitiveGame({ ...options, spawnFn }), /exited unsuccessfully/);
  });

  it('rejects spawn errors rather than treating them as watchdog results', async () => {
    const { options } = fixture();
    const { spawnFn } = launcherFake((child) =>
      child.emit('error', new Error('fixture spawn failure')),
    );
    await expectRejected(
      runCompetitiveGame({ ...options, spawnFn }),
      /could not run the Forge competitive JVM/,
    );
  });

  it('rejects output exceeding the combined stdout and stderr bound even with a valid marker', async () => {
    const { options, result } = fixture();
    const { spawnFn } = launcherFake((child) => {
      child.stdout.write(terminal(result));
      child.stdout.write(Buffer.alloc(1024 * 1024));
      child.stderr.write(Buffer.alloc(1024 * 1024));
    });
    await expectRejected(
      runCompetitiveGame({ ...options, spawnFn }),
      /output exceeded the capture limit/,
    );
  });

  it('reports the external watchdog without retaining a terminal record', async () => {
    vi.useFakeTimers();
    const { options, result } = fixture();
    options.manifest.runtime.timeLimitPerGameMs = 10;
    let observed: FakeChild | undefined;
    const { spawnFn } = launcherFake((child) => {
      observed = child;
      child.onKillOutput = terminal(result);
    });
    const run = runCompetitiveGame({ ...options, spawnFn });
    await vi.advanceTimersByTimeAsync(10);
    const outcome = await run;
    expect(outcome.endReason).toBe('watchdog');
    expect(outcome).not.toHaveProperty('result');
    expect(observed?.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
