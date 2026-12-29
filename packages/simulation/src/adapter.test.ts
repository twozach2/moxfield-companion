import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSimArgs, ForgeSimAdapter, type RunBatchRequest } from './adapter.js';
import { buildForgeCardIndex, forgeKnowsEdition, validateForgeDeck } from './cardsfolder.js';
import type { ConverterSlot } from './deckConverter.js';

describe('buildSimArgs', () => {
  const base: RunBatchRequest = {
    deckDir: '/tmp/decks',
    deckFiles: ['A.dck', 'B.dck', 'C.dck', 'D.dck'],
    format: 'Commander',
    games: 5,
    seed: 42,
    timeoutMs: 1000,
  };

  it('builds the verified engine argument contract in seat order', () => {
    expect(buildSimArgs(base)).toEqual([
      'sim',
      '-f',
      'Commander',
      '-D',
      '/tmp/decks',
      '-d',
      'A.dck',
      'B.dck',
      'C.dck',
      'D.dck',
      '-n',
      '5',
      '-S',
      '42',
      '-q',
    ]);
  });

  it('omits the seed flag when no seed is given', () => {
    const args = buildSimArgs({ ...base, seed: null });
    expect(args).not.toContain('-S');
  });

  it('rejects zero games and empty deck lists', () => {
    expect(() => buildSimArgs({ ...base, games: 0 })).toThrow(/positive integer/);
    expect(() => buildSimArgs({ ...base, deckFiles: [] })).toThrow(/at least one deck/);
  });

  it('appends one -a profile per seat and -mc only when configured (ADR-0010)', () => {
    const deckCount = base.deckFiles.length;
    const args = buildSimArgs(base, { profile: 'Hardest', monteCarlo: 'max' });
    const at = args.indexOf('-a');
    expect(at).toBeGreaterThan(0);
    // One profile token per deck, in deck order, before -mc and -q.
    expect(args.slice(at + 1, at + 1 + deckCount)).toEqual(base.deckFiles.map(() => 'Hardest'));
    expect(args.slice(at + 1 + deckCount)).toEqual(['-mc', 'max', '-q']);
    // The engine default configuration appends nothing: byte-identical args.
    expect(buildSimArgs(base, { profile: '', monteCarlo: 'off' })).toEqual(buildSimArgs(base));
    expect(buildSimArgs(base)).toEqual(buildSimArgs(base, { profile: '', monteCarlo: 'off' }));
  });

  it('rejects multi-word or malformed profile names', () => {
    expect(() => buildSimArgs(base, { profile: 'Not A Name', monteCarlo: 'off' })).toThrow(
      /single word/,
    );
    expect(() => buildSimArgs(base, { profile: 'Hardest1', monteCarlo: 'off' })).toThrow(
      /single word/,
    );
  });
});

interface FakeSpawnCall {
  cmd: string;
  args: string[];
  options: { cwd: string; env: Record<string, string>; shell: boolean };
  child: EventEmitter & {
    stdout: EventEmitter | null;
    stderr: EventEmitter | null;
    kill: (signal?: string) => boolean;
  };
}

