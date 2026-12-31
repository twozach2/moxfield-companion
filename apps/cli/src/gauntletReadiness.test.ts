import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogCards,
  closeDatabase,
  createComboDatasetImporter,
  insertRevision,
  insertRevisionCards,
  openDatabase,
  setDeckCurrentRevision,
  upsertDeck,
} from '@moxfield-companion/storage';
import {
  gauntletReadinessReportSchema,
  gauntletReadinessReviewSchema,
  gauntletReviewPacketReportSchema,
  GAUNTLET_PILOT_TAXONOMY_VERSION,
  type GauntletReadinessReview,
} from '@moxfield-companion/contracts';
import { resetOutputWriters } from './io.js';
import { cleanTempDirs, runCli, stubHermeticGateDefaults } from './testSupport.js';

const ENGINE_BUILD = '2026-12-28 18:15:08';
const ENGINE_VERSION = '2.0.17-SNAPSHOT';
const ENGINE_JAR = 'e'.repeat(64);
const LAUNCHER = 'l'.repeat(64);
const FIXTURES_DIGEST = 'f'.repeat(64);
const RECIPES_DIGEST = 'r'.repeat(64);
const RESOURCES_DIGEST = 'rs'.repeat(32);
const DATASET_DIGEST = 'cd16'.padEnd(64, '0');

const ORACLE_THASSA = '11111111-1111-1111-1111-111111111111';
const ORACLE_CONSULT = '22222222-2222-2222-2222-222222222222';
const ORACLE_BASALT = '33333333-3333-3333-3333-333333333333';
const ORACLE_NARSET = '44444444-4444-4444-4444-444444444444';
const ORACLE_SOLRING = '55555555-5555-5555-5555-555555555555';

const ORACLE_FIXTURE = 'oracle-consultation (focal seat 1)';

interface ReadinessFixture {
  dir: string;
  dbPath: string;
  reviewsDir: string;
  evidencePath: string;
  deckA: string;
  deckB: string;
  deckC: string;
  revA0: string;
  revA1: string;
  revB0: string;
  hashA0: string;
  hashA1: string;
  hashB0: string;
}

type ComboVariantInput = Parameters<ReturnType<typeof createComboDatasetImporter>['addVariant']>[0];
type RevisionCard = Parameters<typeof insertRevisionCards>[2][number];

function revisionCard(rawName: string, oracleId: string | null, quantity = 1): RevisionCard {
  return {
    board: 'mainboard',
    quantity,
    rawName,
    canonicalName: rawName,
    oracleId,
    printingId: null,
    sourceCardId: null,
    setCode: null,
    collectorNumber: null,
    finish: 'nonfoil',
    language: null,
    tags: [],
  };
}

function comboVariant(
  id: string,
  comboId: string,
  cards: Array<{ name: string; oracleId: string | null }>,
): ComboVariantInput {
  return {
    id,
    comboId,
    status: 'OK',
    uses: cards.map((card, index) => ({
      cardId: index + 1,
      cardName: card.name,
      oracleId: card.oracleId,
      quantity: 1,
      zoneLocations: ['B'],
      mustBeCommander: false,
      usedFace: null,
      battlefieldCardState: null,
      exileCardState: null,
      libraryCardState: null,
      graveyardCardState: null,
    })),
    requires: [],
    produces: [
      { featureId: 5, name: 'Win the game', uncountable: false, status: 'S', quantity: 1 },
    ],
    ofIds: [],
    includesIds: [],
    identity: 'U',
    manaNeeded: null,
    manaValueNeeded: null,
    easyPrerequisites: null,
    notablePrerequisites: null,
    description: null,
    notes: null,
    popularity: null,
    salt: null,
    saltVoteCount: null,
    spoiler: false,
    bracketTag: null,
    commanderLegal: true,
  };
}

function reviewArtifact(overrides: Partial<GauntletReadinessReview> = {}): GauntletReadinessReview {
  return {
    schemaVersion: 1,
    kind: 'gauntlet-readiness-review',
    reviewId: 'r1',
    reviewedAt: '2026-12-28T00:00:00.000Z',
    reviewer: 'alice',
    strategy: { intent: 'combo', scope: 'Oracle consultation terminal plan' },
    target: { deckId: '', revisionId: '', functionalHash: '' },
    datasetDigest: DATASET_DIGEST,
    taxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
    runtime: {
      engineVersion: ENGINE_VERSION,
      engineBuild: ENGINE_BUILD,
      engineJarSha256: ENGINE_JAR,
      launcherSha256: LAUNCHER,
      resourcesSha256: RESOURCES_DIGEST,
    },
    recipesDigest: RECIPES_DIGEST,
    fixturesDigest: FIXTURES_DIGEST,
    podConditions: [
      {
        id: 'oracle-absent-named-card',
        kind: 'absent-name',
        name: 'Countryside Crusher',
        scope: 'focal-library',
        reason: 'Demonic Consultation must not exile into the named card',
      },
    ],
    candidates: [
      {
        variantId: '100-1-2',
        role: 'required',
        classification: {
          loopFamily: 'L-UNIQUE',
          payoffFamily: 'P-ORACLE',
          handlerFamily: 'oracle-consultation',
          capability: 'terminal',
        },
        ambiguous: false,
        fixtures: [{ family: 'oracle-consultation', names: [ORACLE_FIXTURE] }],
      },
      {
        variantId: '200-3',
        role: 'excluded',
        reason: 'mana loop only feeds the plan; not part of the terminal route',
        classification: null,
        ambiguous: false,
        fixtures: [],
      },
    ],
    ...overrides,
  };
}

