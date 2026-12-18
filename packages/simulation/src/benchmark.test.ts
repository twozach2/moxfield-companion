import { describe, expect, it } from 'vitest';
import type {
  EngineProbeResult,
  RunBatchRequest,
  ValidateDeckRequest,
  BatchRunResult,
} from './adapter.js';
import type { SimulationEngineAdapter } from './adapter.js';
import type { DeckForgeValidation } from './cardsfolder.js';
import type { ParsedSimOutput } from './consoleParser.js';
import { runBenchmark, SIMULATION_ADAPTER_VERSION, type GauntletDeckInput } from './benchmark.js';
import {
  closeDatabase,
  deckRevisions,
  decks,
  listBenchmarkPacks,
  openDatabase,
  type DatabaseHandle,
} from '@moxfield-companion/storage';
import { computeGauntletConfigDigest } from '@moxfield-companion/domain';
import type { ConverterSlot } from './deckConverter.js';

const FOCAL_HASH = 'a'.repeat(64);
const OPP_HASH = 'b'.repeat(64);

function deckInput(deckId: string, name: string, hash: string): GauntletDeckInput {
  const slots: ConverterSlot[] = [
    { board: 'commanders', quantity: 1, rawName: `Commander of ${name}`, setCode: 'dds' },
    { board: 'mainboard', quantity: 99, rawName: 'Island', setCode: 'dds' },
  ];
  return {
    deckId,
    name,
    revisionId: `rev-${deckId}`,
    functionalHash: hash,
    slots,
  };
}

const POD_DECKS: [GauntletDeckInput, GauntletDeckInput, GauntletDeckInput, GauntletDeckInput] = [
  deckInput('focal-1', 'Focal Deck', FOCAL_HASH),
  deckInput('opp-1', 'Opp One', OPP_HASH),
  deckInput('opp-2', 'Opp Two', OPP_HASH),
  deckInput('opp-3', 'Opp Three', OPP_HASH),
];

/**
 * The run row references real deck/revision rows (foreign keys), so the
 * pod's archives rows must exist before the benchmark starts.
 */
function seedPod(handle: DatabaseHandle): void {
  for (const deck of POD_DECKS) {
    handle.db
      .insert(decks)
      .values({
        id: deck.deckId,
        source: 'test',
        externalId: `ext-${deck.deckId}`,
        name: deck.name,
        visibility: 'public',
        format: 'commander',
        sourceUrl: null,
        status: 'active',
        currentRevisionId: deck.revisionId,
        lastSeenAt: '2026-01-01T00:00:00Z',
        lastSuccessAt: null,
        createdAt: '2026-01-01T00:00:00Z',
      })
      .run();
    handle.db
      .insert(deckRevisions)
      .values({
        id: deck.revisionId,
        deckId: deck.deckId,
        contentHash: `content-${deck.deckId}`,
        functionalHash: deck.functionalHash,
        printingHash: `printing-${deck.deckId}`,
        sourceUpdatedAt: null,
        observedAt: '2026-01-01T00:00:00Z',
        normalizationVersion: 'test-v1',
        rawRef: null,
        completeness: 'complete',
      })
      .run();
  }
}

function gameLine(gameNumber: number, winnerSeat: number, ms: number): string {
  return `Game Result: Game ${gameNumber} ended in ${ms} ms. Ai(${winnerSeat})-Winner has won!`;
}

function parsedOutput(lines: string[], unsupported: string[] = []): ParsedSimOutput {
  return {
    engineBuild: '2.0.16-test',
    games: lines.map((line) => {
      const match = /Game (\d+) ended in (\d+) ms\. Ai\((\d+)\)/.exec(line);
      return {
        gameNumber: Number(match?.[1] ?? 1),
        winnerSeat: Number(match?.[3] ?? 1),
        winnerLabel: 'Winner',
        seatLabels: [],
        turns: 10,
        durationMs: Number(match?.[2] ?? 1000),
        resultText: line,
      };
    }),
    unsupportedCards: unsupported.map((name) => ({ name, set: 'M21' })),
    incompleteBlocks: 0,
  };
}

interface FakeAdapterOptions {
  gamesPerCall?: number;
  killed?: boolean;
  unsupported?: string[];
  validateInvalid?: boolean;
}

function fakeAdapter(
  options: FakeAdapterOptions = {},
): SimulationEngineAdapter & { calls: RunBatchRequest[] } {
  const calls: RunBatchRequest[] = [];
  const probe: EngineProbeResult = {
    ok: true,
    home: '/fake',
    jar: '/fake/forge.jar',
    build: '2.0.16-test',
    cardFiles: 10,
    detail: null,
  };
  const validation: DeckForgeValidation = options.validateInvalid
    ? { valid: false, unknownCards: ['Bad Card'], unknownSets: [] }
    : { valid: true, unknownCards: [], unknownSets: [] };
  return {
    engineLocation: { home: '/fake', jar: '/fake/forge.jar', jarVersion: '2.0.16-test' },
    probe: async () => probe,
    validateDeck: async (_request: ValidateDeckRequest) => validation,
    runBatch: async (request: RunBatchRequest): Promise<BatchRunResult> => {
      calls.push(request);
      const games = options.gamesPerCall ?? request.games;
      const lines: string[] = [];
      for (let i = 0; i < games; i++) {
        lines.push(gameLine(i + 1, (i % 4) + 1, 1000 + i));
      }
      return {
        parsed: parsedOutput(lines, options.unsupported ?? []),
        exitCode: options.killed ? null : 0,
        killed: options.killed ?? false,
        wallMs: games * 10,
        stdout: '',
        stderr: '',
      };
    },
    stop: () => {},
    calls,
  };
}