function fakeSpawn(): {
  calls: FakeSpawnCall[];
  spawnFn: typeof import('node:child_process').spawn;
} {
  const calls: FakeSpawnCall[] = [];
  const spawnFn = ((_cmd: string, args: string[], options: never) => {
    const child = new EventEmitter() as FakeSpawnCall['child'];
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (signal?: string) => {
      child.emit('exit-signal', signal ?? 'SIGTERM');
      // A killed process closes shortly after the signal.
      queueMicrotask(() => child.emit('close', null));
      return true;
    };
    calls.push({ cmd: _cmd, args: [...args], options: options, child });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
  return { calls, spawnFn };
}

/** Create a minimal fake engine home so the adapter's layout check passes. */
function makeFakeEngineHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-home-'));
  fs.mkdirSync(path.join(home, 'res', 'cardsfolder', 'f'), { recursive: true });
  fs.mkdirSync(path.join(home, 'res', 'editions'), { recursive: true });
  fs.writeFileSync(path.join(home, 'res', 'cardsfolder', 'f', 'foo.txt'), 'name:Foo\n');
  fs.writeFileSync(
    path.join(home, 'res', 'cardsfolder', 'f', 'bar.txt'),
    'name:Bar\nalt:Bar Alt\n',
  );
  fs.writeFileSync(path.join(home, 'res', 'editions', 'FOO.txt'), 'Code=FOO\n');
  fs.writeFileSync(
    path.join(home, 'forge-gui-desktop-9.9.9-jar-with-dependencies.jar'),
    'fake jar',
  );
  return home;
}

describe('ForgeSimAdapter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('spawns java with an argument array, empty env, and no shell', async () => {
    const home = makeFakeEngineHome();
    const { calls, spawnFn } = fakeSpawn();
    const adapter = new ForgeSimAdapter({ forgeHome: home, spawnFn });
    const run = adapter.runBatch({
      deckDir: '/tmp/decks',
      deckFiles: ['A.dck'],
      format: 'Commander',
      games: 1,
      seed: null,
      timeoutMs: 10_000,
    });
    const call = calls[0];
    if (!call) {
      throw new Error('engine process was never spawned');
    }
    call.child.stdout?.emit(
      'data',
      Buffer.from('Game Result: Game 1 ended in 5 ms. Ai(1)-X has won!'),
    );
    call.child.emit('close', 0);
    const result = await run;
    expect(call.cmd).toBe('java');
    expect(call.args.slice(0, 4)).toEqual([
      '-Xmx4096m',
      '-jar',
      // The locator resolves the jar with path.join, so expect native separators.
      path.join(home, 'forge-gui-desktop-9.9.9-jar-with-dependencies.jar'),
      'sim',
    ]);
    expect(call.options.env).toEqual({});
    expect(call.options.shell).toBe(false);
    expect(call.options.cwd).toBe(home);
    expect(result.parsed.games).toHaveLength(1);
    expect(result.exitCode).toBe(0);
  });

  it('appends ActiveProcessorCount only when configured', async () => {
    const home = makeFakeEngineHome();
    const { calls, spawnFn } = fakeSpawn();
    const capped = new ForgeSimAdapter({ forgeHome: home, spawnFn, activeProcessors: 2 });
    const run = capped.runBatch({
      deckDir: '/tmp/decks',
      deckFiles: ['A.dck'],
      format: 'Commander',
      games: 1,
      seed: null,
      timeoutMs: 10_000,
    });
    const call = calls[0];
    if (!call) {
      throw new Error('engine process was never spawned');
    }
    call.child.emit('close', 0);
    await run;
    expect(call.args.slice(0, 5)).toEqual([
      '-Xmx4096m',
      '-XX:ActiveProcessorCount=2',
      '-jar',
      path.join(home, 'forge-gui-desktop-9.9.9-jar-with-dependencies.jar'),
      'sim',
    ]);
  });

  it('ignores non-positive activeProcessors (JVM default view)', async () => {
    const home = makeFakeEngineHome();
    const { calls, spawnFn } = fakeSpawn();
    const uncapped = new ForgeSimAdapter({ forgeHome: home, spawnFn, activeProcessors: 0 });
    const run = uncapped.runBatch({
      deckDir: '/tmp/decks',
      deckFiles: ['A.dck'],
      format: 'Commander',
      games: 1,
      seed: null,
      timeoutMs: 10_000,
    });
    const call = calls[0];
    if (!call) {
      throw new Error('engine process was never spawned');
    }
    call.child.emit('close', 0);
    await run;
    expect(call.args.slice(0, 4)).toEqual([
      '-Xmx4096m',
      '-jar',
      path.join(home, 'forge-gui-desktop-9.9.9-jar-with-dependencies.jar'),
      'sim',
    ]);
  });

  it('classifies a watchdog kill without fabricating outcomes', async () => {
    const home = makeFakeEngineHome();
    const { calls, spawnFn } = fakeSpawn();
    const adapter = new ForgeSimAdapter({ forgeHome: home, spawnFn });
    const run = adapter.runBatch({
      deckDir: '/tmp/decks',
      deckFiles: ['A.dck'],
      format: 'Commander',
      games: 5,
      seed: null,
      timeoutMs: 30,
    });
    // No engine output at all: the watchdog fires, kill, close, zero games.
    const result = await run;
    expect(result.killed).toBe(true);
    expect(result.parsed.games).toHaveLength(0);
    expect(calls[0]?.child.kill).toBeDefined();
  });

  it('validates decks against the engine card database, not the engine', async () => {
    const home = makeFakeEngineHome();
    const { spawnFn } = fakeSpawn();
    const adapter = new ForgeSimAdapter({ forgeHome: home, spawnFn });
    const slots: ConverterSlot[] = [
      { board: 'mainboard', quantity: 1, rawName: 'Foo', setCode: 'foo' },
      { board: 'mainboard', quantity: 1, rawName: 'Unknown Card', setCode: 'nope' },
    ];
    const validation = await adapter.validateDeck({ deckName: 'Test', slots });
    expect(validation.valid).toBe(false);
    expect(validation.unknownCards).toEqual(['Unknown Card']);
    expect(validation.unknownSets).toEqual(['nope']);
    const ok = await adapter.validateDeck({
      deckName: 'Test',
      slots: [{ board: 'mainboard', quantity: 1, rawName: 'bar alt', setCode: 'FOO' }],
    });
    expect(ok.valid).toBe(true);
  });

  it('tolerates unknown set codes while blocking unknown cards', async () => {
    const home = makeFakeEngineHome();
    const { spawnFn } = fakeSpawn();
    const adapter = new ForgeSimAdapter({ forgeHome: home, spawnFn });
    const validation = await adapter.validateDeck({
      deckName: 'Test',
      slots: [
        { board: 'mainboard', quantity: 1, rawName: 'Foo', setCode: 'zzz' },
        { board: 'mainboard', quantity: 1, rawName: 'Foo', setCode: 'foo' },
      ],
    });
    // Unknown sets mirror the engine's real tolerance (it falls back to any
    // printing); only unknown card names block a deck.
    expect(validation.valid).toBe(true);
    expect(validation.unknownSets).toEqual(['zzz']);
    expect(validation.unknownCards).toEqual([]);
  });

  it('probes the engine through an empty sim invocation', async () => {
    const home = makeFakeEngineHome();
    const { calls, spawnFn } = fakeSpawn();
    const adapter = new ForgeSimAdapter({ forgeHome: home, spawnFn });
    const run = adapter.probe();
    const call = calls[0];
    call?.child.stdout?.emit(
      'data',
      Buffer.from('18:13:51 [INFO ] GuiBase: APP: Forge v.9.9.9-test\n'),
    );
    call?.child.emit('close', 0);
    const probe = await run;
    expect(probe.ok).toBe(true);
    expect(probe.build).toBe('9.9.9-test');
    expect(probe.cardFiles).toBe(2);
    // JVM prefix + the no-deck sim invocation.
    expect(calls[0]?.args.slice(-2)).toEqual(['sim', '-q']);
  });
});