/** A terminal-plan review bound to deck A's revision under test. */
function revA1Review(overrides: Partial<GauntletReadinessReview> = {}): GauntletReadinessReview {
  return reviewArtifact({
    target: {
      deckId: fixture.deckA,
      revisionId: fixture.revA1,
      functionalHash: fixture.hashA1,
    },
    ...overrides,
  });
}

/** A review of deck A's earlier revision (retained history, not applicable). */
function revA0Review(overrides: Partial<GauntletReadinessReview> = {}): GauntletReadinessReview {
  return reviewArtifact({
    target: {
      deckId: fixture.deckA,
      revisionId: fixture.revA0,
      functionalHash: fixture.hashA0,
    },
    ...overrides,
  });
}

function readinessArgs(deckId: string, extra: string[] = []): string[] {
  return ['gauntlet', 'readiness', '--deck', deckId, ...extra];
}

function evidenceDocument(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    command: 'forge-pilot-fixtures',
    group: 'all',
    status: 'passed',
    engine: {
      jarSha256: ENGINE_JAR,
      buildStamp: ENGINE_BUILD,
      resourcesSha256: RESOURCES_DIGEST,
    },
    launcher: { jarSha256: LAUNCHER },
    fixtures: { digest: FIXTURES_DIGEST, recipesDigest: RECIPES_DIGEST },
    results: [
      {
        fixture: ORACLE_FIXTURE,
        expected: 'both casts resolve and the consultation line wins the table:',
        status: 'passed',
        terminal: true,
        durationMs: 100,
        reason: null,
      },
      {
        fixture: 'mana-basalt',
        expected: 'unexpected mana-loop trace:',
        status: 'passed',
        terminal: false,
        durationMs: 30,
        reason: null,
      },
    ],
  };
}

function writeReviews(
  target: { reviewsDir: string },
  artifacts: Array<GauntletReadinessReview | string>,
): void {
  fs.rmSync(target.reviewsDir, { recursive: true, force: true });
  fs.mkdirSync(target.reviewsDir, { recursive: true });
  let index = 0;
  for (const artifact of artifacts) {
    index += 1;
    const body = typeof artifact === 'string' ? artifact : JSON.stringify(artifact);
    fs.writeFileSync(path.join(target.reviewsDir, `r${String(index)}.json`), body);
  }
}

