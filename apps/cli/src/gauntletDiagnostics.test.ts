import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { gauntletDiagnosticsReportSchema } from '@moxfield-companion/contracts';
import {
  closeDatabase,
  ensureExperimentSlots,
  findOrCreateExperiment,
  listBenchmarkScenarios,
  listDecks,
  openDatabase,
  registerBenchmarkPack,
} from '@moxfield-companion/storage';
import { cleanTempDirs, makeTempDir, runCli, stubHermeticGateDefaults } from './testSupport.js';

const NOW = '2026-01-01T00:00:00.000Z';
const PACK_ID = 'diagnostics-pack';
const DIGEST = 'a'.repeat(64);
const SEAT_POLICY = 'trial-balanced-24-v2';
const PROFILE = 'focal:custom:fixture';
const PLAN_ID = 'fixture-plan';
const MILESTONE = { planId: PLAN_ID, kind: 'LOOP_PAYOFF_RESOLVED', card: 'Walking Ballista' };
const FUNDING = { turn: 8, planId: PLAN_ID, stage: 'FUND', status: 'INSUFFICIENT_PROJECTED_MANA' };
const REJECTION = { turn: 8, planId: PLAN_ID, kind: 'CAST_RESTRICTION', card: 'Rule of Law' };
const UNSUPPORTED = {
  ...FUNDING,
  status: 'UNSUPPORTED_COST_MODIFIER',
  card: 'Sphere of Resistance',
};
const OFFERED = { ...FUNDING, status: 'OFFERED' };

beforeEach(() => {
  stubHermeticGateDefaults();
  vi.stubEnv('GAUNTLET_ENABLED', 'false');
  vi.stubEnv('FORGE_HOME', '');
});

afterEach(() => {
  process.exitCode = 0;
  vi.unstubAllEnvs();
  cleanTempDirs();
});

async function seedDiagnostics() {
  const dir = makeTempDir('gauntlet-diagnostics-');
  const dbPath = path.join(dir, 'library.sqlite');
  const imported = await runCli(dbPath, [
    'import',
    '--manifest',
    path.resolve(import.meta.dirname, '../../../fixtures/synthetic/manifest.json'),
  ]);
  expect(imported.exitCode).toBe(0);
  const handle = openDatabase(dbPath);
  try {
    const decks = listDecks(handle.db);
    const focal = decks.find((deck) => deck.externalId === 'sunfall-vanguard');
    const opponent = decks.find((deck) => deck.externalId === 'ember-brew');
    if (!focal?.currentRevisionId || !opponent?.currentRevisionId) {
      throw new Error('fixture decks missing');
    }
    const revisionId = focal.currentRevisionId;
    const opponentBinding = {
      deckId: opponent.id,
      revisionId: opponent.currentRevisionId,
      functionalHash: 'c'.repeat(64),
    };
    registerBenchmarkPack(handle.db, {
      id: PACK_ID,
      digest: DIGEST,
      name: 'Diagnostics fixture pack',
      seatPolicy: SEAT_POLICY,
      createdAt: NOW,
      scenarios: [
        {
          slug: 'diagnostics',
          archetype: 'aggro',
          opponentDeckIds: [opponent.id, opponent.id, opponent.id],
          opponents: [opponentBinding, opponentBinding, opponentBinding],
        },
      ],
    });
    const { experiment } = findOrCreateExperiment(handle.db, {
      packId: PACK_ID,
      packDigest: DIGEST,
      seatPolicy: SEAT_POLICY,
      focalDeckId: focal.id,
      focalRevisionId: revisionId,
      focalFunctionalHash: 'b'.repeat(64),
      engineBuild: 'fixture-engine',
      engineHome: '/fixture/private-engine',
      adapterVersion: 'forge-focal-v1:fixture',
      rulesProfile: {},
      timeLimitPerGameMs: 120_000,
      pilotProfile: PROFILE,
      pilotMc: 'off',
      collectionMode: 'exploratory',
      now: NOW,
      experimentKey: 'fixture-key',
      targetGamesPerArchetype: 24,
    });
    const scenarios = listBenchmarkScenarios(handle.db, PACK_ID);
    ensureExperimentSlots(
      handle.db,
      { ...experiment, targetGamesPerArchetype: 48 },
      scenarios,
      NOW,
    );
    const record = handle.sqlite.prepare(`
      UPDATE gauntlet_experiment_slots
      SET state = 'resolved', end_reason = ?, outcome = ?, focal_outcome = ?,
          winner_seat = CASE WHEN ? = 'win' THEN focal_seat ELSE NULL END,
          turns = ?, message = ?
      WHERE experiment_id = ? AND slot_index = ?
    `);
    const readSeat = handle.sqlite.prepare<{ id: string; index: number }, { focal_seat: number }>(`
      SELECT focal_seat FROM gauntlet_experiment_slots WHERE experiment_id = @id AND slot_index = @index
    `);
    for (const index of [0, 24]) {
      const seat = readSeat.get({ id: experiment.id, index });
      if (!seat) throw new Error('fixture slot missing');
      const terminal = JSON.stringify({
        focalSeat: seat.focal_seat,
        arm: 'custom',
        policy: 'stock-first-recast-development-v58',
        outcome: 'win',
        winnerSeat: seat.focal_seat,
        turns: 10,
        oracleWin: false,
        plans: [PLAN_ID],
        decisions: [MILESTONE, MILESTONE],
        setup: [FUNDING, UNSUPPORTED, OFFERED],
      });
      record.run('natural', 'win', 'win', 'win', 10, terminal, experiment.id, index);
    }
    const watchdog = JSON.stringify({
      reason: 'focal slot wall-clock watchdog expired',
      progress: {
        turn: 8,
        stackEventsThisPhase: 1,
        verifiedActions: [{ turn: 7, decision: MILESTONE }],
        setup: [FUNDING],
        recastRejections: [REJECTION],
      },
    });
    record.run('watchdog', 'timeout', 'timeout', 'timeout', 8, watchdog, experiment.id, 1);
    record.run('natural', 'draw', 'draw', 'draw', 9, '{private-raw-trace', experiment.id, 2);
    record.run('watchdog', 'timeout', 'timeout', 'timeout', null, null, experiment.id, 3);
    record.run('engine_clock', 'timeout', 'timeout', 'timeout', null, null, experiment.id, 4);
    // The pinned experiment revision must survive a change in the deck's current pointer.
    handle.sqlite.prepare('UPDATE decks SET current_revision_id = NULL WHERE id = ?').run(focal.id);
    handle.sqlite.pragma('journal_mode = DELETE');
    return { dir, dbPath, experimentId: experiment.id, deckId: focal.id, revisionId };
  } finally {
    closeDatabase(handle);
  }
}

