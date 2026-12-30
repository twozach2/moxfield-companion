import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { gauntletStatusListReportSchema } from '@moxfield-companion/contracts';
import {
  asExecutor,
  closeDatabase,
  ensureExperimentSlots,
  findOrCreateExperiment,
  getRevision,
  listBenchmarkScenarios,
  listDecks,
  openDatabase,
  registerBenchmarkPack,
} from '@moxfield-companion/storage';
import { cleanTempDirs, makeTempDir, runCli, stubHermeticGateDefaults } from './testSupport.js';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const NOW = '2026-01-01T00:00:00.000Z';

// Exercise a real pipe and process boundary; the in-process CLI capture
// cannot detect a partial stdout write on a nonblocking file descriptor.
afterEach(() => {
  vi.unstubAllEnvs();
  cleanTempDirs();
});

it('writes all experiments in a queue JSON report larger than a pipe buffer', async () => {
  stubHermeticGateDefaults();
  vi.stubEnv('GAUNTLET_ENABLED', 'false');
  vi.stubEnv('SCRYFALL_ENABLED', 'false');
  vi.stubEnv('MCP_ENABLED', 'false');
  vi.stubEnv('SPELLBOOK_ENABLED', 'false');
  const dbPath = path.join(makeTempDir('mfc-m10-queue-output-'), 'library.sqlite');
  const imported = await runCli(dbPath, [
    'import',
    '--manifest',
    path.join(ROOT, 'fixtures/synthetic/manifest.json'),
  ]);
  expect(imported.exitCode, imported.err).toBe(0);
  const handle = openDatabase(dbPath);
  try {
    const [focal, opponent] = listDecks(handle.db);
    if (!focal?.currentRevisionId || !opponent?.currentRevisionId)
      throw new Error('missing fixture snapshots');
    const packId = 'queue-output';
    const packDigest = 'a'.repeat(64);
    const seatPolicy = 'trial-balanced-24-v2';
    const focalRevision = getRevision(handle.db, focal.currentRevisionId)!;
    const opponentRevision = getRevision(handle.db, opponent.currentRevisionId)!;
    const ref = {
      deckId: opponent.id,
      revisionId: opponentRevision.id,
      functionalHash: opponentRevision.functionalHash,
    };
    registerBenchmarkPack(handle.db, {
      id: packId,
      name: 'Queue output fixture',
      digest: packDigest,
      seatPolicy,
      createdAt: NOW,
      scenarios: [
        {
          slug: 'table',
          archetype: 'table',
          opponentDeckIds: [opponent.id, opponent.id, opponent.id],
          opponents: [ref, ref, ref],
        },
      ],
    });
    const scenarios = listBenchmarkScenarios(handle.db, packId);
    handle.db.transaction((tx) => {
      const db = asExecutor(tx);
      for (let index = 0; index < 180; index++) {
        const { experiment } = findOrCreateExperiment(db, {
          packId,
          packDigest,
          seatPolicy,
          now: NOW,
          collectionMode: 'exploratory',
          focalDeckId: focal.id,
          focalRevisionId: focalRevision.id,
          focalFunctionalHash: focalRevision.functionalHash,
          rulesProfile: {},
          engineBuild: 'fixture',
          engineHome: '/fixture',
          timeLimitPerGameMs: 120_000,
          adapterVersion: 'fixture',
          pilotProfile: 'default',
          pilotMc: 'off',
          experimentKey: `historical-${index}`,
          targetGamesPerArchetype: 24,
        });
        if (index === 0) ensureExperimentSlots(db, experiment, scenarios, NOW);
      }
    });
  } finally {
    closeDatabase(handle);
  }
  const output = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'),
      path.join(ROOT, 'apps/cli/src/index.ts'),
      '--db',
      dbPath,
      'gauntlet',
      'status',
      '--json',
    ],
    { encoding: 'utf8', env: process.env, timeout: 10_000 },
  );
  expect(output.status, output.stderr).toBe(0);
  const report = gauntletStatusListReportSchema.parse(JSON.parse(output.stdout));
  expect(report.experiments).toHaveLength(180);
  expect(report.queue).toMatchObject({ pending: 24, activeRemaining: 24, etaHours: null });
});