function hashFile(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function seedReadinessFixture(prefix: string, withDataset = true): ReadinessFixture {
  // Direct mkdtemp (not makeTempDir): per-fixture callers remove their own
  // directory, and the shared fixture must survive afterEach cleanup.
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  const dbPath = path.join(dir, 'library.sqlite');
  const handle = openDatabase(dbPath);
  try {
    const catalogRows = [
      [ORACLE_THASSA, "Thassa's Oracle"],
      [ORACLE_CONSULT, 'Demonic Consultation'],
      [ORACLE_BASALT, 'Basalt Monolith'],
      [ORACLE_NARSET, 'Narset, Partner of Veils'],
      [ORACLE_SOLRING, 'Sol Ring'],
    ] as const;
    for (const [oracleId, name] of catalogRows) {
      handle.db.insert(catalogCards).values({ oracleId, name, nameKey: name.toLowerCase() }).run();
    }
    const now = '2026-12-28T00:00:00.000Z';
    const deckA = upsertDeck(handle.db, {
      source: 'import',
      externalId: 'alpha',
      name: 'Alpha Deck',
      format: null,
      visibility: 'public',
      sourceUrl: null,
      lastSeenAt: now,
    });
    const deckB = upsertDeck(handle.db, {
      source: 'import',
      externalId: 'beta',
      name: 'Beta Deck',
      format: null,
      visibility: 'public',
      sourceUrl: null,
      lastSeenAt: now,
    });
    const deckC = upsertDeck(handle.db, {
      source: 'import',
      externalId: 'gamma',
      name: 'Gamma Deck',
      format: null,
      visibility: 'public',
      sourceUrl: null,
      lastSeenAt: now,
    });
    const hashA0 = 'a0'.repeat(32);
    const hashA1 = 'a1'.repeat(32);
    const hashB0 = 'b0'.repeat(32);
    const revA0 = insertRevision(handle.db, {
      id: 'rev-a0',
      deckId: deckA.id,
      contentHash: 'c0'.repeat(32),
      functionalHash: hashA0,
      printingHash: 'p0'.repeat(32),
      sourceUpdatedAt: null,
      observedAt: now,
      normalizationVersion: '1',
      rawRef: null,
      completeness: 'complete',
    });
    insertRevisionCards(handle.db, revA0.id, [
      revisionCard("Thassa's Oracle", ORACLE_THASSA),
      revisionCard('Demonic Consultation', ORACLE_CONSULT),
      revisionCard('Basalt Monolith', ORACLE_BASALT),
    ]);
    const revA1 = insertRevision(handle.db, {
      id: 'rev-a1',
      deckId: deckA.id,
      contentHash: 'c1'.repeat(32),
      functionalHash: hashA1,
      printingHash: 'p1'.repeat(32),
      sourceUpdatedAt: null,
      observedAt: now,
      normalizationVersion: '1',
      rawRef: null,
      completeness: 'complete',
    });
    insertRevisionCards(handle.db, revA1.id, [
      revisionCard("Thassa's Oracle", ORACLE_THASSA),
      revisionCard('Demonic Consultation', ORACLE_CONSULT),
      revisionCard('Basalt Monolith', ORACLE_BASALT),
      revisionCard('Narset, Partner of Veils', ORACLE_NARSET),
    ]);
    const revB0 = insertRevision(handle.db, {
      id: 'rev-b0',
      deckId: deckB.id,
      contentHash: 'cb'.repeat(32),
      functionalHash: hashB0,
      printingHash: 'pb'.repeat(32),
      sourceUpdatedAt: null,
      observedAt: now,
      normalizationVersion: '1',
      rawRef: null,
      completeness: 'complete',
    });
    insertRevisionCards(handle.db, revB0.id, [revisionCard('Sol Ring', ORACLE_SOLRING)]);
    setDeckCurrentRevision(handle.db, deckA.id, revA1.id, now);
    setDeckCurrentRevision(handle.db, deckB.id, revB0.id, now);
    if (withDataset) {
      const importer = createComboDatasetImporter(handle.db, {
        source: 'spellbook',
        version: '7.7.2',
        datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
        digest: DATASET_DIGEST,
        sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
      });
      importer.addVariant(
        comboVariant('100-1-2', '100', [
          { name: "Thassa's Oracle", oracleId: ORACLE_THASSA },
          { name: 'Demonic Consultation', oracleId: ORACLE_CONSULT },
        ]),
      );
      importer.addVariant(
        comboVariant('200-3', '200', [
          { name: 'Basalt Monolith', oracleId: ORACLE_BASALT },
          { name: 'Unpinnable Piece', oracleId: null },
        ]),
      );
      importer.finish();
    }
    const reviewsDir = path.join(dir, 'reviews');
    fs.mkdirSync(reviewsDir, { recursive: true });
    const evidencePath = path.join(dir, 'suite.json');
    fs.writeFileSync(evidencePath, JSON.stringify(evidenceDocument()));
    return {
      dir,
      dbPath,
      reviewsDir,
      evidencePath,
      deckA: deckA.id,
      deckB: deckB.id,
      deckC: deckC.id,
      revA0: revA0.id,
      revA1: revA1.id,
      revB0: revB0.id,
      hashA0,
      hashA1,
      hashB0,
    };
  } finally {
    closeDatabase(handle);
  }
}

let fixture: ReadinessFixture;

beforeAll(() => {
  // Not registered with cleanTempDirs: this shared fixture must survive
  // afterEach cleanup and is removed once in afterAll.
  fixture = seedReadinessFixture('mfc-readiness-shared-');
});

afterAll(() => {
  if (fixture !== undefined) {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  stubHermeticGateDefaults();
  vi.stubEnv('GAUNTLET_REVIEWS_DIR', fixture.reviewsDir);
  vi.stubEnv('GAUNTLET_READINESS_EVIDENCE', fixture.evidencePath);
});

afterEach(() => {
  resetOutputWriters();
  process.exitCode = 0;
  vi.unstubAllEnvs();
  cleanTempDirs();
});

const run = runCli;

it.each([false, true])(
  'suggests exclusions only with a resolved playable surface (alias unresolved: %s)',
  async (unresolved) => {
    const isolated = seedReadinessFixture('mfc-review-packet-', false);
    try {
      const handle = openDatabase(isolated.dbPath);
      try {
        const importer = createComboDatasetImporter(handle.db, {
          source: 'spellbook',
          version: '7.7.2',
          datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
          digest: DATASET_DIGEST,
          sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
        });
        const oracle = { name: "Thassa's Oracle", oracleId: ORACLE_THASSA };
        const consultation = { name: 'Demonic Consultation', oracleId: ORACLE_CONSULT };
        importer.addVariant(
          comboVariant('missing', '100', [oracle, { name: 'Sol Ring', oracleId: ORACLE_SOLRING }]),
        );
        importer.addVariant(comboVariant('complete', '200', [oracle, consultation]));
        importer.addVariant({
          ...comboVariant('template', '300', [oracle, consultation]),
          requires: [
            {
              templateId: 7,
              name: 'Another permanent',
              scryfallQuery: null,
              quantity: 1,
              zoneLocations: ['B'],
              mustBeCommander: false,
            },
          ],
        });
        importer.addVariant(
          comboVariant('unknown', '400', [
            oracle,
            { name: 'Unresolved dataset entry', oracleId: null },
          ]),
        );
        importer.finish();
        if (unresolved)
          insertRevisionCards(handle.db, isolated.revA0, [
            revisionCard('Unknown import alias', null),
          ]);
      } finally {
        closeDatabase(handle);
      }
      const result = await run(
        isolated.dbPath,
        readinessArgs(isolated.deckA, ['--revision', isolated.revA0, '--review-packet', '--json']),
      );
      expect(result.exitCode, result.err).toBe(0);
      const packet = gauntletReviewPacketReportSchema.parse(JSON.parse(result.out));
      expect(packet.target).toEqual({
        deckId: isolated.deckA,
        revisionId: isolated.revA0,
        functionalHash: isolated.hashA0,
      });
      expect(packet.datasetDigest).toBe(DATASET_DIGEST);
      expect(packet.unresolvedPlayableSlots).toBe(unresolved ? 1 : 0);
      if (unresolved) {
        expect(packet.proposedExclusions).toEqual([]);
      } else {
        expect(packet.proposedExclusions).toMatchObject([
          { variantId: 'missing', role: 'excluded' },
        ]);
        expect(packet.proposedExclusions[0]?.reason).toContain('Sol Ring');
      }
      expect(packet.needsReview.map((candidate) => candidate.variantId).sort()).toEqual(
        unresolved
          ? ['complete', 'missing', 'template', 'unknown']
          : ['complete', 'template', 'unknown'],
      );
      expect(gauntletReadinessReviewSchema.safeParse(packet).success).toBe(false);
    } finally {
      fs.rmSync(isolated.dir, { recursive: true, force: true });
    }
  },
);

describe('gauntlet readiness selectors and stability (VAL-QUAL-007)', () => {
  it('selects the current revision for --deck and reports its exact hash', async () => {
    writeReviews(fixture, [revA1Review()]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    expect(result.exitCode).toBe(0);
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    expect(report.scope).toBe('deck');
    expect(report.decks).toHaveLength(1);
    const record = report.decks[0]!;
    expect(record.revisionId).toBe(fixture.revA1);
    expect(record.functionalHash).toBe(fixture.hashA1);
    expect(record.status).toBe('qualified');
    expect(record.dataset?.digest).toBe(DATASET_DIGEST);
  });

  it('selects an exact owned historical revision with --revision', async () => {
    writeReviews(fixture, [revA1Review()]);
    const result = await run(
      fixture.dbPath,
      readinessArgs(fixture.deckA, ['--revision', fixture.revA0, '--json']),
    );
    expect(result.exitCode).toBe(0);
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    expect(report.decks[0]?.revisionId).toBe(fixture.revA0);
    expect(report.decks[0]?.functionalHash).toBe(fixture.hashA0);
    // The review targets A1; against A0 it is stale history, not qualification.
    expect(report.decks[0]?.status).toBe('unreviewed');
    expect(report.decks[0]?.blockers.some((blocker) => blocker.code === 'stale-review')).toBe(true);
  });

  it('rejects unknown and wrong-owner revisions with precise errors', async () => {
    const unknown = await run(
      fixture.dbPath,
      readinessArgs(fixture.deckA, ['--revision', 'rev-gone']),
    );
    expect(unknown.exitCode).toBe(2);
    expect(unknown.err).toContain('revision not found: rev-gone');

    const wrongOwner = await run(
      fixture.dbPath,
      readinessArgs(fixture.deckB, ['--revision', fixture.revA1]),
    );
    expect(wrongOwner.exitCode).toBe(2);
    expect(wrongOwner.err).toContain('belongs to another deck');
  });

  it('rejects conflicting selectors and empty scopes', async () => {
    const both = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--all']));
    expect(both.exitCode).toBe(2);
    expect(both.err).toContain('conflicting selectors');
    const revisionOnly = await run(fixture.dbPath, [
      'gauntlet',
      'readiness',
      '--revision',
      fixture.revA1,
    ]);
    expect(revisionOnly.exitCode).toBe(2);
    expect(revisionOnly.err).toContain('--revision requires --deck');
    const nothing = await run(fixture.dbPath, ['gauntlet', 'readiness']);
    expect(nothing.exitCode).toBe(2);
    expect(nothing.err).toContain('--deck <id>');
  });

  it('reports the all-deck inventory deterministically and keeps empty inventory empty', async () => {
    writeReviews(fixture, [revA1Review()]);
    const result = await run(fixture.dbPath, ['gauntlet', 'readiness', '--all', '--json']);
    expect(result.exitCode).toBe(0);
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    expect(report.scope).toBe('all');
    // Deterministic deck-id order; names identify the exact-revision pairing.
    expect([...report.decks.map((deck) => deck.deckName)].sort()).toEqual([
      'Alpha Deck',
      'Beta Deck',
      'Gamma Deck',
    ]);
    const alpha = report.decks.find((deck) => deck.deckName === 'Alpha Deck');
    const beta = report.decks.find((deck) => deck.deckName === 'Beta Deck');
    expect(alpha?.revisionId).toBe(fixture.revA1);
    expect(beta?.revisionId).toBe(fixture.revB0);
    const again = await run(fixture.dbPath, ['gauntlet', 'readiness', '--all', '--json']);
    expect(again.out).toBe(result.out);

    // Empty inventory: a migrated database with zero decks stays empty.
    const emptyDir = fs.mkdtempSync(path.join(tmpdir(), 'mfc-readiness-nodecks-'));
    const emptyDb = path.join(emptyDir, 'library.sqlite');
    const emptyHandle = openDatabase(emptyDb);
    closeDatabase(emptyHandle);
    try {
      const emptyResult = await run(emptyDb, ['gauntlet', 'readiness', '--all', '--json']);
      expect(emptyResult.exitCode).toBe(0);
      const emptyReport = gauntletReadinessReportSchema.parse(JSON.parse(emptyResult.out));
      expect(emptyReport.decks).toEqual([]);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('keeps a revision-less deck explicitly incomplete in the inventory', async () => {
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckC, ['--json']));
    expect(result.exitCode).toBe(0);
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const gamma = report.decks[0]!;
    expect(gamma.revisionId).toBeNull();
    expect(gamma.functionalHash).toBeNull();
    expect(gamma.status).toBe('unreviewed');
    expect(gamma.blockers.some((blocker) => blocker.code === 'unknown')).toBe(true);
  });

  it('reads through the genuine read-only boundary: missing archives stay missing', async () => {
    const missingPath = path.join(fixture.dir, 'does-not-exist.sqlite');
    const missing = await run(missingPath, ['gauntlet', 'readiness', '--all']);
    expect(missing.exitCode).toBe(2);
    expect(missing.err).toContain('database not found or unreadable');
    expect(fs.existsSync(missingPath)).toBe(false);

    const uninitialized = path.join(fixture.dir, 'uninitialized.sqlite');
    fs.writeFileSync(uninitialized, '');
    const cold = await run(uninitialized, ['gauntlet', 'readiness', '--all']);
    expect(cold.exitCode).toBe(3);
    expect(cold.err).toContain('schema is missing or out of date');
  });

  it('never mutates the archive, reviews or evidence while inspecting readiness', async () => {
    writeReviews(fixture, [revA1Review()]);
    const dbBefore = hashFile(fixture.dbPath);
    const evidenceBefore = hashFile(fixture.evidencePath);
    const reviewsBefore = fs
      .readdirSync(fixture.reviewsDir)
      .sort()
      .map((name) => `${name}:${hashFile(path.join(fixture.reviewsDir, name))}`)
      .join('|');
    const runs = [
      await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json'])),
      await run(fixture.dbPath, ['gauntlet', 'readiness', '--all']),
    ];
    for (const result of runs) {
      expect(result.exitCode).toBe(0);
    }
    expect(hashFile(fixture.dbPath)).toBe(dbBefore);
    expect(hashFile(fixture.evidencePath)).toBe(evidenceBefore);
    expect(
      fs
        .readdirSync(fixture.reviewsDir)
        .sort()
        .map((name) => `${name}:${hashFile(path.join(fixture.reviewsDir, name))}`)
        .join('|'),
    ).toBe(reviewsBefore);
    // Normal SQLite reader coordination files are disclosed, never archive writes.
    const sidecars = fs
      .readdirSync(fixture.dir)
      .filter((name) => name.startsWith('library.sqlite-'));
    for (const sidecar of sidecars) {
      expect(['library.sqlite-shm', 'library.sqlite-wal']).toContain(sidecar);
    }
  });

  it('renders human output that agrees with the JSON report', async () => {
    writeReviews(fixture, [revA1Review()]);
    const jsonResult = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const humanResult = await run(fixture.dbPath, readinessArgs(fixture.deckA));
    expect(humanResult.exitCode).toBe(0);
    const report = gauntletReadinessReportSchema.parse(JSON.parse(jsonResult.out));
    expect(humanResult.out).toContain('Alpha Deck');
    expect(humanResult.out).toContain(`status: ${String(report.decks[0]?.status)}`);
    expect(humanResult.out).toContain(fixture.revA1);
    expect(humanResult.out).toContain('candidates (2):');
    expect(humanResult.out).toContain('pod conditions:');
    expect(humanResult.out).toContain('— applied');
  });
});

describe('gauntlet readiness incomplete states (VAL-QUAL-008)', () => {
  it('keeps a missing dataset explicitly unknown without downloading', async () => {
    const bare = seedReadinessFixture('mfc-readiness-nodataset-', false);
    vi.stubEnv('GAUNTLET_REVIEWS_DIR', bare.reviewsDir);
    vi.stubEnv('GAUNTLET_READINESS_EVIDENCE', '');
    try {
      const result = await run(bare.dbPath, readinessArgs(bare.deckA, ['--json']));
      expect(result.exitCode).toBe(0);
      const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
      const record = report.decks[0]!;
      expect(record.dataset).toBeNull();
      expect(record.status).toBe('unreviewed');
      const unknown = record.blockers.find((blocker) => blocker.code === 'unknown');
      expect(unknown?.detail).toContain('combos sync');
      expect(unknown?.detail).toContain('never downloads');
    } finally {
      fs.rmSync(bare.dir, { recursive: true, force: true });
    }
  });

  it('keeps zero matches without review unreviewed (no stock competence implied)', async () => {
    writeReviews(fixture, []);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckB, ['--json']));
    expect(result.exitCode).toBe(0);
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.candidates).toEqual([]);
    expect(record.status).toBe('unreviewed');
    expect(record.blockers.find((blocker) => blocker.code === 'unknown')?.detail).toContain(
      'zero candidates',
    );
  });

  it('keeps a discovered matching recipe without review unreviewed', async () => {
    writeReviews(fixture, []);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.candidates).toHaveLength(2);
    expect(record.status).toBe('unreviewed');
    expect(record.blockers.find((blocker) => blocker.code === 'unknown')?.detail).toContain(
      'recipe match never implies qualification',
    );
  });

  it('keeps a reviewed match without loaded real evidence incomplete (fixture-pending)', async () => {
    vi.stubEnv('GAUNTLET_READINESS_EVIDENCE', '');
    writeReviews(fixture, [revA1Review()]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.status).toBe('partial');
    expect(record.blockers.some((blocker) => blocker.code === 'fixture-pending')).toBe(true);
    expect(
      report.warnings.some((warning) => warning.includes('fixture evidence unavailable')),
    ).toBe(true);
  });
});