it('reports observed pilot activity from the planned prefix without modifying the archive', async () => {
  const fixture = await seedDiagnostics();
  const archive = fs.readFileSync(fixture.dbPath);
  const files = fs.readdirSync(fixture.dir).sort();
  const args = ['gauntlet', 'diagnostics', '--experiment', fixture.experimentId];
  const json = await runCli(fixture.dbPath, [
    ...args,
    '--deck',
    'import:sunfall-vanguard',
    '--json',
  ]);
  expect(json.exitCode, json.err).toBe(0);
  expect(json.err).toBe('');
  const report = gauntletDiagnosticsReportSchema.parse(JSON.parse(json.out));
  expect(report).toMatchObject({
    experimentId: fixture.experimentId,
    deckId: fixture.deckId,
    revisionId: fixture.revisionId,
    arm: 'custom',
    pilotProfile: PROFILE,
    packDigest: DIGEST,
    timeLimitPerGameMs: 120_000,
    coverage: { totals: { planned: 24, naturalCompletions: 2, timeouts: 3, pending: 19 } },
    observations: {
      natural: { games: 2, withTelemetry: 1, unknown: 1, invalid: 1 },
      watchdog: { games: 2, withTelemetry: 1, unknown: 1, invalid: 0 },
      otherTimeouts: 1,
      policies: ['stock-first-recast-development-v58'],
      plans: [
        {
          planId: PLAN_ID,
          natural: {
            eligibleGames: 1,
            gamesWithDecision: 1,
            milestones: [{ kind: MILESTONE.kind, card: MILESTONE.card, games: 1, naturalWins: 1 }],
            setup: [
              { stage: FUNDING.stage, status: FUNDING.status, card: null, games: 1 },
              { stage: OFFERED.stage, status: OFFERED.status, card: null, games: 1 },
              {
                stage: UNSUPPORTED.stage,
                status: UNSUPPORTED.status,
                card: UNSUPPORTED.card,
                games: 1,
              },
            ],
          },
          watchdog: {
            observedPlanGames: 1,
            milestones: [{ kind: MILESTONE.kind, card: MILESTONE.card, games: 1 }],
            recastRejections: [{ kind: REJECTION.kind, card: REJECTION.card, games: 1 }],
          },
        },
      ],
    },
  });
  expect(report.actions).toMatchObject([
    {
      planId: PLAN_ID,
      category: 'mana',
      source: 'setup',
      code: 'FUND/INSUFFICIENT_PROJECTED_MANA',
      card: null,
      naturalGames: 1,
      watchdogGames: 1,
    },
    {
      planId: PLAN_ID,
      category: 'pilot-review',
      source: 'setup',
      code: 'FUND/UNSUPPORTED_COST_MODIFIER',
      card: UNSUPPORTED.card,
      naturalGames: 1,
      watchdogGames: 0,
    },
    {
      planId: PLAN_ID,
      category: 'interaction',
      source: 'recast',
      code: REJECTION.kind,
      card: REJECTION.card,
      naturalGames: 0,
      watchdogGames: 1,
    },
  ]);
  expect(report.actions[1]?.nextCheck).toContain('Check pilot support before changing the deck');
  const selected = await runCli(fixture.dbPath, [
    'gauntlet',
    'diagnostics',
    '--deck',
    'sunfall-vanguard',
    '--revision',
    '2',
    '--pack',
    PACK_ID,
    '--pilot',
    'custom',
    '--mode',
    'exploratory',
    '--json',
  ]);
  expect(selected).toEqual(json);
  const noCurrent = await runCli(fixture.dbPath, [
    'gauntlet',
    'diagnostics',
    '--deck',
    'sunfall-vanguard',
    '--revision',
    'current',
    '--json',
  ]);
  expect(noCurrent).toMatchObject({ exitCode: 2, out: '' });
  expect(noCurrent.err).toContain('deck has no current revision');
  const human = await runCli(fixture.dbPath, args);
  expect(human.exitCode, human.err).toBe(0);
  expect(human.out).toContain(
    'natural milestone LOOP_PAYOFF_RESOLVED (Walking Ballista): games 1, focal wins 1',
  );
  expect(human.out).toContain('FUND/INSUFFICIENT_PROJECTED_MANA');
  expect(human.out).toContain('absence never proves no action');
  expect(human.out).toContain('associations with outcomes are not causes');
  expect(human.out).toContain('Deck-building checks (hypotheses; replay before editing)');
  expect(json.out + human.out).not.toMatch(/private-raw-trace|private-engine|stackEventsThisPhase/);
  expect(fs.readdirSync(fixture.dir).sort()).toEqual(files);
  expect(fs.readFileSync(fixture.dbPath).equals(archive)).toBe(true);
});

