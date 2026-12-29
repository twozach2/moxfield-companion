import type { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { forgeFocalProgressSchema } from '@moxfield-companion/contracts';
import { ForgeFocalAdapter, parseFocalResult } from './focalAdapter.js';

const terminal = (patch: Record<string, unknown> = {}) =>
  `PILOT_RESULT ${JSON.stringify({
    arm: 'custom',
    focalSeat: 3,
    winnerSeat: 2,
    outcome: 'loss',
    policy: 'persist-mill-v9',
    turns: 21,
    oracleWin: false,
    plans: ['test'],
    decisions: [],
    ...patch,
  })}`;

/** Stable digest over relative paths + file bytes of a directory tree. */
function treeFingerprint(dir: string): string {
  const entries: Array<[string, string]> = [];
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const key = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(key);
      else {
        entries.push([
          key,
          createHash('sha256')
            .update(fs.readFileSync(path.join(dir, key)))
            .digest('hex'),
        ]);
      }
    }
  };
  walk('');
  return JSON.stringify(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
}

describe('Forge focal launcher', () => {
  it('survives a failure after link creation and preserves the frozen resource target identity', async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-focal-test-'));
    fs.mkdirSync(path.join(root, 'res', 'cardsfolder'), { recursive: true });
    fs.mkdirSync(path.join(root, 'res', 'editions'), { recursive: true });
    fs.writeFileSync(path.join(root, 'res', 'cardsfolder', 'sample'), 'engine resource');
    fs.writeFileSync(path.join(root, 'res', 'editions', 'sets.zip'), 'editions payload');
    fs.writeFileSync(path.join(root, 'build.txt'), '2026-12-28 18:15:08\n');
    fs.writeFileSync(
      path.join(root, 'forge-gui-desktop-2.0.17-SNAPSHOT-jar-with-dependencies.jar'),
      'engine',
    );
    const launcherJar = path.join(root, 'pilot.jar');
    fs.writeFileSync(launcherJar, 'launcher');
    const fingerprintBefore = treeFingerprint(path.join(root, 'res'));
    let scratchCwd = '';
    let runtimeRes = '';

    const spawnFn = vi.fn(
      (
        _command: string,
        _args: string[],
        options: { cwd: string; env: Record<string, string> },
      ) => {
        // The scratch resource link exposes the complete frozen resources by
        // the time the engine launches.
        expect(
          fs.readFileSync(path.join(options.cwd, 'res', 'cardsfolder', 'sample'), 'utf8'),
        ).toBe('engine resource');
        expect(fs.lstatSync(path.join(options.cwd, 'res')).isSymbolicLink()).toBe(true);
        scratchCwd = options.cwd;
        runtimeRes = fs.realpathSync(path.join(options.cwd, 'res'));
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: vi.fn(() => true),
        });
        // Deterministic launch failure after the link was created.
        queueMicrotask(() => child.emit('error', new Error('spawn failed')));
        return child;
      },
    );
    const adapter = new ForgeFocalAdapter({
      forgeHome: root,
      launcherJar,
      arm: 'stock',
      spawnFn: spawnFn as unknown as typeof spawn,
    });
    try {
      adapter.prepare();
      const request = {
        deckDir: root,
        deckFiles: ['a.dck', 'b.dck', 'c.dck', 'd.dck'],
        format: 'Commander',
        games: 1,
        seed: 1,
        timeoutMs: 1000,
        timeLimitPerGameMs: 300,
        focalSeat: 1,
      };
      await expect(adapter.runBatch(request)).rejects.toThrow(/spawn failed/);
      // Cleanup removed the failed scratch directory and its owned link only.
      expect(fs.existsSync(scratchCwd)).toBe(false);
      // The frozen resource target survives the failed game byte-identical.
      expect(treeFingerprint(runtimeRes)).toBe(fingerprintBefore);
      expect(fs.readFileSync(path.join(runtimeRes, 'cardsfolder', 'sample'), 'utf8')).toBe(
        'engine resource',
      );
    } finally {
      adapter.dispose();
      fs.rmSync(root, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('uses the actual winner seat even when the focal pilot loses', () => {
    expect(
      parseFocalResult(
        `PILOT_PROGRESS {"turn":20,"stackEventsThisPhase":0}\n${terminal()}\n`,
        '',
        'custom',
        3,
        2000,
      ),
    ).toMatchObject({
      winnerSeat: 2,
      winnerLabel: 'Seat 2',
      turns: 21,
      endReason: 'natural',
    });
    expect(
      parseFocalResult(terminal({ winnerSeat: 0, outcome: 'draw' }), '', 'custom', 3, 2000)
        .winnerSeat,
    ).toBeNull();
  });

  it.each([
    'PILOT_PROGRESS {"turn":20,"stackEventsThisPhase":0}',
    `PILOT_RESULT {`,
    `${terminal()}\n${terminal()}`,
    terminal({ focalSeat: 1 }),
    terminal({ arm: 'stock' }),
    terminal({ policy: 'forge-default' }),
    terminal({ policy: 'guess' }),
    terminal({ winnerSeat: 3 }),
    terminal({ winnerSeat: undefined }),
    terminal({ oracleWin: true }),
    terminal({ decisions: [{ planId: 'unregistered', kind: 'x', card: 'x' }] }),
    terminal({
      setup: [{ turn: 8, planId: 'unregistered', stage: 'TUTOR', status: 'OFFERED' }],
    }),
  ])('fails closed for invalid result %#', (stdout) => {
    expect(() => parseFocalResult(stdout, '', 'custom', 3, 100)).toThrow();
  });

  it('rejects stderr result markers, unsupported cards and engine-clock output', () => {
    for (const stderr of [
      terminal(),
      'An unsupported card was requested: "x"',
      'Stopping slow match as draw',
    ]) {
      expect(() => parseFocalResult(terminal(), stderr, 'custom', 3, 0)).toThrow();
    }
  });

  it.each(['life-recast-top-search-v17', 'life-recast-top-tutor-v18'] as const)(
    'keeps life-recast evidence with the actual terminal winner for %s',
    (policy) => {
      const decisions = [
        { planId: 'test', kind: 'RECAST_TOP_ORDER', card: 'Aetherflux Reservoir' },
        { planId: 'test', kind: 'RECAST_KEEP_CLEANUP', card: 'Aetherflux Reservoir' },
        { planId: 'test', kind: 'RECAST_CYCLE_RESOLVED', card: "Sensei's Divining Top" },
        { planId: 'test', kind: 'RECAST_PAYOFF_RESOLVED', card: 'Aetherflux Reservoir' },
      ];
      const result = parseFocalResult(
        terminal({ policy, outcome: 'win', winnerSeat: 3, decisions }),
        '',
        'custom',
        3,
        100,
      );
      expect(result.winnerSeat).toBe(3);
      expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ decisions });
    },
  );

  it('persists bounded recast rejections only for active custom plans', () => {
    const rejection = {
      turn: 12,
      phase: 'MAIN1',
      planId: 'test',
      kind: 'INSUFFICIENT_TABLE_LIFE',
      card: 'Aetherflux Reservoir',
    };
    const result = parseFocalResult(
      terminal({ recastRejections: [rejection] }),
      '',
      'custom',
      3,
      100,
    );
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({
      outcome: 'loss',
      decisions: [],
      recastRejections: [rejection],
    });
    for (const recastRejections of [
      [{ ...rejection, planId: 'unregistered' }],
      Array.from({ length: 25 }, (_, turn) => ({ ...rejection, turn })),
    ]) {
      expect(() =>
        parseFocalResult(terminal({ recastRejections }), '', 'custom', 3, 100),
      ).toThrow();
    }
    expect(() =>
      parseFocalResult(
        terminal({
          arm: 'stock',
          policy: 'forge-default',
          plans: [],
          recastRejections: [rejection],
        }),
        '',
        'stock',
        3,
        100,
      ),
    ).toThrow('does not match');
  });

  it('keeps shared setup evidence independently of the natural outcome', () => {
    const setup = [
      {
        turn: 9,
        planId: 'test',
        stage: 'DEPLOY',
        status: 'MISSING_PIECE',
        card: 'Staff of Domination',
      },
      {
        turn: 8,
        planId: 'test',
        stage: 'TUTOR',
        status: 'TARGET_UNAVAILABLE',
        card: 'Staff of Domination',
      },
    ];
    const result = parseFocalResult(
      terminal({ policy: 'shared-combo-setup-v19', setup }),
      '',
      'custom',
      3,
      100,
    );
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ outcome: 'loss', setup });
  });

  it.each([
    ['mana-engine-first-v20', 'ENGINE_TARGET_SELECTED'],
    ['mana-engine-tutors-v21', 'ENGINE_TARGET_SELECTED'],
    ['mana-engine-seed-v22', 'ENGINE_SEED_TARGET_SELECTED'],
  ])(
    'preserves a selected engine piece without promoting it to a payoff or a win (%s)',
    (policy, status) => {
      const setup = [
        {
          turn: 8,
          planId: 'test',
          stage: 'TUTOR',
          status,
          card: 'Forensic Gadgeteer',
        },
      ];
      const result = parseFocalResult(terminal({ policy, setup }), '', 'custom', 3, 100);
      expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ outcome: 'loss', setup });
    },
  );

  it.each([
    'mana-engine-retention-v23',
    'mana-engine-recovery-v24',
    'shared-piece-retention-v44',
    'shared-terminal-pod-v45',
    'stock-first-persist-v46',
    'stock-first-finish-v47',
    'stock-first-mana-v48',
    'stock-first-mana-tutor-v49',
    'stock-first-recast-tutor-v50',
    'stock-first-funded-persist-v51',
    'stock-first-persist-commander-v52',
    'stock-first-persist-native-v53',
    'stock-first-persist-draw-v54',
    'stock-first-persist-return-swing-v55',
    'stock-first-recast-finish-v57',
    'stock-first-recast-development-v58',
  ])('persists a recorded engine exit without treating it as a payoff (%s)', (policy) => {
    const engineExits = [
      {
        turn: 8,
        phase: 'MAIN2',
        card: 'Forensic Gadgeteer',
        to: 'Graveyard',
        resolvingCard: 'Diabolic Edict',
      },
    ];
    const result = parseFocalResult(terminal({ policy, engineExits }), '', 'custom', 3, 100);
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ outcome: 'loss', engineExits });
    expect(() =>
      parseFocalResult(
        terminal({ arm: 'stock', policy: 'forge-default', plans: [], engineExits }),
        '',
        'stock',
        3,
        100,
      ),
    ).toThrow('does not match');
  });

  it.each([
    ['mana-engine-recovery-v24', 'LOOP_RECOVERY_RESOLVED'],
    ['mana-engine-ruins-upkeep-v25', 'LOOP_RECOVERY_UPKEEP_RESOLVED'],
  ])('keeps verified Monolith recovery separate from a payoff (%s)', (policy, kind) => {
    const decisions = [{ planId: 'test', kind, card: 'Basalt Monolith' }];
    const result = parseFocalResult(terminal({ policy, decisions }), '', 'custom', 3, 100);
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({
      outcome: 'loss',
      oracleWin: false,
      decisions,
    });
  });

  it.each([
    ['mana-engine-combat-retention-v26', 'LOOP_ENGINE_HOLD_ATTACK', 'Forensic Gadgeteer'],
    ['stock-first-persist-blocker-first-v56', 'BLOCKER_BEFORE_REMOVAL', 'Lyra Dawnbringer'],
  ])('preserves a defensive decision without crediting a payoff (%s)', (policy, kind, card) => {
    const decisions = [{ planId: 'test', kind, card }];
    const result = parseFocalResult(terminal({ policy, decisions }), '', 'custom', 3, 100);
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ outcome: 'loss', decisions });
  });

  it('preserves a funding rejection in terminal and watchdog evidence', () => {
    const setup = [
      {
        turn: 8,
        phase: 'MAIN1',
        planId: 'test',
        stage: 'FUND',
        status: 'UNSUPPORTED_COST_MODIFIER',
        card: 'Sphere of Resistance',
      },
    ];
    const result = parseFocalResult(
      terminal({ policy: 'mana-loop-cost-scope-v27', setup }),
      '',
      'custom',
      3,
      100,
    );
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({
      outcome: 'loss',
      decisions: [],
      setup,
    });
    expect(
      forgeFocalProgressSchema.parse({ turn: 8, stackEventsThisPhase: 0, setup }).setup,
    ).toEqual(setup);
  });

  it('preserves a graveyard deployment offer without treating it as combo completion', () => {
    const setup = [
      {
        turn: 30,
        phase: 'MAIN1',
        planId: 'test',
        stage: 'DEPLOY',
        status: 'GRAVEYARD_CAST_OFFERED',
        card: 'Blasting Station',
      },
    ];
    const decisions = [{ planId: 'test', kind: 'PERSIST_DEPLOY', card: 'Blasting Station' }];
    const result = parseFocalResult(
      terminal({ policy: 'shared-persist-graveyard-casting-v36', setup, decisions }),
      '',
      'custom',
      3,
      100,
    );
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({
      outcome: 'loss',
      setup,
      decisions,
    });
    expect(
      forgeFocalProgressSchema.parse({ turn: 30, stackEventsThisPhase: 0, setup }).setup,
    ).toEqual(setup);
  });

  it('preserves draw access and the actual card found without claiming a combo payoff', () => {
    const setup = [
      { planId: 'test', stage: 'TUTOR', status: 'DRAW_SOURCE_SELECTED', card: 'The One Ring' },
    ];
    const decision = { planId: 'test', kind: 'PLAN_DRAW_FOUND', card: 'Twilight Shepherd' };
    const ordered = { planId: 'test', kind: 'PLAN_DRAW_ORDER', card: 'Twilight Shepherd' };
    const result = parseFocalResult(
      terminal({
        policy: 'shared-revealed-access-v43',
        setup: [{ turn: 8, phase: 'END_OF_TURN', ...setup[0] }],
        decisions: [ordered, decision],
      }),
      '',
      'custom',
      3,
      100,
    );
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({
      outcome: 'loss',
      decisions: [ordered, decision],
    });
    const verifiedActions = [{ turn: 12, phase: 'MAIN1', decision }];
    expect(
      forgeFocalProgressSchema.parse({ turn: 12, stackEventsThisPhase: 1, verifiedActions })
        .verifiedActions,
    ).toEqual(verifiedActions);
  });

  it('preserves why an assembled persist line did not start in terminal and watchdog evidence', () => {
    const setup = [
      {
        turn: 34,
        phase: 'MAIN2',
        planId: 'test',
        stage: 'EXECUTE',
        status: 'PERSIST_COUNTER_PRESENT',
        card: 'Twilight Shepherd',
      },
    ];
    const decisions = [{ planId: 'test', kind: 'PERSIST_ASSEMBLED', card: 'Twilight Shepherd' }];
    const result = parseFocalResult(
      terminal({ policy: 'shared-persist-start-eligibility-v35', setup, decisions }),
      '',
      'custom',
      3,
      100,
    );
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({
      outcome: 'loss',
      setup,
      decisions,
    });
    expect(
      forgeFocalProgressSchema.parse({ turn: 34, stackEventsThisPhase: 0, setup }).setup,
    ).toEqual(setup);
  });

  it('preserves partial assembly evidence without attributing a win to it', () => {
    const setup = [
      { stage: 'TUTOR', status: 'SEED_TARGET_SELECTED', card: "Sensei's Divining Top" },
      { stage: 'TUTOR', status: 'PARTIAL_TARGET_SELECTED', card: 'Mystic Forge' },
      { stage: 'DEPLOY', status: 'PARTIAL_OFFERED', card: "Sensei's Divining Top" },
    ].map((check, index) => ({ turn: 8, phase: 'MAIN1', planId: `plan-${index}`, ...check }));
    const result = parseFocalResult(
      terminal({
        policy: 'shared-native-continuation-v33',
        plans: setup.map((check) => check.planId),
        setup,
      }),
      '',
      'custom',
      3,
      100,
    );
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ outcome: 'loss', setup });
    expect(
      forgeFocalProgressSchema.parse({ turn: 8, stackEventsThisPhase: 0, setup }).setup,
    ).toEqual(setup);
  });

  it('keeps a failed persist return separate from a resolved mill', () => {
    const decisions = [
      { planId: 'test', kind: 'PERSIST_LIBRARY_EMPTIED', card: 'Seat 2' },
      { planId: 'test', kind: 'PERSIST_RETURN_UNCONFIRMED', card: 'Twilight Shepherd' },
    ];
    const result = parseFocalResult(
      terminal({ policy: 'shared-persist-revalidation-v34', decisions }),
      '',
      'custom',
      3,
      100,
    );
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ outcome: 'loss', decisions });
  });

  it.each([
    'shared-plan-coordinator-v28',
    'shared-plan-legal-move-v29',
    'shared-plan-payoff-recovery-v30',
    'shared-plan-payoff-conversion-v31',
    'shared-partial-assembly-v32',
  ] as const)(
    'preserves an abandoned plan and a reserved piece without crediting a payoff (%s)',
    (policy) => {
      const setup = [
        {
          turn: 8,
          phase: 'MAIN1',
          planId: 'test',
          stage: 'PLAN',
          status: 'PLAN_INACCESSIBLE',
          card: 'Good-Fortune Unicorn',
        },
      ];
      const decisions = [
        { planId: 'test', kind: 'PLAN_RETAIN_SACRIFICE', card: 'Good-Fortune Unicorn' },
      ];
      const result = parseFocalResult(terminal({ policy, setup, decisions }), '', 'custom', 3, 100);
      expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({
        outcome: 'loss',
        setup,
        decisions,
      });
      expect(
        forgeFocalProgressSchema.parse({ turn: 8, stackEventsThisPhase: 0, setup }).setup,
      ).toEqual(setup);
    },
  );

  it('keeps sacrifice-drain evidence without implying a win', () => {
    const decisions = [
      { planId: 'test', kind: 'SAC_DRAIN_RESOLVED', card: 'Zulaport Cutthroat' },
      { planId: 'test', kind: 'SAC_DRAIN_CYCLE_RESOLVED', card: 'Hapatra, Vizier of Poisons' },
    ];
    const result = parseFocalResult(
      terminal({ policy: 'sacrifice-drain-v12', decisions }),
      '',
      'custom',
      3,
      100,
    );
    expect(result.winnerSeat).toBe(2);
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ outcome: 'loss', decisions });
  });

  it('keeps native line progress separate from the terminal winner', () => {
    const decisions = [
      { planId: '2645-3043', kind: 'NATIVE_PROGRESS', card: 'Staff of Domination' },
    ];
    const result = parseFocalResult(
      terminal({ policy: 'native-payoff-v13', plans: ['2645-3043'], decisions }),
      '',
      'custom',
      3,
      100,
    );
    expect(result.winnerSeat).toBe(2);
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ outcome: 'loss', decisions });
  });

  it('freezes launcher and recipe bytes, uses isolated paths, and ignores results from failed or killed children', async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-focal-test-'));
    fs.mkdirSync(path.join(root, 'res', 'cardsfolder'), { recursive: true });
    fs.mkdirSync(path.join(root, 'res', 'editions'));
    fs.writeFileSync(path.join(root, 'res', 'cardsfolder', 'sample'), 'engine resource');
    fs.writeFileSync(path.join(root, 'build.txt'), '2026-12-28 18:15:08\n');
    fs.writeFileSync(
      path.join(root, 'forge-gui-desktop-2.0.17-SNAPSHOT-jar-with-dependencies.jar'),
      'engine',
    );
    const launcherJar = path.join(root, 'pilot.jar');
    const recipeFile = path.join(root, 'recipes.tsv');
    fs.writeFileSync(launcherJar, 'launcher');
    fs.writeFileSync(recipeFile, 'original recipes');
    const spawned: Array<{ args: string[]; cwd: string; env: Record<string, string> }> = [];
    const spawnFn = vi.fn(
      (_command: string, args: string[], options: { cwd: string; env: Record<string, string> }) => {
        spawned.push({ args, cwd: options.cwd, env: options.env });
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        });
        expect(args.filter((arg) => arg === '-c' || arg === '-S')).toEqual([]);
        expect(args.slice(-7, -4)).toEqual(['custom', '3', path.join(root, 'a.dck')]);
        expect(fs.readFileSync(args.at(-1)!, 'utf8')).toBe('original recipes');
        // The scratch res link resolves to the frozen runtime resources.
        expect(
          fs.readFileSync(path.join(options.cwd, 'res', 'cardsfolder', 'sample'), 'utf8'),
        ).toBe('engine resource');
        expect(fs.lstatSync(path.join(options.cwd, 'res')).isSymbolicLink()).toBe(true);
        return Object.assign(child, {
          kill: vi.fn(() => {
            child.emit('close', null);
            return true;
          }),
        });
      },
    );
    const options = {
      forgeHome: root,
      launcherJar,
      recipeFile,
      arm: 'custom' as const,
      spawnFn: spawnFn as unknown as typeof spawn,
    };
    const adapter = new ForgeFocalAdapter(options);
    try {
      adapter.prepare();
      fs.writeFileSync(recipeFile, 'changed recipes');
      const changedRecipe = new ForgeFocalAdapter(options);
      expect(changedRecipe.focalExecution.adapterVersion).toBe(
        adapter.focalExecution.adapterVersion,
      );
      expect(changedRecipe.focalExecution.pilotProfile).not.toBe(
        adapter.focalExecution.pilotProfile,
      );
      fs.writeFileSync(launcherJar, 'changed launcher');
      expect(() => changedRecipe.prepare()).toThrow(/changed while preparing/);
      const request = {
        deckDir: root,
        deckFiles: ['a.dck', 'b.dck', 'c.dck', 'd.dck'],
        format: 'Commander',
        games: 1,
        seed: 123,
        timeoutMs: 1000,
        timeLimitPerGameMs: 300,
        focalSeat: 3,
      };
      for (const exit of ['success', 'failure', 'watchdog'] as const) {
        const result = adapter.runBatch(request);
        const call = spawnFn.mock.results.at(-1);
        if (call?.type !== 'return') {
          // Surface the batch failure here instead of as an unhandled rejection.
          await result.catch(() => undefined);
          throw new Error('focal child was not started');
        }
        const child = call.value;
        child.stdout.write(`${terminal()}\n`);
        if (exit === 'watchdog') await vi.advanceTimersByTimeAsync(300);
        else child.emit('close', exit === 'success' ? 0 : 1);
        const batch = await result;
        expect(batch.parsed.games).toHaveLength(exit === 'success' ? 1 : 0);
        expect(batch.slotWatchdogExpired).toBe(exit === 'watchdog');
      }
      expect(new Set(spawned.map(({ cwd }) => cwd)).size).toBe(3);
      // Scratch cleanup removed the per-game res links, not the frozen
      // runtime resources they pointed at.
      const firstArgs = spawned[0]?.args;
      if (!firstArgs) throw new Error('focal child was not started');
      const runtimeDir = path.dirname(
        firstArgs[firstArgs.indexOf('-cp') + 1]!.split(path.delimiter)[0]!,
      );
      expect(fs.existsSync(path.join(runtimeDir, 'res', 'cardsfolder', 'sample'))).toBe(true);
      for (const { cwd, env } of spawned) {
        expect(env.HOME).toBe(path.join(cwd, 'home'));
        expect(Object.keys(env).sort()).toEqual([
          'HOME',
          'XDG_CACHE_HOME',
          'XDG_CONFIG_HOME',
          'XDG_DATA_HOME',
        ]);
        expect(fs.existsSync(cwd)).toBe(false);
      }
    } finally {
      adapter.dispose();
      fs.rmSync(root, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });
});