describe('gauntlet readiness explicit review and evidence (VAL-QUAL-009/010/011)', () => {
  it('qualifies only with explicit review, current identities and real passed evidence', async () => {
    writeReviews(fixture, [revA1Review()]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.status).toBe('qualified');
    expect(record.blockers).toEqual([]);
    expect(record.candidates.map((candidate) => candidate.matchState)).toEqual([
      'complete',
      'unresolved',
    ]);
    // Rich projection survives into the report: zones, states, feature IDs.
    const unresolved = record.candidates.find((candidate) => candidate.variantId === '200-3');
    expect(unresolved?.unverifiableCardCount).toBe(1);
    expect(record.reviews[0]?.applied).toBe(true);
  });

  it('refuses a review relabeling an unrelated complete variant into a built-in family (QUAL-SCR-008)', async () => {
    // The round-2 positive mislabel: a deck whose matched variant is complete
    // but whose required pieces are not the declared family's pieces must
    // not qualify through the real CLI surface.
    const mislabeled = seedReadinessFixture('mfc-readiness-mislabel-', false);
    vi.stubEnv('GAUNTLET_REVIEWS_DIR', mislabeled.reviewsDir);
    vi.stubEnv('GAUNTLET_READINESS_EVIDENCE', mislabeled.evidencePath);
    try {
      const handle = openDatabase(mislabeled.dbPath);
      try {
        const importer = createComboDatasetImporter(handle.db, {
          source: 'spellbook',
          version: '7.7.2',
          datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
          digest: DATASET_DIGEST,
          sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
        });
        importer.addVariant(
          comboVariant('900-1', '900', [
            { name: 'Basalt Monolith', oracleId: ORACLE_BASALT },
            { name: 'Narset, Partner of Veils', oracleId: ORACLE_NARSET },
          ]),
        );
        importer.finish();
      } finally {
        closeDatabase(handle);
      }
      writeReviews(mislabeled, [
        revA1Review({
          target: {
            deckId: mislabeled.deckA,
            revisionId: mislabeled.revA1,
            functionalHash: mislabeled.hashA1,
          },
          candidates: [
            {
              variantId: '900-1',
              role: 'required',
              classification: {
                loopFamily: 'L-UNIQUE',
                payoffFamily: 'P-ORACLE',
                handlerFamily: 'oracle-consultation',
                capability: 'terminal',
              },
              ambiguous: false,
              fixtures: [{ family: 'oracle-consultation', names: [ORACLE_FIXTURE] }],
            },
          ],
        }),
      ]);
      const result = await run(mislabeled.dbPath, readinessArgs(mislabeled.deckA, ['--json']));
      expect(result.exitCode).toBe(0);
      const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
      const record = report.decks[0]!;
      expect(record.status).not.toBe('qualified');
      const blocker = record.blockers.find((entry) => entry.code === 'stale-handler');
      expect(blocker?.detail).toContain('900-1');
      expect(blocker?.detail).toContain('oracle-consultation');
      expect(blocker?.detail).toContain("Thassa's Oracle");
      expect(blocker?.detail).toContain('Demonic Consultation');
    } finally {
      fs.rmSync(mislabeled.dir, { recursive: true, force: true });
    }
  });

  it('rejects an invalid review artifact (empty exclusion reason) without applying it', async () => {
    const invalid = {
      ...revA1Review(),
      candidates: [{ variantId: '200-3', role: 'excluded' }],
    };
    writeReviews(fixture, [JSON.stringify(invalid)]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.reviews[0]?.rejected).toBe(true);
    expect(record.reviews[0]?.applied).toBe(false);
    expect(record.blockers.some((blocker) => blocker.code === 'review-invalid')).toBe(true);
    expect(record.status).toBe('unreviewed');
  });

  it('rejects an artifact claiming unsupported required behavior qualified', async () => {
    const contradictory = revA1Review({
      candidates: [
        {
          variantId: '200-3',
          role: 'required',
          classification: {
            loopFamily: 'L-MANA',
            payoffFamily: null,
            handlerFamily: 'mana-',
            capability: 'terminal',
          },
          ambiguous: false,
          fixtures: [],
        },
      ],
    });
    writeReviews(fixture, [JSON.stringify(contradictory)]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.reviews[0]?.rejected).toBe(true);
    expect(record.reviews[0]?.reason).toContain('terminal capability requires');
  });

  it('distinguishes a scoped stock review from an unreviewed zero-match deck', async () => {
    const stock = reviewArtifact({
      reviewId: 'stock-1',
      strategy: {
        intent: 'stock',
        scope: 'non-combo rocks deck; the stock engine develops and attacks without a custom plan',
      },
      target: { deckId: fixture.deckB, revisionId: fixture.revB0, functionalHash: fixture.hashB0 },
      podConditions: [],
      candidates: [],
    });
    writeReviews(fixture, [stock]);
    const stockResult = await run(fixture.dbPath, readinessArgs(fixture.deckB, ['--json']));
    const stockReport = gauntletReadinessReportSchema.parse(JSON.parse(stockResult.out));
    expect(stockReport.decks[0]?.status).toBe('stock_reviewed');
    expect(stockReport.decks[0]?.blockers).toEqual([]);

    writeReviews(fixture, []);
    const unreviewedResult = await run(fixture.dbPath, readinessArgs(fixture.deckB, ['--json']));
    const unreviewedReport = gauntletReadinessReportSchema.parse(JSON.parse(unreviewedResult.out));
    expect(unreviewedReport.decks[0]?.status).toBe('unreviewed');
  });

  it('exposes an unsatisfied Oracle absent-name pod condition from the revision', async () => {
    writeReviews(fixture, [
      revA1Review({
        podConditions: [
          {
            id: 'oracle-absent-named-card',
            kind: 'absent-name',
            name: 'Narset, Partner of Veils',
            scope: 'focal-library',
            reason: 'Demonic Consultation must not exile into the named card',
          },
        ],
      }),
    ]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.podConditions[0]?.state).toBe('unsatisfied');
    expect(record.blockers.some((blocker) => blocker.code === 'pod-condition-unsatisfied')).toBe(
      true,
    );
    expect(record.status).toBe('partial');
  });

  it('keeps requested-pod conditions pending without assembling a pod', async () => {
    writeReviews(fixture, [
      revA1Review({
        podConditions: [
          {
            id: 'pod-absent-stifle',
            kind: 'absent-name',
            name: 'Stifle',
            scope: 'requested-pod',
            reason: 'opponent interaction can break the consultation line',
          },
        ],
      }),
    ]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.podConditions[0]?.state).toBe('pending');
    expect(record.blockers.some((blocker) => blocker.code === 'pod-condition-pending')).toBe(true);
  });

  it('exposes precise stale blockers for changed identities (VAL-QUAL-011)', async () => {
    const cases: Array<[string, Partial<GauntletReadinessReview>, string]> = [
      [
        'changed engine build',
        {
          runtime: {
            engineVersion: ENGINE_VERSION,
            engineBuild: '2026-11-01 00:00:00',
            engineJarSha256: ENGINE_JAR,
            launcherSha256: LAUNCHER,
          },
        },
        'stale-runtime',
      ],
      [
        'changed launcher',
        {
          runtime: {
            engineVersion: ENGINE_VERSION,
            engineBuild: ENGINE_BUILD,
            engineJarSha256: ENGINE_JAR,
            launcherSha256: '8'.repeat(64),
          },
        },
        'stale-launcher',
      ],
      ['changed recipes digest', { recipesDigest: '7'.repeat(64) }, 'stale-recipe'],
      ['changed fixtures digest', { fixturesDigest: '6'.repeat(64) }, 'stale-fixture'],
      [
        'changed taxonomy version',
        { taxonomyVersion: 'pilot-taxonomy-draft-v0' },
        'stale-taxonomy',
      ],
      ['changed dataset digest', { datasetDigest: '5'.repeat(64) }, 'stale-dataset'],
      [
        'cited fixture outside its evidence family',
        {
          candidates: [
            {
              variantId: '100-1-2',
              role: 'required',
              classification: {
                loopFamily: 'L-UNIQUE',
                payoffFamily: 'P-ORACLE',
                handlerFamily: 'persist-',
                capability: 'terminal',
              },
              ambiguous: false,
              fixtures: [{ family: 'oracle-consultation', names: [ORACLE_FIXTURE] }],
            },
            {
              variantId: '200-3',
              role: 'excluded',
              reason: 'not the plan',
              classification: null,
              ambiguous: false,
              fixtures: [],
            },
          ],
        },
        'stale-handler',
      ],
    ];
    for (const [name, overrides, expectedCode] of cases) {
      writeReviews(fixture, [revA1Review(overrides)]);
      const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
      const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
      const record = report.decks[0]!;
      expect(record.status, name).not.toBe('qualified');
      expect(
        record.blockers.some((blocker) => blocker.code === expectedCode),
        `${name}: expected ${expectedCode}`,
      ).toBe(true);
    }
  });

  it('treats failed cited fixtures as fixture-pending, never as engine passes', async () => {
    fs.writeFileSync(
      fixture.evidencePath,
      JSON.stringify({
        ...evidenceDocument(),
        results: [
          {
            fixture: ORACLE_FIXTURE,
            expected: 'both casts resolve and the consultation line wins the table:',
            status: 'failed',
            durationMs: 100,
            reason: 'expected observation not met',
          },
        ],
      }),
    );
    writeReviews(fixture, [revA1Review()]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.blockers.some((blocker) => blocker.code === 'fixture-pending')).toBe(true);
    expect(record.blockers.map((blocker) => blocker.detail).join('\n')).toContain(
      'recorded as failed',
    );
    expect(record.status).toBe('partial');
  });

  it('classifies terminal grounding from the asserted capability, not win prose', async () => {
    writeReviews(fixture, [revA1Review()]);
    // A nonwinning control whose prose mentions a win stays nonterminal.
    fs.writeFileSync(
      fixture.evidencePath,
      JSON.stringify({
        ...evidenceDocument(),
        results: [
          {
            fixture: ORACLE_FIXTURE,
            expected: 'stock control (Oracle win: false) unexpectedly used the hook:',
            status: 'passed',
            terminal: false,
            durationMs: 100,
            reason: null,
          },
        ],
      }),
    );
    const control = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const controlReport = gauntletReadinessReportSchema.parse(JSON.parse(control.out));
    expect(controlReport.decks[0]?.status).toBe('partial');
    expect(
      controlReport.decks[0]?.blockers.some((blocker) => blocker.code === 'bounded-not-terminal'),
    ).toBe(true);

    // An actual asserted win with no win wording in the expectation grounds
    // the terminal route.
    fs.writeFileSync(
      fixture.evidencePath,
      JSON.stringify({
        ...evidenceDocument(),
        results: [
          {
            fixture: ORACLE_FIXTURE,
            expected: 'both casts resolved and the consultation line emptied its exiled cards:',
            status: 'passed',
            terminal: true,
            durationMs: 100,
            reason: null,
          },
        ],
      }),
    );
    const asserted = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const assertedReport = gauntletReadinessReportSchema.parse(JSON.parse(asserted.out));
    expect(assertedReport.decks[0]?.status).toBe('qualified');
    expect(assertedReport.decks[0]?.blockers).toEqual([]);

    // An artifact that records no asserted capability stays unknown.
    fs.writeFileSync(
      fixture.evidencePath,
      JSON.stringify({
        ...evidenceDocument(),
        results: [
          {
            fixture: ORACLE_FIXTURE,
            expected: 'both casts resolve and the consultation line wins the table:',
            status: 'passed',
            durationMs: 100,
            reason: null,
          },
        ],
      }),
    );
    const unrecorded = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const unrecordedReport = gauntletReadinessReportSchema.parse(JSON.parse(unrecorded.out));
    expect(unrecordedReport.decks[0]?.status).toBe('partial');
    expect(unrecordedReport.decks[0]?.blockers.some((blocker) => blocker.code === 'unknown')).toBe(
      true,
    );
    expect(
      unrecordedReport.decks[0]?.blockers.some(
        (blocker) => blocker.code === 'bounded-not-terminal',
      ),
    ).toBe(false);
    // Restore the shared evidence file for later scenarios.
    fs.writeFileSync(fixture.evidencePath, JSON.stringify(evidenceDocument()));
  });

  it('flags a review whose resources identity disagrees with the recorded evidence', async () => {
    fs.writeFileSync(
      fixture.evidencePath,
      JSON.stringify({
        ...evidenceDocument(),
        engine: {
          jarSha256: ENGINE_JAR,
          buildStamp: ENGINE_BUILD,
          resourcesSha256: 'y'.repeat(64),
        },
      }),
    );
    writeReviews(fixture, [revA1Review()]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.status).toBe('partial');
    expect(record.blockers.some((blocker) => blocker.code === 'stale-resources')).toBe(true);
    expect(record.blockers.find((blocker) => blocker.code === 'stale-resources')?.detail).toContain(
      'resources identity',
    );
    // Restore the shared evidence file for later scenarios.
    fs.writeFileSync(fixture.evidencePath, JSON.stringify(evidenceDocument()));
  });
});