function runOptions(): Parameters<typeof runBenchmark>[2] {
  const pack: import('@moxfield-companion/contracts').GauntletPackManifest = {
    schemaVersion: 1,
    packId: 'pack-pilot-test',
    name: 'Pilot pack',
    seatPolicy: 'balanced-24-v1',
    scenarios: [
      {
        slug: 'aggro-1',
        archetype: 'aggro',
        opponents: [
          { deckId: 'opp-1', revisionId: 'rev-opp-1', functionalHash: OPP_HASH },
          { deckId: 'opp-2', revisionId: 'rev-opp-2', functionalHash: OPP_HASH },
          { deckId: 'opp-3', revisionId: 'rev-opp-3', functionalHash: OPP_HASH },
        ],
      },
    ],
  };
  return {
    pack,
    packDigest: 'c'.repeat(64),
    focal: POD_DECKS[0],
    opponentDecks: new Map([
      ['opp-1', POD_DECKS[1]],
      ['opp-2', POD_DECKS[2]],
      ['opp-3', POD_DECKS[3]],
    ]),
    gamesPerArchetype: 5,
    timeLimitPerGameMs: 1000,
    rulesProfile: { rulesetId: 'test-ruleset' },
    runDir: '/tmp/gauntlet-test-run',
    gamesPerBatch: 3,
    now: (() => {
      let tick = 0;
      return () => new Date(Date.UTC(2026, 0, 1, 12, 0, tick++)).toISOString();
    })(),
  };
}

describe('runBenchmark', () => {
  it('records trials with seat rotation and focal-centric outcomes', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedPod(handle);
      const adapter = fakeAdapter();
      const result = await runBenchmark(handle, adapter, runOptions());
      expect(result.status).toBe('complete');
      expect(result.report.ok).toBe(true);
      // 5 games, batches of 3 -> batches of 3 + 2.
      expect(adapter.calls).toHaveLength(2);
      expect(adapter.calls[0]?.games).toBe(3);
      expect(adapter.calls[1]?.games).toBe(2);
      // Batch 1 seat order is the identity permutation (focal at seat 1);
      // batch 2 puts the focal deck at seat 2 (permutation #1).
      expect(adapter.calls[0]?.deckFiles[0]).toBe('Focal-Deck.dck');
      expect(adapter.calls[1]?.deckFiles[0]).toBe('Opp-One.dck');
      // Fake winners restart per batch (seats 1..4 cycling): batch 1
      // (focal seat 1) yields win,loss,loss; batch 2 (focal seat 2) yields
      // loss,win.
      expect(result.report.archetypes[0]?.wins).toBe(2);
      expect(result.report.archetypes[0]?.losses).toBe(3);
      expect(result.report.archetypes[0]?.resolved).toBe(5);
      // Pack registered exactly once.
      expect(listBenchmarkPacks(handle.db)).toHaveLength(1);
    } finally {
      closeDatabase(handle);
    }
  });

  it('records timeouts for unfinished games when the watchdog kills a batch', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedPod(handle);
      const adapter = fakeAdapter({ gamesPerCall: 1, killed: true });
      const result = await runBenchmark(handle, adapter, runOptions());
      expect(result.status).toBe('complete');
      // Each killed batch still completes its first game: 2 resolved,
      // 3 unfinished games recorded as timeouts.
      expect(result.report.archetypes[0]?.timeouts).toBe(3);
      expect(result.report.archetypes[0]?.resolved).toBe(2);
    } finally {
      closeDatabase(handle);
    }
  });

  it('aborts the run when the engine reports unsupported cards', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedPod(handle);
      const adapter = fakeAdapter({ gamesPerCall: 2, unsupported: ['Bad Card'] });
      const result = await runBenchmark(handle, adapter, runOptions());
      expect(result.status).toBe('failed');
      expect(result.report.ok).toBe(false);
      expect(result.report.warnings.some((w) => w.includes('unsupported cards'))).toBe(true);
    } finally {
      closeDatabase(handle);
    }
  });

  it('refuses to run when any pod deck fails engine validation', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedPod(handle);
      const adapter = fakeAdapter({ validateInvalid: true });
      await expect(runBenchmark(handle, adapter, runOptions())).rejects.toThrow(
        /deck validation failed/,
      );
    } finally {
      closeDatabase(handle);
    }
  });

  it('binds the run to a config digest covering every input', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedPod(handle);
      const adapter = fakeAdapter();
      const result = await runBenchmark(handle, adapter, runOptions());
      const expected = computeGauntletConfigDigest({
        packId: 'pack-pilot-test',
        packDigest: 'c'.repeat(64),
        focalFunctionalHash: FOCAL_HASH,
        engineBuild: '2.0.16-test',
        gamesPerArchetype: 5,
        seatPolicy: 'balanced-24-v1',
        timeLimitPerGameMs: 1000,
        rulesProfile: { rulesetId: 'test-ruleset' },
        adapterVersion: SIMULATION_ADAPTER_VERSION,
      });
      expect(result.report.configDigest).toBe(expected);
    } finally {
      closeDatabase(handle);
    }
  });
});
