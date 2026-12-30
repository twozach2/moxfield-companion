import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gauntletRevisionCompareReportSchema } from '@moxfield-companion/contracts';
import { computeDeckHashes } from '@moxfield-companion/domain';
import {
  claimNextBatch,
  closeDatabase,
  completeBatch,
  ensureExperimentSlots,
  findOrCreateExperiment,
  getRevision,
  getRevisionCards,
  insertRevision,
  insertRevisionCards,
  listBenchmarkScenarios,
  listDecks,
  openDatabase,
  registerBenchmarkPack,
} from '@moxfield-companion/storage';
import { rowToSlot } from './revisionSlots.js';
import { cleanTempDirs, makeTempDir, runCli, stubHermeticGateDefaults } from './testSupport.js';

const FIXTURE = path.resolve(import.meta.dirname, '../../../fixtures/synthetic/manifest.json');
const NOW = '2026-01-01T00:00:00.000Z';
const PACK = 'revision-ab';
const PACK_DIGEST = 'a'.repeat(64);
const SEAT_POLICY = 'trial-balanced-24-v2';
const PILOT = 'focal:stock';
const ADAPTER = `forge-focal-v1:${'b'.repeat(64)}`;

beforeEach(() => {
  stubHermeticGateDefaults();
  vi.stubEnv('GAUNTLET_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanTempDirs();
});

async function seed(variant: 'valid' | 'stale-opponent') {
  const dbPath = path.join(makeTempDir('mfc-m08-'), 'library.sqlite');
  expect((await runCli(dbPath, ['import', '--manifest', FIXTURE])).exitCode).toBe(0);
  const handle = openDatabase(dbPath);
  try {
    const decks = listDecks(handle.db);
    const focal = decks.find((deck) => deck.externalId === 'sunfall-vanguard');
    if (!focal?.currentRevisionId) throw new Error('missing fixture subject');
    const focalId = focal.id;
    const old = getRevision(handle.db, focal.currentRevisionId)!;
    const cards = getRevisionCards(handle.db, old.id).map(rowToSlot);
    const [removed, changed] = cards.filter((card) => card.board === 'mainboard');
    if (removed === undefined || changed === undefined)
      throw new Error('fixture needs two mainboard cards');
    const added = { ...removed, rawName: 'Replacement Fixture', oracleId: null };
    const revised = cards
      .filter((card) => card !== removed)
      .map((card) => (card === changed ? { ...card, quantity: card.quantity + 1 } : card));
    revised.push(added);
    const hashes = computeDeckHashes(revised);
    const candidate = insertRevision(handle.db, {
      ...old,
      ...hashes,
      id: 'explicit-candidate',
      contentHash: hashes.printingHash,
    });
    insertRevisionCards(handle.db, candidate.id, revised);
    const opponents = ['ember-brew', 'tide-partners', 'ember-brew'].map((localKey) => {
      const deck = decks.find((entry) => entry.externalId === localKey);
      if (!deck?.currentRevisionId) throw new Error(`missing fixture opponent ${localKey}`);
      const revision = getRevision(handle.db, deck.currentRevisionId)!;
      return { deckId: deck.id, revisionId: revision.id, functionalHash: revision.functionalHash };
    });
    if (variant === 'stale-opponent') opponents[0]!.functionalHash = 'f'.repeat(64);
    registerBenchmarkPack(handle.db, {
      id: PACK,
      name: 'Frozen revision fixture',
      digest: PACK_DIGEST,
      seatPolicy: SEAT_POLICY,
      createdAt: NOW,
      scenarios: [
        {
          slug: 'table',
          archetype: 'table',
          opponentDeckIds: opponents.map((ref) => ref.deckId),
          opponents,
        },
      ],
    });
    const scenarios = listBenchmarkScenarios(handle.db, PACK);
    function settle(revision: typeof old, win: boolean) {
      const { experiment } = findOrCreateExperiment(handle.db, {
        packId: PACK,
        packDigest: PACK_DIGEST,
        seatPolicy: SEAT_POLICY,
        focalDeckId: focalId,
        focalRevisionId: revision.id,
        focalFunctionalHash: revision.functionalHash,
        engineBuild: 'fixture-engine',
        engineHome: '/not-installed',
        adapterVersion: ADAPTER,
        rulesProfile: { rulesetId: 'fixture' },
        timeLimitPerGameMs: 120_000,
        pilotProfile: PILOT,
        pilotMc: 'off',
        collectionMode: 'exploratory',
        now: NOW,
        experimentKey: `experiment-${revision.id}`,
        targetGamesPerArchetype: 24,
      });
      ensureExperimentSlots(handle.db, experiment, scenarios, NOW);
      // The unplayed candidate has fewer resolved slots than the baseline, so it is next.
      const claim = claimNextBatch(handle.db, {
        workerId: 'fixture',
        batchSize: 1,
        leaseTtlMs: 60_000,
        now: NOW,
        pilotProfile: PILOT,
        pilotMc: 'off',
        adapterVersion: ADAPTER,
      });
      const slot = claim?.slots[0];
      if (!claim || !slot || slot.experimentId !== experiment.id)
        throw new Error('wrong fixture lease');
      expect(
        completeBatch(handle.db, {
          leaseId: claim.lease.id,
          now: NOW,
          interruptionReason: null,
          results: [
            {
              slotId: slot.id,
              outcome: 'win',
              focalOutcome: win ? 'win' : 'loss',
              winnerSeat: win ? slot.focalSeat : (slot.focalSeat % 4) + 1,
              turns: 6,
              durationMs: 100,
              endReason: 'natural',
              message: null,
            },
          ],
        }).recorded,
      ).toBe(1);
      return experiment.id;
    }
    const a = settle(old, false);
    const b = settle(candidate, true);
    return { dbPath, a, b, old, candidate, opponents, added, removed, changed };
  } finally {
    closeDatabase(handle);
  }
}

describe('gauntlet compare-revisions (M08)', () => {
  it('compares immutable snapshots and renders a functional card diff without writing the ledger', async () => {
    const { dbPath, a, b, old, candidate, opponents, added, removed, changed } =
      await seed('valid');
    const args = ['gauntlet', 'compare-revisions', a, b, '--games', '24'];
    const before = fs.readFileSync(dbPath);
    const json = await runCli(dbPath, [...args, '--json']);
    expect(json.exitCode, json.err).toBe(0);
    const report = gauntletRevisionCompareReportSchema.parse(JSON.parse(json.out));
    expect(report.baseline).toMatchObject({
      focalRevisionId: old.id,
      focalFunctionalHash: old.functionalHash,
      coverage: { wins: 0, losses: 1, naturalCompletions: 1, pending: 23 },
    });
    expect(report.candidate).toMatchObject({
      focalRevisionId: candidate.id,
      focalFunctionalHash: candidate.functionalHash,
      coverage: { wins: 1, losses: 0, naturalCompletions: 1, pending: 23 },
    });
    expect(report.opponentsByScenario).toEqual([{ scenarioId: `${PACK}:table`, opponents }]);
    expect(report.functional).toMatchObject({
      added: [{ rawName: added.rawName, quantity: added.quantity }],
      removed: [{ rawName: removed.rawName, quantity: removed.quantity }],
      quantityChanged: [
        { rawName: changed.rawName, before: changed.quantity, after: changed.quantity + 1 },
      ],
    });
    expect(report.observedWinRateDelta).toBe(1);
    const selected = await runCli(dbPath, [
      'gauntlet',
      'compare-revisions',
      '--deck',
      'sunfall-vanguard',
      '--baseline-revision',
      'current',
      '--candidate-revision',
      'explicit-cand',
      '--pack',
      PACK,
      '--pilot',
      'stock',
      '--mode',
      'exploratory',
      '--games',
      '24',
      '--json',
    ]);
    expect(selected).toEqual(json);
    const mixed = await runCli(dbPath, [...args, '--deck', 'sunfall-vanguard', '--json']);
    expect(mixed).toMatchObject({ exitCode: 2, out: '' });
    expect(mixed.err).toContain('use experiment IDs or deck selectors, not both');
    const human = await runCli(dbPath, args);
    expect(human.out).toContain(added.rawName);
    expect(human.out).toContain('Below the 95.0% natural-completion screen');
    expect(human.out).toContain('Seat 4:');
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
  });

  it('refuses an opponent snapshot that does not match the saved field', async () => {
    const { dbPath, a, b } = await seed('stale-opponent');
    for (const selector of [
      [a, b],
      [
        '--deck',
        'sunfall-vanguard',
        '--baseline-revision',
        'current',
        '--candidate-revision',
        'explicit-candidate',
        '--pilot',
        'stock',
      ],
    ]) {
      const result = await runCli(dbPath, [
        'gauntlet',
        'compare-revisions',
        ...selector,
        '--games',
        '24',
        '--json',
      ]);
      expect(result.exitCode).toBe(3);
      expect(result.err).toContain('archived opponent snapshot does not match');
      expect(result.out).toBe('');
    }
  });
});