describe('retained review history stays inspectable without vetoing (QUAL-SCR-006)', () => {
  it('qualifies the applicable review while retained other-revision reviews stay visible', async () => {
    // Earlier tests in this file mutate the shared evidence file; restore
    // the baseline real-shape document for this scenario.
    fs.writeFileSync(fixture.evidencePath, JSON.stringify(evidenceDocument()));
    writeReviews(fixture, [revA0Review({ reviewId: 'r0-old' }), revA1Review()]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    // The applicable exact-revision review qualifies; retained history does not veto it.
    expect(record.status).toBe('qualified');
    expect(record.blockers).toEqual([]);
    const stale = record.reviews.find((review) => review.reviewId === 'r0-old');
    expect(stale?.applied).toBe(false);
    expect(stale?.rejected).toBe(false);
    expect(stale?.reason ?? '').toContain('rev-a0');
    expect(stale?.targetRevisionId).toBe(fixture.revA0);

    // Human output keeps the retained entry inspectable too.
    const human = await run(fixture.dbPath, readinessArgs(fixture.deckA));
    expect(human.out).toContain('r0-old');
    expect(human.out).toContain('not applied');
  });

  it('keeps stale history as the visible reason when no applicable review exists', async () => {
    writeReviews(fixture, [revA0Review()]);
    const result = await run(fixture.dbPath, readinessArgs(fixture.deckA, ['--json']));
    const report = gauntletReadinessReportSchema.parse(JSON.parse(result.out));
    const record = report.decks[0]!;
    expect(record.status).toBe('unreviewed');
    expect(record.blockers.some((blocker) => blocker.code === 'stale-review')).toBe(true);
  });
});

describe('gauntlet readiness through the real CLI entry (subprocess)', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const entry = path.join(repoRoot, 'apps', 'cli', 'src', 'index.ts');

  function runSubprocess(args: string[], env: Record<string, string>) {
    return spawnSync(process.execPath, [tsxCli, entry, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      timeout: 120_000,
    });
  }

  it('emits schema-valid JSON and human output from the source entry', () => {
    const subprocessFixture = seedReadinessFixture('mfc-readiness-sub-');
    writeReviews(subprocessFixture, [
      reviewArtifact({
        target: {
          deckId: subprocessFixture.deckA,
          revisionId: subprocessFixture.revA1,
          functionalHash: subprocessFixture.hashA1,
        },
      }),
    ]);
    try {
      const env = {
        GAUNTLET_REVIEWS_DIR: subprocessFixture.reviewsDir,
        GAUNTLET_READINESS_EVIDENCE: subprocessFixture.evidencePath,
        MOXFIELD_ENABLED: 'false',
        SCRYFALL_ENABLED: 'false',
        MCP_ENABLED: 'false',
        SPELLBOOK_ENABLED: 'false',
      };
      const json = runSubprocess(
        [
          '--db',
          subprocessFixture.dbPath,
          'gauntlet',
          'readiness',
          '--deck',
          subprocessFixture.deckA,
          '--json',
        ],
        env,
      );
      expect(json.status, `subprocess stderr: ${json.stderr ?? ''}`).toBe(0);
      const report = gauntletReadinessReportSchema.parse(JSON.parse(json.stdout ?? ''));
      expect(report.decks[0]?.status).toBe('qualified');
      expect(report.decks[0]?.revisionId).toBe(subprocessFixture.revA1);

      const human = runSubprocess(
        [
          '--db',
          subprocessFixture.dbPath,
          'gauntlet',
          'readiness',
          '--deck',
          subprocessFixture.deckA,
        ],
        env,
      );
      expect(human.status).toBe(0);
      expect(human.stdout).toContain('Alpha Deck');
      expect(human.stdout).toContain('status: qualified');

      const failure = runSubprocess(
        [
          '--db',
          subprocessFixture.dbPath,
          'gauntlet',
          'readiness',
          '--deck',
          subprocessFixture.deckB,
          '--revision',
          subprocessFixture.revA1,
        ],
        env,
      );
      expect(failure.status).toBe(2);
      expect(failure.stderr).toContain('belongs to another deck');
    } finally {
      fs.rmSync(subprocessFixture.dir, { recursive: true, force: true });
    }
  });
});