it('rejects unknown and mismatched selections and an unverified plan', async () => {
  const fixture = await seedDiagnostics();
  const args = ['gauntlet', 'diagnostics', '--experiment'];
  const unknown = await runCli(fixture.dbPath, [...args, 'missing-experiment', '--json']);
  expect(unknown).toMatchObject({ out: '', exitCode: 2 });
  expect(unknown.err).toContain('experiment not found');
  const deck = await runCli(fixture.dbPath, [
    ...args,
    fixture.experimentId,
    '--deck',
    'missing-deck',
  ]);
  expect(deck).toMatchObject({ out: '', exitCode: 2 });
  expect(deck.err).toContain('deck not found');
  const mismatch = await runCli(fixture.dbPath, [
    ...args,
    fixture.experimentId,
    '--deck',
    'ember-brew',
  ]);
  expect(mismatch).toMatchObject({ out: '', exitCode: 2 });
  expect(mismatch.err).toContain('does not belong to deck');
  const handle = openDatabase(fixture.dbPath);
  try {
    handle.sqlite
      .prepare('UPDATE gauntlet_experiments SET pack_digest = ? WHERE id = ?')
      .run('d'.repeat(64), fixture.experimentId);
  } finally {
    closeDatabase(handle);
  }
  const unverified = await runCli(fixture.dbPath, [...args, fixture.experimentId, '--json']);
  expect(unverified).toMatchObject({ out: '', exitCode: 3 });
  expect(unverified.err).toContain('planned allocation unknown');
});