describe('cardsfolder index', () => {
  it('indexes name and alt entries case-insensitively', () => {
    const home = makeFakeEngineHome();
    const index = buildForgeCardIndex(
      path.join(home, 'res', 'cardsfolder'),
      path.join(home, 'res', 'editions'),
    );
    expect(index.fileCount).toBe(2);
    expect(index.hasCard('Foo')).toBe(true);
    expect(index.hasCard('foo')).toBe(true);
    expect(index.hasCard('Bar Alt')).toBe(true);
    expect(index.hasCard('Nope')).toBe(false);
  });

  it('checks editions by uppercase set code declared inside the file', () => {
    const home = makeFakeEngineHome();
    const index = buildForgeCardIndex(
      path.join(home, 'res', 'cardsfolder'),
      path.join(home, 'res', 'editions'),
    );
    expect(forgeKnowsEdition(index, 'foo')).toBe(true);
    expect(forgeKnowsEdition(index, 'NOPE')).toBe(false);
    expect(forgeKnowsEdition(index, '')).toBe(false);
  });

  it('fails validation closed on empty decks', () => {
    const home = makeFakeEngineHome();
    const index = buildForgeCardIndex(
      path.join(home, 'res', 'cardsfolder'),
      path.join(home, 'res', 'editions'),
    );
    const result = validateForgeDeck(index, 'Empty', []);
    expect(result.valid).toBe(false);
  });
});
