import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deckShowReportSchema,
  gauntletEvidenceReportSchema,
  gauntletRunPreviewReportSchema,
  gauntletStatusListReportSchema,
  gauntletStatusDetailReportSchema,
  GAUNTLET_PILOT_TAXONOMY_VERSION,
  type GauntletReadinessReview,
  type GauntletCompetitiveManifest,
  type GauntletPackManifest,
} from '@moxfield-companion/contracts';
import { nameKey } from '@moxfield-companion/domain';
import {
  COMPETITIVE_ADAPTER_VERSION,
  focalRuntimeVersion,
  ForgeSimAdapter,
  parseSimOutput,
  resourcesTreeDigest,
  SIMULATION_ADAPTER_VERSION,
} from '@moxfield-companion/simulation';
import {
  catalogCards,
  catalogNames,
  claimNextBatch,
  closeDatabase,
  completeBatch,
  createComboDatasetImporter,
  insertRevision,
  insertRevisionCards,
  listExperiments,
  openDatabase,
  setDeckCurrentRevision,
  upsertDeck,
  upsertDeckMetadata,
} from '@moxfield-companion/storage';
import { admitCompetitiveMatch } from './competitiveMatchService.js';
import { loadConfig } from './config.js';
import {
  ENGINE_BUILD,
  ENGINE_VERSION,
  GC_ORACLES,
  makeFakeForgeHome,
  syntheticVerifiedRuleset,
} from './gauntletFixtureSupport.js';
import { loadRuleset } from './rulesets.js';
import { resetOutputWriters } from './io.js';
import { cleanTempDirs, makeTempDir, runCli, stubHermeticGateDefaults } from './testSupport.js';

/**
 * VAL-QUAL-012 end-to-end evidence: the read-only `gauntlet preview`
 * report (strict JSON + human output + unchanged archive), the explicit
 * qualified-versus-exploratory `gauntlet enqueue` path (accepted/rejected/
 * exploratory states, unchanged work on refusal), and the mode display in
 * later reports. Everything runs on synthetic fixtures with a fake pinned
 * engine home — no real engine, no network, no production archive.
 */

const RECIPES_EVIDENCE_DIGEST = 'r'.repeat(64);
const FIXTURES_DIGEST = 'f'.repeat(64);
const DATASET_DIGEST = 'cd16'.padEnd(64, '0');
const ORACLE_FIXTURE = 'oracle-consultation (focal seat 1)';
const ABSENT_NAME = 'Countryside Crusher';

interface PreviewFixture {
  dir: string;
  dbPath: string;
  packsDir: string;
  reviewsDir: string;
  evidencePath: string;
  rulesetsDir: string;
  forgeHome: string;
  launcherJar: string;
  recipesFile: string;
  launcherSha: string;
  recipesSha: string;
  /** sha256 of the fake desktop jar bytes the requested install carries. */
  engineJarSha: string;
  /** Identity of the fake install's resources tree. */
  resourcesDigest: string;
  /** The fake install's focal adapter composite (what a focal review pins). */
  focalAdapterVersion: string;
  /** The default runtime's adapter identity (what a default-arm review pins). */
  defaultAdapterVersion: string;
  deckId: string;
  revisionId: string;
  functionalHash: string;
  opponentIds: [string, string, string];
}

type RevisionCard = Parameters<typeof insertRevisionCards>[2][number];

function revisionCard(
  rawName: string,
  oracleId: string | null,
  board: 'mainboard' | 'commanders' = 'mainboard',
): RevisionCard {
  return {
    board,
    quantity: 1,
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

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// The reviewed plan's actual pieces: the declared oracle-consultation
// handler family executes Thassa's Oracle + Demonic Consultation, so the
// reviewed variant requires exactly those pieces (QUAL-SCR-008).
const ORACLE_THASSA = 'b0000000-0000-4000-8000-0000000000c1';
const ORACLE_CONSULT = 'b0000000-0000-4000-8000-0000000000c2';

function golemOracle(n: number): string {
  return `${String(n).padStart(8, '0')}-1111-4111-8111-${String(n).padStart(12, '0')}`;
}

/** The 100-card synthetic subject: commander, the reviewed plan's pieces, game changers, golem bulk. */
function syntheticDeckCards(): RevisionCard[] {
  return [
    revisionCard('Synthetic Command Core', golemOracle(1), 'commanders'),
    revisionCard("Thassa's Oracle", ORACLE_THASSA),
    revisionCard('Demonic Consultation', ORACLE_CONSULT),
    ...GC_ORACLES.map((gcOracle, index) => revisionCard(`Game Changer ${index + 1}`, gcOracle)),
    ...Array.from({ length: 94 }, (_, index) =>
      revisionCard(`Synthetic Golem ${String(index + 2)}`, golemOracle(index + 2)),
    ),
  ];
}

function packManifest(
  deckIds: [string, string, string],
  revisionIds: string[],
  hashes: string[],
): GauntletPackManifest {
  const [a, b, c] = deckIds;
  return {
    schemaVersion: 1,
    packId: 'preview-pack',
    name: 'Preview pack',
    bracket: 3,
    seatPolicy: 'trial-balanced-24-v2',
    scenarios: [
      {
        slug: 'preview-pod',
        archetype: 'combo',
        opponents: [
          { deckId: a, revisionId: revisionIds[0]!, functionalHash: hashes[0]! },
          { deckId: b, revisionId: revisionIds[1]!, functionalHash: hashes[1]! },
          { deckId: c, revisionId: revisionIds[2]!, functionalHash: hashes[2]! },
        ],
      },
    ],
  };
}

/** A qualified review artifact bound to the seeded fixture's identities. */
function reviewArtifact(
  overrides: Partial<{
    deckId: string;
    revisionId: string;
    functionalHash: string;
    launcherSha: string;
    recipesSha: string | null;
    engineJarSha: string;
    resourcesDigest: string;
    variantId: string;
    /** The reviewed recipes identity checked against the evidence's record. */
    recipesEvidenceDigest: string;
    /** The adapter identity the review pins (default arm vs focal composite). */
    adapterVersion: string;
  }> = {},
): GauntletReadinessReview {
  const spec = {
    deckId: fixture.deckId,
    revisionId: fixture.revisionId,
    functionalHash: fixture.functionalHash,
    launcherSha: fixture.launcherSha,
    recipesSha: fixture.recipesSha,
    engineJarSha: fixture.engineJarSha,
    resourcesDigest: fixture.resourcesDigest,
    variantId: '100-1-2',
    recipesEvidenceDigest: RECIPES_EVIDENCE_DIGEST,
    // The default runtime's adapter identity: the qualified default-arm
    // enqueues below admit only against this pin (QUAL-SCR-007); focal-arm
    // requests pass the fake install's focal composite instead.
    adapterVersion: fixture.defaultAdapterVersion,
    ...overrides,
  };
  return {
    schemaVersion: 1,
    kind: 'gauntlet-readiness-review',
    reviewId: 'preview-review',
    reviewedAt: '2026-12-28T00:00:00.000Z',
    reviewer: 'alice',
    strategy: { intent: 'combo', scope: 'oracle consultation terminal plan' },
    target: {
      deckId: spec.deckId,
      revisionId: spec.revisionId,
      functionalHash: spec.functionalHash,
    },
    datasetDigest: DATASET_DIGEST,
    taxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
    runtime: {
      engineVersion: ENGINE_VERSION,
      engineBuild: ENGINE_BUILD,
      engineJarSha256: spec.engineJarSha,
      launcherSha256: spec.launcherSha,
      resourcesSha256: spec.resourcesDigest,
      adapterVersion: spec.adapterVersion,
      recipesSha256: spec.recipesSha,
    },
    recipesDigest: spec.recipesEvidenceDigest,
    fixturesDigest: FIXTURES_DIGEST,
    podConditions: [
      {
        id: 'oracle-absent-named-card',
        kind: 'absent-name',
        name: ABSENT_NAME,
        scope: 'requested-pod',
        reason: 'Demonic Consultation must not exile into the named card',
      },
    ],
    candidates: [
      {
        variantId: spec.variantId,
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
  };
}

/** The recorded fixture-evidence document the seeded environment binds. */
function evidenceDocument(
  overrides: {
    engineJarSha?: string;
    launcherSha?: string;
    resourcesDigest?: string;
    recipesDigest?: string;
  } = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    command: 'forge-pilot-fixtures',
    group: 'all',
    status: 'passed',
    engine: {
      jarSha256: overrides.engineJarSha ?? fixture.engineJarSha,
      buildStamp: ENGINE_BUILD,
      resourcesSha256: overrides.resourcesDigest ?? fixture.resourcesDigest,
    },
    launcher: { jarSha256: overrides.launcherSha ?? fixture.launcherSha },
    fixtures: {
      digest: FIXTURES_DIGEST,
      recipesDigest: overrides.recipesDigest ?? RECIPES_EVIDENCE_DIGEST,
    },
    results: [
      {
        fixture: ORACLE_FIXTURE,
        expected: 'both casts resolve and the consultation line wins the table:',
        status: 'passed',
        terminal: true,
        durationMs: 100,
        reason: null,
      },
    ],
  };
}

function writeReviews(
  reviewsDir: string,
  artifacts: Array<GauntletReadinessReview | string>,
): void {
  fs.rmSync(reviewsDir, { recursive: true, force: true });
  fs.mkdirSync(reviewsDir, { recursive: true });
  artifacts.forEach((artifact, index) => {
    const body = typeof artifact === 'string' ? artifact : JSON.stringify(artifact);
    fs.writeFileSync(path.join(reviewsDir, `r${String(index)}.json`), body);
  });
}

function seedPreviewFixture(prefix: string): PreviewFixture {
  const dir = makeTempDir(prefix);
  const dbPath = path.join(dir, 'library.sqlite');
  const handle = openDatabase(dbPath);
  const now = '2026-12-28T00:00:00.000Z';
  try {
    // 100 colorless legal cards: one commander + 99 synthetic golems so the
    // ruleset audit passes without any real-world card data.
    for (let n = 1; n <= 100; n++) {
      const name = n === 1 ? 'Synthetic Command Core' : `Synthetic Golem ${String(n)}`;
      handle.db
        .insert(catalogCards)
        .values({
          oracleId: golemOracle(n),
          name,
          nameKey: name.toLowerCase(),
          colorIdentityJson: '[]',
          typeLine: n === 1 ? 'Legendary Creature — Golem' : 'Artifact Creature — Golem',
          oracleText: null,
          layout: 'normal',
          facesJson: '[]',
          commanderLegality: 'legal',
          scryfallGameChanger: false,
          scryfallGameChangerCategory: null,
        })
        .run();
    }
    for (const [pieceOracle, pieceName, pieceType] of [
      [ORACLE_THASSA, "Thassa's Oracle", 'Creature — Merfolk Wizard'],
      [ORACLE_CONSULT, 'Demonic Consultation', 'Instant'],
    ] as const) {
      handle.db
        .insert(catalogCards)
        .values({
          oracleId: pieceOracle,
          name: pieceName,
          nameKey: pieceName.toLowerCase(),
          colorIdentityJson: '[]',
          typeLine: pieceType,
          oracleText: null,
          layout: 'normal',
          facesJson: '[]',
          commanderLegality: 'legal',
          scryfallGameChanger: false,
          scryfallGameChangerCategory: null,
        })
        .run();
    }
    for (const [index, gcOracle] of GC_ORACLES.entries()) {
      handle.db
        .insert(catalogCards)
        .values({
          oracleId: gcOracle,
          name: `Game Changer ${index + 1}`,
          nameKey: `game changer ${index + 1}`,
          colorIdentityJson: '[]',
          typeLine: 'Artifact',
          oracleText: null,
          layout: 'normal',
          facesJson: '[]',
          commanderLegality: 'legal',
          scryfallGameChanger: true,
          scryfallGameChangerCategory: null,
        })
        .run();
    }
    const focalDeck = upsertDeck(handle.db, {
      source: 'import',
      externalId: 'alpha',
      name: 'Alpha Deck',
      format: 'commander',
      visibility: 'public',
      sourceUrl: null,
      lastSeenAt: now,
    });
    const hash = 'aa11'.repeat(16);
    const revision = insertRevision(handle.db, {
      id: 'rev-alpha',
      deckId: focalDeck.id,
      contentHash: 'cc11'.repeat(16),
      functionalHash: hash,
      printingHash: 'pp11'.repeat(16),
      sourceUpdatedAt: null,
      observedAt: now,
      normalizationVersion: '1',
      rawRef: null,
      completeness: 'complete',
    });
    insertRevisionCards(handle.db, revision.id, syntheticDeckCards());
    setDeckCurrentRevision(handle.db, focalDeck.id, revision.id, now);
    upsertDeckMetadata(handle.db, focalDeck.id, {
      familyId: null,
      targetBracket: 3,
      buildStatus: 'unknown',
      budgetCents: null,
      notes: null,
      labels: [],
    });
    const opponentExternalIds = ['opp-a', 'opp-b', 'opp-c'];
    const opponentDeckIds: string[] = [];
    const opponentRevisions: string[] = [];
    const opponentHashes: string[] = [];
    for (const [index, externalId] of opponentExternalIds.entries()) {
      const deck = upsertDeck(handle.db, {
        source: 'import',
        externalId,
        name: `Opponent ${externalId.toUpperCase()}`,
        format: 'commander',
        visibility: 'public',
        sourceUrl: null,
        lastSeenAt: now,
      });
      opponentDeckIds.push(deck.id);
      const opponentHash = `bb${String(index).padStart(2, '0')}`.repeat(16);
      const opponentRevision = insertRevision(handle.db, {
        id: `rev-${externalId}`,
        deckId: deck.id,
        contentHash: `cc-${externalId}`.padEnd(64, '0'),
        functionalHash: opponentHash,
        printingHash: `pp-${externalId}`.padEnd(64, '0'),
        sourceUpdatedAt: null,
        observedAt: now,
        normalizationVersion: '1',
        rawRef: null,
        completeness: 'complete',
      });
      insertRevisionCards(handle.db, opponentRevision.id, [
        revisionCard('Synthetic Command Core', golemOracle(1), 'commanders'),
        revisionCard('Synthetic Golem 2', golemOracle(2)),
        revisionCard('Synthetic Golem 3', golemOracle(3)),
        revisionCard('Synthetic Golem 4', golemOracle(4)),
      ]);
      opponentRevisions.push(opponentRevision.id);
      opponentHashes.push(opponentHash);
    }
    const opponentIds: [string, string, string] = [
      opponentDeckIds[0]!,
      opponentDeckIds[1]!,
      opponentDeckIds[2]!,
    ];
    const importer = createComboDatasetImporter(handle.db, {
      source: 'spellbook',
      version: '7.7.2',
      datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
      digest: DATASET_DIGEST,
      sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
    });
    importer.addVariant({
      id: '100-1-2',
      comboId: '100',
      status: 'OK',
      uses: [
        {
          cardId: 1,
          cardName: "Thassa's Oracle",
          oracleId: ORACLE_THASSA,
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
          usedFace: null,
          battlefieldCardState: null,
          exileCardState: null,
          libraryCardState: null,
          graveyardCardState: null,
        },
        {
          cardId: 2,
          cardName: 'Demonic Consultation',
          oracleId: ORACLE_CONSULT,
          quantity: 1,
          zoneLocations: ['B'],
          mustBeCommander: false,
          usedFace: null,
          battlefieldCardState: null,
          exileCardState: null,
          libraryCardState: null,
          graveyardCardState: null,
        },
      ],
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
    });
    importer.finish();

    const packsDir = path.join(dir, 'packs');
    fs.mkdirSync(packsDir, { recursive: true });
    const manifest = packManifest(opponentIds, opponentRevisions, opponentHashes);
    fs.writeFileSync(path.join(packsDir, `${manifest.packId}.json`), JSON.stringify(manifest));

    const forgeHome = makeFakeForgeHome(dir);
    const engineJarPath = path.join(
      forgeHome,
      `forge-gui-desktop-${ENGINE_VERSION}-jar-with-dependencies.jar`,
    );
    const launcherJar = path.join(dir, 'companion-launcher.jar');
    fs.writeFileSync(launcherJar, 'fake launcher bytes');
    // A strict-syntax mana row over the seeded mainboard: the reviewed
    // recipes binding must parse and match the focal deck it reviews.
    const recipesFile = path.join(dir, 'reviewed-recipes.tsv');
    fs.writeFileSync(
      recipesFile,
      'reviewed-1\tSynthetic Golem 2\tSynthetic Golem 3\tSynthetic Golem 4\n',
    );
    const engineJarSha = sha256File(engineJarPath);
    const launcherSha = sha256File(launcherJar);
    const resourcesDigest = resourcesTreeDigest(path.join(forgeHome, 'res'));

    const reviewsDir = path.join(dir, 'reviews');
    fs.mkdirSync(reviewsDir, { recursive: true });
    const evidencePath = path.join(dir, 'suite.json');
    fs.writeFileSync(
      evidencePath,
      JSON.stringify(evidenceDocument({ engineJarSha, launcherSha, resourcesDigest })),
    );
    return {
      dir,
      dbPath,
      packsDir,
      reviewsDir,
      evidencePath,
      rulesetsDir: path.join(dir, 'rulesets'),
      forgeHome,
      launcherJar,
      recipesFile,
      launcherSha,
      recipesSha: sha256File(recipesFile),
      engineJarSha,
      resourcesDigest,
      focalAdapterVersion: focalRuntimeVersion(engineJarSha, launcherSha, resourcesDigest),
      defaultAdapterVersion: SIMULATION_ADAPTER_VERSION,
      deckId: focalDeck.id,
      revisionId: revision.id,
      functionalHash: hash,
      opponentIds,
    };
  } finally {
    closeDatabase(handle);
  }
}

let fixture: PreviewFixture;

beforeEach(() => {
  fixture = seedPreviewFixture('mfc-preview-');
  syntheticVerifiedRuleset(fixture.rulesetsDir);
  stubHermeticGateDefaults();
  vi.stubEnv('GAUNTLET_ENABLED', 'true');
  vi.stubEnv('GAUNTLET_PACKS_DIR', fixture.packsDir);
  vi.stubEnv('GAUNTLET_RUNS_DIR', path.join(fixture.dir, 'runs'));
  vi.stubEnv('GAUNTLET_REVIEWS_DIR', fixture.reviewsDir);
  vi.stubEnv('GAUNTLET_READINESS_EVIDENCE', fixture.evidencePath);
  vi.stubEnv('GAUNTLET_TIME_LIMIT_PER_GAME_MS', '120000');
  vi.stubEnv('FORGE_HOME', fixture.forgeHome);
  vi.stubEnv('FORGE_JAR', '');
  vi.stubEnv('FORGE_AI_PROFILE', '');
  vi.stubEnv('FORGE_AI_MC', 'off');
  vi.stubEnv('RULESETS_DIR', fixture.rulesetsDir);
  vi.stubEnv('RULESET_ID', 'synthetic-verified');
});

afterEach(() => {
  resetOutputWriters();
  process.exitCode = 0;
  vi.unstubAllEnvs();
  cleanTempDirs();
});

afterAll(() => {
  // Temp dirs are removed per test by cleanTempDirs; nothing survives here.
});

const run = runCli;

function previewArgs(mode: string, extra: string[] = []): string[] {
  return [
    'gauntlet',
    'preview',
    '--deck',
    fixture.deckId,
    '--pack',
    'preview-pack',
    '--games',
    '24',
    '--mode',
    mode,
    ...extra,
  ];
}

function enqueueArgs(mode: string, extra: string[] = []): string[] {
  return [
    'gauntlet',
    'enqueue',
    '--deck',
    fixture.deckId,
    '--pack',
    'preview-pack',
    '--games',
    '24',
    '--mode',
    mode,
    ...extra,
  ];
}

function archiveCounts(): { experiments: number; slots: number; packs: number } {
  const handle = openDatabase(fixture.dbPath);
  try {
    return {
      experiments: listExperiments(handle.db).length,
      slots: countSlots(handle),
      packs: countPacks(handle),
    };
  } finally {
    closeDatabase(handle);
  }
}

function countSlots(handle: ReturnType<typeof openDatabase>): number {
  const rows = handle.sqlite
    .prepare('SELECT COUNT(*) AS n FROM gauntlet_experiment_slots')
    .get() as { n: number } | undefined;
  return rows?.n ?? 0;
}

function countPacks(handle: ReturnType<typeof openDatabase>): number {
  const rows = handle.sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_packs').get() as
    { n: number } | undefined;
  return rows?.n ?? 0;
}

function fileSha(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Reads the experiment rows with a properly closed handle (Windows cleanup). */
function experimentRows(): Array<{ id: string; collectionMode: string | null }> {
  const handle = openDatabase(fixture.dbPath);
  try {
    return listExperiments(handle.db).map((experiment) => ({
      id: experiment.id,
      collectionMode: experiment.collectionMode,
    }));
  } finally {
    closeDatabase(handle);
  }
}

describe('competitive admission uses the exact review and revision at every seat', () => {
  it('admits explicit built-in mirrors but refuses a changed review or mismatched fourth revision', () => {
    const config = loadConfig(fixture.dbPath);
    const { ruleset } = loadRuleset(fixture.rulesetsDir, 'synthetic-verified');
    const artifact = reviewArtifact({
      adapterVersion: fixture.focalAdapterVersion,
      recipesSha: null,
    });
    const bytes = JSON.stringify(artifact);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const reviewFile = path.join(fixture.reviewsDir, `${digest}.json`);
    fs.writeFileSync(reviewFile, bytes);
    const manifest: GauntletCompetitiveManifest = {
      schemaVersion: 1,
      league: 'competitive',
      rules: { rulesetId: ruleset.id, rulesetDigest: ruleset.digest },
      runtime: {
        adapterVersion: COMPETITIVE_ADAPTER_VERSION,
        engineJarSha256: fixture.engineJarSha,
        launcherSha256: fixture.launcherSha,
        resourcesSha256: fixture.resourcesDigest,
        timeLimitPerGameMs: 120_000,
      },
      seats: [1, 2, 3, 4].map((seat) => ({
        seat,
        ...artifact.target,
        pilot: {
          arm: 'custom',
          policyId: 'oracle-consultation',
          monteCarlo: 'off',
          reviewSha256: digest,
          recipesSha256: null,
        },
      })),
    };
    const preflight = () => admitCompetitiveMatch(manifest, config, fixture.launcherJar);
    const before = fileSha(fixture.dbPath);
    expect(preflight().decks.map((deck) => deck.revisionId)).toEqual(
      Array(4).fill(fixture.revisionId),
    );
    fs.writeFileSync(reviewFile, `${bytes}\n`);
    expect(preflight).toThrow('review bytes do not match reviewSha256');
    fs.writeFileSync(reviewFile, bytes);
    manifest.seats[3] = { ...manifest.seats[3]!, revisionId: 'a-different-revision' };
    expect(preflight).toThrow('seat 4: review is not for the exact submitted revision');
    expect(fileSha(fixture.dbPath)).toBe(before);
    expect(archiveCounts()).toEqual({ experiments: 0, slots: 0, packs: 0 });
  });
});

describe('gauntlet preview is a read-only inspectable report (VAL-QUAL-012)', () => {
  it('emits a schema-valid qualified preview with pod conditions resolved against the actual pod', async () => {
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const result = await run(fixture.dbPath, previewArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(0);
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(result.out));
    expect(report.mode).toBe('qualified');
    expect(report.pack.packId).toBe('preview-pack');
    expect(report.allocation).toMatchObject({
      requestedGamesPerArchetype: 24,
      targetGamesPerArchetype: 24,
      scenarios: 1,
      plannedSlots: 24,
      watchdogTimeLimitPerGameMs: 120_000,
    });
    expect(report.pilot.focalArm).toBe('default');
    expect(report.opponents).toHaveLength(3);
    expect(report.decks).toHaveLength(1);
    const deck = report.decks[0]!;
    expect(deck.revisionId).toBe(fixture.revisionId);
    expect(deck.functionalHash).toBe(fixture.functionalHash);
    expect(deck.eligibility.ok).toBe(true);
    // The readiness record never assembles a pod, so the requested-pod
    // condition stays pending there; admission rechecks it under the actual
    // pod and reports the pod-resolved status.
    expect(deck.readiness.status).toBe('partial');
    expect(deck.admission.admitted).toBe(true);
    expect(deck.admission.status).toBe('qualified');
    expect(deck.admission.podConditions[0]).toMatchObject({
      id: 'oracle-absent-named-card',
      scope: 'requested-pod',
      state: 'satisfied',
    });
    expect(deck.mirrorScenarios).toEqual([]);
    expect(deck.estimate.measured).toBe(false);
    expect(deck.estimate.etaHours).toBeNull();
  });

  it('leaves the archive byte-identical and never registers the pack', async () => {
    const before = fileSha(fixture.dbPath);
    const result = await run(fixture.dbPath, previewArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(0);
    expect(fileSha(fixture.dbPath)).toBe(before);
    // No pack registration happened either.
    expect(archiveCounts().packs).toBe(0);
  });

  it('renders human output with identities, plan lines, pod conditions and admission verdict', async () => {
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const result = await run(fixture.dbPath, previewArgs('qualified'));
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain(
      'gauntlet preview — reference · qualified collection (deck scope)',
    );
    expect(result.out).toContain('Pack preview-pack');
    expect(result.out).toContain('planned slots');
    expect(result.out).toContain('watchdog 120000 ms/game');
    expect(result.out).toContain('Opponents (pinned snapshots): 3');
    // Readiness never assembles a pod, so the record stays partial with the
    // pending requested-pod condition; admission rechecks it below.
    expect(result.out).toContain('readiness: partial');
    expect(result.out).toContain('- 100-1-2 required terminal (oracle-consultation → P-ORACLE)');
    expect(result.out).toContain('mirrors: none');
    expect(result.out).toContain('pod conditions (rechecked against the actual pinned pod)');
    expect(result.out).toContain('oracle-absent-named-card');
    expect(result.out).toContain('satisfied');
    expect(result.out).toContain('admission (qualified): would be admitted');
    expect(result.out).toContain(
      'collection verdict (qualified): enqueue would commit work for this deck',
    );
    expect(result.out).toContain('estimate: unavailable');
  });

  it('marks exploratory previews preliminary and still shows readiness blockers', async () => {
    // No review artifact: readiness stays unreviewed; exploration is admitted.
    const result = await run(fixture.dbPath, previewArgs('exploratory', ['--json']));
    expect(result.exitCode).toBe(0);
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(result.out));
    expect(report.mode).toBe('exploratory');
    const deck = report.decks[0]!;
    expect(deck.readiness.status).toBe('unreviewed');
    expect(deck.admission.admitted).toBe(true);
    // The combined verdict mirrors what exploratory enqueue would do.
    expect(deck.collection.enqueuesWork).toBe(true);
    expect(deck.collection.refusalReasons).toEqual([]);
    expect(report.warnings.some((warning) => warning.includes('exploratory collection'))).toBe(
      true,
    );
    expect(deck.readiness.blockers.length).toBeGreaterThan(0);
  });

  it('refuses qualified previews on exploratory-only legality overrides', async () => {
    const result = await run(fixture.dbPath, previewArgs('qualified', ['--allow-draft', '--json']));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('exploratory fences');
  });

  it('shows mirrors as a qualified refusal, not a silent substitution', async () => {
    // Rewrite the pack so the focal deck pins itself as an opponent.
    const manifestPath = path.join(fixture.packsDir, 'preview-pack.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as GauntletPackManifest;
    manifest.scenarios[0]!.opponents[0] = {
      deckId: fixture.deckId,
      revisionId: fixture.revisionId,
      functionalHash: fixture.functionalHash,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const result = await run(fixture.dbPath, previewArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(0);
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(result.out));
    const deck = report.decks[0]!;
    expect(deck.mirrorScenarios).toEqual(['preview-pod']);
    expect(deck.admission.admitted).toBe(false);
    expect(deck.admission.blockers.some((blocker) => blocker.code === 'mirror-pod')).toBe(true);
  });

  it('exposes an unreproducible pinned opponent snapshot in the combined verdict (QUAL-SCR-015)', async () => {
    const manifestPath = path.join(fixture.packsDir, 'preview-pack.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as GauntletPackManifest;
    manifest.scenarios[0]!.opponents[0] = {
      deckId: fixture.opponentIds[0],
      revisionId: 'rev-missing',
      functionalHash: 'fe'.repeat(32),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const result = await run(fixture.dbPath, previewArgs('qualified', ['--json']));
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(result.out));
    expect(report.warnings.some((warning) => warning.includes('pinned opponent snapshot'))).toBe(
      true,
    );
    const deck = report.decks[0]!;
    // The pure admission verdict alone is not the whole truth: the snapshot
    // is an enqueue refusal condition, so the combined verdict refuses even
    // though admission itself finds no blocker.
    expect(deck.admission.admitted).toBe(true);
    expect(deck.collection.enqueuesWork).toBe(false);
    expect(
      deck.collection.refusalReasons.some((reason) => reason.includes('pinned opponent snapshot')),
    ).toBe(true);
  });
});

describe('qualified collection refuses before any work commits (VAL-QUAL-012)', () => {
  it('refuses an unreviewed deck without registering the pack or enqueuing slots', async () => {
    const before = fileSha(fixture.dbPath);
    const result = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('qualified collection refused before any work committed');
    expect(result.err).toContain('no pack, experiment or slot was written');
    // Unchanged work: the archive is byte-identical (no pack row, no
    // experiment, no slots; no schema/journal change either).
    expect(fileSha(fixture.dbPath)).toBe(before);
  });

  it('refuses a stale launcher binding without enqueued slots', async () => {
    const beforeSha = fileSha(fixture.dbPath);
    writeReviews(fixture.reviewsDir, [reviewArtifact({ launcherSha: 'stale'.padEnd(64, '0') })]);
    const result = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('stale-launcher');
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
  });

  it('refuses requested engine jar bytes that differ from the reviewed evidence (QUAL-SCR-007)', async () => {
    const beforeSha = fileSha(fixture.dbPath);
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    // The recorded evidence names a different engine build's jar bytes: the
    // requested install matches the pinned build stamp but not the reviewed
    // engine bytes, so the build-stamp pin alone must not admit it.
    fs.writeFileSync(
      fixture.evidencePath,
      JSON.stringify(evidenceDocument({ engineJarSha: 'changed'.padEnd(64, '0') })),
    );
    const result = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('stale-runtime');
    expect(result.err).toContain('engine jar bytes do not match');
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
  });

  it('refuses changed engine resources bytes before any work commits (QUAL-SCR-007)', async () => {
    const beforeSha = fileSha(fixture.dbPath);
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    // The reviewed resources identity binds the frozen tree; a changed
    // resource file under the same build stamp must refuse.
    fs.writeFileSync(
      path.join(fixture.forgeHome, 'res', 'cardsfolder', 'drift.txt'),
      'unexpected resources change\n',
    );
    const result = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('stale-resources');
    expect(result.err).toContain('resources bytes do not match');
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
  });

  it('refuses a default-runtime qualified enqueue whose review pins the focal composite (QUAL-SCR-007)', async () => {
    // The exact round-2 blocker: a focal review versus the default runtime
    // (adapter version '1') used to admit with pending slots. The admission
    // must bind the adapter the enqueue would actually run before any write.
    const beforeSha = fileSha(fixture.dbPath);
    writeReviews(fixture.reviewsDir, [
      reviewArtifact({ adapterVersion: fixture.focalAdapterVersion }),
    ]);
    const result = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('stale-adapter');
    expect(result.err).toContain('adapter runtime identity does not match');
    expect(result.err).toContain('no pack, experiment or slot was written');
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
    expect(archiveCounts()).toEqual({ experiments: 0, slots: 0, packs: 0 });
  });

  it('refuses a qualified enqueue whose review pins no adapter identity (QUAL-SCR-007)', async () => {
    // The legacy warning-only exception never applies to qualified
    // admission: without the adapter pin the qualification dependency set
    // is incomplete and the request refuses unknown.
    const legacy = reviewArtifact();
    delete (legacy.runtime as { adapterVersion?: string }).adapterVersion;
    writeReviews(fixture.reviewsDir, [legacy]);
    const beforeSha = fileSha(fixture.dbPath);
    const result = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('does not pin the focal adapter runtime identity');
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
    // The legacy review itself stays readable: the read-only readiness
    // display keeps deriving from it (with the disclosure warning).
    const preview = await run(fixture.dbPath, previewArgs('exploratory', ['--json']));
    expect(preview.exitCode).toBe(0);
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(preview.out));
    expect(report.decks[0]?.readiness.warnings.join('\n')).toContain(
      'does not pin the focal adapter runtime identity',
    );
  });

  it('refuses a requested recipes file that differs from the reviewed bytes', async () => {
    writeReviews(fixture.reviewsDir, [
      reviewArtifact({
        recipesSha: 'stale'.padEnd(64, '0'),
        // The custom arm binds the fake install's focal composite.
        adapterVersion: fixture.focalAdapterVersion,
      }),
    ]);
    // The recipes-bytes gate binds the requested custom recipe file against
    // the review's runtime.recipesSha256; it needs a requested binding.
    const result = await run(
      fixture.dbPath,
      enqueueArgs('qualified', [
        '--focal-arm',
        'custom',
        '--focal-launcher',
        fixture.launcherJar,
        '--focal-recipes',
        fixture.recipesFile,
        '--json',
      ]),
    );
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('stale-recipe');
  });

  it('refuses qualified custom collection when a legacy review pins no recipes bytes (QUAL-SCR-013)', async () => {
    const legacy = reviewArtifact({ adapterVersion: fixture.focalAdapterVersion });
    delete (legacy.runtime as { recipesSha256?: string }).recipesSha256;
    writeReviews(fixture.reviewsDir, [legacy]);
    const beforeSha = fileSha(fixture.dbPath);
    const result = await run(
      fixture.dbPath,
      enqueueArgs('qualified', [
        '--focal-arm',
        'custom',
        '--focal-launcher',
        fixture.launcherJar,
        '--focal-recipes',
        fixture.recipesFile,
        '--json',
      ]),
    );
    // The requested bytes are not the bytes the reviewed evidence recorded:
    // the unpinned legacy review must refuse, not warn-and-admit.
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('stale-recipe');
    expect(result.err).toContain(
      'do not match the recipes identity recorded in the loaded fixture evidence',
    );
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
    // The legacy review itself stays readable: readiness still derives from
    // it and the preview remains a read-only inspection surface.
    const preview = await run(fixture.dbPath, previewArgs('qualified', ['--json']));
    expect(preview.exitCode).toBe(0);
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(preview.out));
    expect(report.decks[0]?.readiness.status).toBe('partial');
  });

  it('admits a legacy review whose requested recipes bytes match the reviewed evidence (QUAL-SCR-013)', async () => {
    const legacy = reviewArtifact({
      recipesEvidenceDigest: fixture.recipesSha,
      adapterVersion: fixture.focalAdapterVersion,
    });
    delete (legacy.runtime as { recipesSha256?: string }).recipesSha256;
    writeReviews(fixture.reviewsDir, [legacy]);
    // The evidence records exactly the requested file's recipes identity.
    fs.writeFileSync(
      fixture.evidencePath,
      JSON.stringify(evidenceDocument({ recipesDigest: fixture.recipesSha })),
    );
    const result = await run(
      fixture.dbPath,
      enqueueArgs('qualified', [
        '--focal-arm',
        'custom',
        '--focal-launcher',
        fixture.launcherJar,
        '--focal-recipes',
        fixture.recipesFile,
        '--json',
      ]),
    );
    expect(result.exitCode).toBe(0);
    const summary = JSON.parse(result.out) as { mode: string; enqueued: unknown[] };
    expect(summary.mode).toBe('qualified');
    expect(summary.enqueued).toHaveLength(1);
  });

  it('refuses when a requested-pod condition fails against the actual pod', async () => {
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    // Put the named card into an opponent mainboard.
    const handle = openDatabase(fixture.dbPath);
    try {
      insertRevisionCards(handle.db, 'rev-opp-a', [revisionCard(ABSENT_NAME, null)]);
    } finally {
      closeDatabase(handle);
    }
    const result = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('pod-condition-unsatisfied');
  });

  it('rejects --allow-draft with qualified mode and invalid mode values', async () => {
    const draft = await run(fixture.dbPath, enqueueArgs('qualified', ['--allow-draft', '--json']));
    expect(draft.exitCode).toBe(2);
    expect(draft.err).toContain('exploratory fences');
    const badMode = await run(fixture.dbPath, enqueueArgs('hasty'));
    expect(badMode.exitCode).toBe(2);
    expect(badMode.err).toContain('must be "qualified" or "exploratory"');
  });
});

describe('explicit exploratory collection stays visibly preliminary (VAL-QUAL-012)', () => {
  it('enqueues unreviewed work as exploratory and status labels it, never qualified', async () => {
    const result = await run(fixture.dbPath, enqueueArgs('exploratory', ['--json']));
    expect(result.exitCode).toBe(0);
    const summary = JSON.parse(result.out) as {
      mode: string;
      enqueued: Array<{ experimentId: string; slotsInserted: number; created: boolean }>;
    };
    expect(summary.mode).toBe('exploratory');
    expect(summary.enqueued).toHaveLength(1);
    expect(summary.enqueued[0]?.created).toBe(true);
    expect(summary.enqueued[0]?.slotsInserted).toBe(24);
    const experiments = experimentRows();
    expect(experiments).toHaveLength(1);
    expect(experiments[0]?.collectionMode).toBe('exploratory');
    expect(experiments[0]?.id).toBe(summary.enqueued[0]?.experimentId);

    const statusList = await run(fixture.dbPath, ['gauntlet', 'status', '--json']);
    const listReport = gauntletStatusListReportSchema.parse(JSON.parse(statusList.out));
    expect(listReport.experiments[0]?.collectionMode).toBe('exploratory');
    const human = await run(fixture.dbPath, ['gauntlet', 'status']);
    expect(human.out).toContain('[active; exploratory]');
    const detail = await run(fixture.dbPath, [
      'gauntlet',
      'status',
      experiments[0]?.id ?? '',
      '--json',
    ]);
    const detailReport = gauntletStatusDetailReportSchema.parse(JSON.parse(detail.out));
    expect(detailReport.collectionMode).toBe('exploratory');
    const detailHuman = await run(fixture.dbPath, ['gauntlet', 'status', experiments[0]?.id ?? '']);
    expect(detailHuman.out).toContain('collection mode: exploratory');
    expect(detailHuman.out).toContain('never qualification evidence');
  });

  it('reads legacy unlabeled experiments as ledger-era history, not qualification', async () => {
    const enqueued = await run(fixture.dbPath, enqueueArgs('exploratory', ['--json']));
    const experimentId = (JSON.parse(enqueued.out) as { enqueued: Array<{ experimentId: string }> })
      .enqueued[0]?.experimentId;
    // Simulate a ledger-era row by clearing the recorded mode (the pre-mode
    // storage shape) and confirm the read projection derives the label.
    const handle = openDatabase(fixture.dbPath);
    try {
      handle.sqlite
        .prepare('UPDATE gauntlet_experiments SET collection_mode = NULL WHERE id = ?')
        .run(experimentId);
    } finally {
      closeDatabase(handle);
    }
    const statusList = await run(fixture.dbPath, ['gauntlet', 'status', '--json']);
    const listReport = gauntletStatusListReportSchema.parse(JSON.parse(statusList.out));
    expect(listReport.experiments[0]?.collectionMode).toBe('ledger-era');
    const human = await run(fixture.dbPath, ['gauntlet', 'status', experimentId ?? '']);
    expect(human.out).toContain('collection mode: ledger-era');
    expect(human.out).toContain('history, not pilot qualification');
  });

  it('keeps an exploratory enqueue from extending a qualified experiment (separate keys)', async () => {
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const qualified = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(qualified.exitCode).toBe(0);
    const qualifiedId = (JSON.parse(qualified.out) as { enqueued: Array<{ experimentId: string }> })
      .enqueued[0]?.experimentId;
    // Remove the review so the exploratory request is the contrasting one.
    writeReviews(fixture.reviewsDir, []);
    const exploratory = await run(fixture.dbPath, enqueueArgs('exploratory', ['--json']));
    expect(exploratory.exitCode).toBe(0);
    const exploratoryId = (
      JSON.parse(exploratory.out) as { enqueued: Array<{ experimentId: string }> }
    ).enqueued[0]?.experimentId;
    expect(exploratoryId).not.toBe(qualifiedId);
    const experiments = experimentRows();
    expect(experiments).toHaveLength(2);
    expect(experiments.map((experiment) => experiment.collectionMode).sort()).toEqual([
      'exploratory',
      'qualified',
    ]);
  });
});

describe('qualified admission accepts matching reviewed inputs end to end (VAL-QUAL-012)', () => {
  it('imports, previews, drains, and reads qualified evidence using only CLI commands after review setup', async () => {
    const list = path.join(fixture.dir, 'alpha.txt');
    const cards = syntheticDeckCards();
    const catalog = openDatabase(fixture.dbPath);
    try {
      catalog.db
        .insert(catalogNames)
        .values(
          cards.map((card) => ({
            nameKey: nameKey(card.rawName),
            oracleId: card.oracleId!,
            kind: 'canonical',
          })),
        )
        .run();
    } finally {
      closeDatabase(catalog);
    }
    fs.writeFileSync(
      list,
      `Commander\n1 ${cards[0]!.rawName}\n\nDeck\n${cards
        .slice(1)
        .map((card) => `1 ${card.rawName}`)
        .join('\n')}\n`,
    );
    const invoke = async (...args: string[]) => {
      const result = await run(fixture.dbPath, [...args, '--json']);
      expect(
        result.exitCode,
        `${args.join(' ')}: ${result.err}${result.exitCode === 0 ? '' : result.out}`,
      ).toBe(0);
      return JSON.parse(result.out) as unknown;
    };
    await invoke('import', '--file', list, '--local-key', 'alpha', '--name', 'Alpha Deck');
    const { revision } = deckShowReportSchema.parse(await invoke('deck', 'show', '--id', 'alpha'));
    if (revision === null) throw new Error('expected a current imported revision');
    expect(revision.revisionId).not.toBe(fixture.revisionId);
    writeReviews(fixture.reviewsDir, [
      reviewArtifact({ revisionId: revision.revisionId, functionalHash: revision.functionalHash }),
    ]);
    await invoke('audit', '--deck', 'alpha', '--ruleset', 'synthetic-verified');
    await invoke('combos', '--deck', 'alpha');
    await invoke('gauntlet', 'readiness', '--deck', 'alpha');
    const opts = ['--deck', 'alpha', '--pack', 'preview-pack', '--mode', 'qualified'];
    const preview = gauntletRunPreviewReportSchema.parse(
      await invoke('gauntlet', 'preview', ...opts, '--games', '24'),
    );
    expect(preview.decks[0]?.admission.admitted).toBe(true);
    expect(archiveCounts()).toEqual({ experiments: 0, slots: 0, packs: 0 });
    await invoke('gauntlet', 'enqueue', ...opts, '--games', '24');
    // Use fixed engine output at the adapter boundary. The CLI, worker,
    // frozen pod staging, seat attribution, settlement and reports are real.
    const stdout = 'Game Result: Game 1 ended in 5 ms. Ai(1)-Fixture has won!';
    const engine = vi.spyOn(ForgeSimAdapter.prototype, 'runBatch').mockResolvedValue({
      parsed: parseSimOutput(stdout, ''),
      exitCode: 0,
      killed: false,
      wallMs: 5,
      stdout,
      stderr: '',
    });
    try {
      expect(
        await invoke('gauntlet', 'worker', '--parallel', '1', '--batch-size', '1'),
      ).toMatchObject({ slotsRecorded: 24, slotsFailed: 0 });
    } finally {
      engine.mockRestore();
    }
    const status = gauntletStatusDetailReportSchema.parse(
      await invoke(
        'gauntlet',
        'status',
        '--deck',
        'alpha',
        '--revision',
        'current',
        '--mode',
        'qualified',
      ),
    );
    expect(status.coverage?.totals).toMatchObject({ naturalCompletions: 24, wins: 6, losses: 18 });
    const evidence = gauntletEvidenceReportSchema.parse(
      await invoke('gauntlet', 'evidence', 'alpha'),
    );
    expect(evidence.experiments).toEqual([
      expect.objectContaining({
        experimentId: status.experimentId,
        collectionMode: 'qualified',
        coverage: status.coverage,
      }),
    ]);
    await invoke('gauntlet', 'cancel', '--deck', 'alpha', '--mode', 'qualified');
    const reenqueue = (await invoke('gauntlet', 'enqueue', ...opts, '--games', '48')) as {
      enqueued: unknown[];
      skipped: Array<{ reason: string }>;
    };
    expect(reenqueue.enqueued).toEqual([]);
    expect(reenqueue.skipped[0]?.reason).toContain('cancellation is terminal');
    expect(archiveCounts()).toEqual({ experiments: 1, slots: 24, packs: 1 });
  });
  it('enqueues a qualified experiment with mode persisted and slots materialized', async () => {
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const result = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(0);
    const summary = JSON.parse(result.out) as { mode: string; enqueued: unknown[] };
    expect(summary.mode).toBe('qualified');
    const counts = archiveCounts();
    expect(counts.experiments).toBe(1);
    expect(counts.slots).toBe(24);
    expect(counts.packs).toBe(1);
    expect(experimentRows()[0]?.collectionMode).toBe('qualified');
  });

  it('estimates only from measured throughput once slots actually resolved', async () => {
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const enqueued = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    const experimentId = (JSON.parse(enqueued.out) as { enqueued: Array<{ experimentId: string }> })
      .enqueued[0]?.experimentId;
    // Resolve two slots through the real settlement path so the trailing
    // hour has a measured rate; nothing else is simulated.
    const handle = openDatabase(fixture.dbPath);
    try {
      for (let i = 0; i < 2; i++) {
        const claim = claimNextBatch(handle.db, {
          workerId: 'test-worker',
          batchSize: 1,
          leaseTtlMs: 60_000,
          now: new Date().toISOString(),
          pilotProfile: 'default',
          pilotMc: 'off',
        });
        if (claim === null || claim.slots.length !== 1) throw new Error('expected one slot');
        completeBatch(handle.db, {
          leaseId: claim.lease.id,
          now: new Date().toISOString(),
          interruptionReason: null,
          results: [
            {
              slotId: claim.slots[0]!.id,
              outcome: 'win',
              focalOutcome: 'win',
              winnerSeat: claim.slots[0]!.focalSeat,
              turns: 9,
              durationMs: 60_000,
              endReason: 'natural',
              message: 'test settlement',
            },
          ],
        });
      }
    } finally {
      closeDatabase(handle);
    }
    const preview = await run(fixture.dbPath, previewArgs('qualified', ['--json']));
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(preview.out));
    const deck = report.decks[0]!;
    expect(deck.estimate.measured).toBe(true);
    expect(deck.estimate.measuredSlotsPerHour).toBe(2);
    expect(deck.estimate.etaHours).toBe(12);
    expect(deck.estimate.basis ?? '').toContain((experimentId ?? '').slice(0, 8));
  });
});

describe('implemented syntax through the real CLI entry (subprocess)', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const entry = path.join(repoRoot, 'apps', 'cli', 'src', 'index.ts');

  function runSubprocess(args: string[]): ReturnType<typeof spawnSync> {
    return spawnSync(process.execPath, [tsxCli, entry, '--db', fixture.dbPath, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GAUNTLET_ENABLED: 'true',
        GAUNTLET_PACKS_DIR: fixture.packsDir,
        GAUNTLET_RUNS_DIR: path.join(fixture.dir, 'runs'),
        GAUNTLET_REVIEWS_DIR: fixture.reviewsDir,
        GAUNTLET_READINESS_EVIDENCE: fixture.evidencePath,
        FORGE_HOME: fixture.forgeHome,
        RULESETS_DIR: fixture.rulesetsDir,
        RULESET_ID: 'synthetic-verified',
        MOXFIELD_ENABLED: 'false',
        SCRYFALL_ENABLED: 'false',
        MCP_ENABLED: 'false',
        SPELLBOOK_ENABLED: 'false',
      },
      timeout: 120_000,
    });
  }

  it('emits schema-valid preview JSON from the source entry', () => {
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const outcome = runSubprocess(previewArgs('qualified', ['--json']));
    expect(outcome.status, `stderr: ${String(outcome.stderr ?? '')}`).toBe(0);
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(String(outcome.stdout ?? '')));
    expect(report.decks[0]?.admission.admitted).toBe(true);
  });

  it('shows the documented syntax in help output', () => {
    const previewHelp = runSubprocess(['gauntlet', 'preview', '--help']);
    expect(previewHelp.status).toBe(0);
    expect(String(previewHelp.stdout ?? '')).toContain('--mode <mode>');
    // The wrapped 80-column help carries the read-only promise across two
    // lines; assert the stable prefix.
    expect(String(previewHelp.stdout ?? '')).toContain('Never enqueues or starts the');
    const enqueueHelp = runSubprocess(['gauntlet', 'enqueue', '--help']);
    expect(enqueueHelp.status).toBe(0);
    expect(String(enqueueHelp.stdout ?? '')).toContain('--mode <mode>');
    expect(String(enqueueHelp.stdout ?? '')).toContain('exploratory');
  });

  it('refuses an unreviewed qualified collection through the source entry', () => {
    const outcome = runSubprocess(enqueueArgs('qualified', ['--json']));
    expect(outcome.status).toBe(2);
    expect(outcome.stderr ?? '').toContain('refused before any work committed');
  });
});

describe('custom recipe bindings are validated before any write (QUAL-SCR-014)', () => {
  function customArgs(recipesFile: string, mode: string): string[] {
    return enqueueArgs(mode, [
      '--focal-arm',
      'custom',
      '--focal-launcher',
      fixture.launcherJar,
      '--focal-recipes',
      recipesFile,
      '--json',
    ]);
  }

  it('refuses a garbage recipe TSV before any open or write in exploratory mode', async () => {
    const garbage = path.join(fixture.dir, 'garbage.tsv');
    fs.writeFileSync(garbage, 'this is not a recipe row\n');
    const beforeSha = fileSha(fixture.dbPath);
    const result = await run(fixture.dbPath, customArgs(garbage, 'exploratory'));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('Invalid mana recipe at line 1');
    // The refusal happened before the writer was even opened.
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
    expect(archiveCounts()).toEqual({ experiments: 0, slots: 0, packs: 0 });
  });

  it('refuses a focal-unmatched recipe TSV before any pack/experiment/slot write in exploratory mode', async () => {
    const unmatched = path.join(fixture.dir, 'unmatched.tsv');
    fs.writeFileSync(unmatched, 'u-1\tAbsent Producer\tAbsent Untapper\tAbsent Payoff\n');
    const result = await run(fixture.dbPath, customArgs(unmatched, 'exploratory'));
    // Before the fix this materialized the pack, experiment and 24 slots
    // whose rejection waited for Java worker startup.
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('no supplied recipe matches the focal mainboard');
    expect(archiveCounts()).toEqual({ experiments: 0, slots: 0, packs: 0 });
  });

  it('refuses a focal-unmatched recipe TSV inside the qualified read-only preflight', async () => {
    const unmatched = path.join(fixture.dir, 'unmatched-qualified.tsv');
    fs.writeFileSync(unmatched, 'u-1\tAbsent Producer\tAbsent Untapper\tAbsent Payoff\n');
    writeReviews(fixture.reviewsDir, [
      reviewArtifact({
        recipesSha: sha256File(unmatched),
        adapterVersion: fixture.focalAdapterVersion,
      }),
    ]);
    const beforeSha = fileSha(fixture.dbPath);
    const result = await run(fixture.dbPath, customArgs(unmatched, 'qualified'));
    expect(result.exitCode).toBe(2);
    expect(result.err).toContain('qualified collection refused before any work committed');
    expect(result.err).toContain('no supplied recipe matches the focal mainboard');
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
    expect(archiveCounts()).toEqual({ experiments: 0, slots: 0, packs: 0 });
  });

  it('enqueues exploratory work whose recipes match the focal deck', async () => {
    const matching = path.join(fixture.dir, 'matching.tsv');
    fs.writeFileSync(matching, 'm-1\tSynthetic Golem 2\tSynthetic Golem 3\tSynthetic Golem 4\n');
    const result = await run(fixture.dbPath, customArgs(matching, 'exploratory'));
    expect(result.exitCode).toBe(0);
    const summary = JSON.parse(result.out) as { enqueued: Array<{ created: boolean }> };
    expect(summary.enqueued[0]?.created).toBe(true);
    expect(archiveCounts().experiments).toBe(1);
  });

  it('refuses a recipe replaced between qualified validation and enqueue', async () => {
    writeReviews(fixture.reviewsDir, [
      reviewArtifact({ adapterVersion: fixture.focalAdapterVersion }),
    ]);
    const replacement = path.join(fixture.dir, 'replacement.tsv');
    fs.writeFileSync(
      replacement,
      fs.readFileSync(fixture.recipesFile, 'utf8').replace(/\r?\n$/, '\n\n'),
    );
    const beforeSha = fileSha(fixture.dbPath);
    const open = fs.openSync;
    let reads = 0;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === fixture.recipesFile && ++reads === 2) {
        fs.renameSync(replacement, fixture.recipesFile);
      }
      return open(file, flags, mode);
    });
    try {
      const result = await run(fixture.dbPath, customArgs(fixture.recipesFile, 'qualified'));
      expect(result.exitCode).toBe(2);
      expect(result.err).toContain('the focal recipe file changed after validation');
    } finally {
      spy.mockRestore();
    }
    expect(fileSha(fixture.dbPath)).toBe(beforeSha);
    expect(archiveCounts()).toEqual({ experiments: 0, slots: 0, packs: 0 });
  });

  it('enqueues a qualified custom collection whose recipes match the review and the deck', async () => {
    writeReviews(fixture.reviewsDir, [
      reviewArtifact({ adapterVersion: fixture.focalAdapterVersion }),
    ]);
    const result = await run(fixture.dbPath, customArgs(fixture.recipesFile, 'qualified'));
    expect(result.exitCode).toBe(0);
    const summary = JSON.parse(result.out) as { mode: string; enqueued: unknown[] };
    expect(summary.mode).toBe('qualified');
    expect(summary.enqueued).toHaveLength(1);
  });
});

describe('qualified default-arm keys bind the exact owned subject (QUAL-SCR-016)', () => {
  it('gives a same-hash second deck its own experiment instead of extending another', async () => {
    // Beta carries the SAME functional hash as Alpha: only the owned
    // deck/revision identity distinguishes the two frozen subjects.
    const now = '2026-12-28T00:00:00.000Z';
    const handle = openDatabase(fixture.dbPath);
    let betaId: string;
    let betaRevisionId: string;
    try {
      const beta = upsertDeck(handle.db, {
        source: 'import',
        externalId: 'beta',
        name: 'Beta Deck',
        format: 'commander',
        visibility: 'public',
        sourceUrl: null,
        lastSeenAt: now,
      });
      const betaRevision = insertRevision(handle.db, {
        id: 'rev-beta',
        deckId: beta.id,
        contentHash: 'cc22'.repeat(16),
        functionalHash: fixture.functionalHash,
        printingHash: 'pp22'.repeat(16),
        sourceUpdatedAt: null,
        observedAt: now,
        normalizationVersion: '1',
        rawRef: null,
        completeness: 'complete',
      });
      insertRevisionCards(handle.db, betaRevision.id, syntheticDeckCards());
      setDeckCurrentRevision(handle.db, beta.id, betaRevision.id, now);
      upsertDeckMetadata(handle.db, beta.id, {
        familyId: null,
        targetBracket: 3,
        buildStatus: 'unknown',
        budgetCents: null,
        notes: null,
        labels: [],
      });
      betaId = beta.id;
      betaRevisionId = betaRevision.id;
    } finally {
      closeDatabase(handle);
    }
    writeReviews(fixture.reviewsDir, [
      reviewArtifact(),
      reviewArtifact({ deckId: betaId, revisionId: betaRevisionId }),
    ]);
    const first = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(first.exitCode).toBe(0);
    const second = await run(
      fixture.dbPath,
      enqueueArgs('qualified', ['--deck', betaId, '--json']),
    );
    expect(second.exitCode).toBe(0);
    const firstId = (JSON.parse(first.out) as { enqueued: Array<{ experimentId: string }> })
      .enqueued[0]?.experimentId;
    const secondSummary = JSON.parse(second.out) as {
      enqueued: Array<{ experimentId: string; created: boolean }>;
    };
    // Before the fix the same-hash key let Beta extend Alpha's frozen
    // experiment (created=false, Alpha's id).
    expect(secondSummary.enqueued[0]?.created).toBe(true);
    expect(secondSummary.enqueued[0]?.experimentId).not.toBe(firstId);
    const rows = experimentRows();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.collectionMode))).toEqual(new Set(['qualified']));
  });

  it('still extends the same owned experiment on a re-request (legitimate extension)', async () => {
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const first = await run(fixture.dbPath, enqueueArgs('qualified', ['--json']));
    expect(first.exitCode).toBe(0);
    const firstId = (JSON.parse(first.out) as { enqueued: Array<{ experimentId: string }> })
      .enqueued[0]?.experimentId;
    const second = await run(fixture.dbPath, enqueueArgs('qualified', ['--games', '48', '--json']));
    expect(second.exitCode).toBe(0);
    const summary = JSON.parse(second.out) as {
      enqueued: Array<{ experimentId: string; created: boolean; slotsInserted: number }>;
    };
    expect(summary.enqueued[0]?.created).toBe(false);
    expect(summary.enqueued[0]?.experimentId).toBe(firstId);
    expect(summary.enqueued[0]?.slotsInserted).toBe(24);
    expect(archiveCounts().slots).toBe(48);
  });
});

describe('the preview verdict combines every enqueue refusal condition (QUAL-SCR-015)', () => {
  it('stays available with the gate disabled and shows the refusal in the verdict', async () => {
    vi.stubEnv('GAUNTLET_ENABLED', 'false');
    writeReviews(fixture.reviewsDir, [reviewArtifact()]);
    const result = await run(fixture.dbPath, previewArgs('qualified', ['--json']));
    expect(result.exitCode).toBe(0);
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(result.out));
    const deck = report.decks[0]!;
    expect(deck.admission.admitted).toBe(true);
    expect(deck.collection.enqueuesWork).toBe(false);
    expect(
      deck.collection.refusalReasons.some((reason) => reason.includes('GAUNTLET_ENABLED=false')),
    ).toBe(true);
    const human = await run(fixture.dbPath, previewArgs('qualified'));
    expect(human.exitCode).toBe(0);
    expect(human.out).toContain('collection verdict (qualified): REFUSED');
    expect(human.out).toContain('GAUNTLET_ENABLED=false');
  });

  it('refuses the verdict for an eligibility failure in both modes', async () => {
    // A hard bracket-label mismatch is exactly what enqueue refuses.
    const handle = openDatabase(fixture.dbPath);
    try {
      upsertDeckMetadata(handle.db, fixture.deckId, {
        familyId: null,
        targetBracket: 1,
        buildStatus: 'unknown',
        budgetCents: null,
        notes: null,
        labels: [],
      });
    } finally {
      closeDatabase(handle);
    }
    for (const mode of ['qualified', 'exploratory'] as const) {
      const result = await run(fixture.dbPath, previewArgs(mode, ['--json']));
      expect(result.exitCode).toBe(0);
      const report = gauntletRunPreviewReportSchema.parse(JSON.parse(result.out));
      const deck = report.decks[0]!;
      expect(deck.eligibility.ok).toBe(false);
      expect(deck.collection.enqueuesWork).toBe(false);
      expect(
        deck.collection.refusalReasons.some((reason) =>
          reason.includes('does not match the benchmark bracket'),
        ),
      ).toBe(true);
    }
  });

  it('surfaces the numeric-bracket warning for an unlabeled deck', async () => {
    // No label: the numeric estimate (bracket 1 under the synthetic ruleset)
    // skews against the pack's bracket 3 and must be surfaced, not hidden.
    const handle = openDatabase(fixture.dbPath);
    try {
      upsertDeckMetadata(handle.db, fixture.deckId, {
        familyId: null,
        targetBracket: null,
        buildStatus: 'unknown',
        budgetCents: null,
        notes: null,
        labels: [],
      });
    } finally {
      closeDatabase(handle);
    }
    const result = await run(fixture.dbPath, previewArgs('exploratory', ['--json']));
    expect(result.exitCode).toBe(0);
    const report = gauntletRunPreviewReportSchema.parse(JSON.parse(result.out));
    const deck = report.decks[0]!;
    expect(deck.eligibility.ok).toBe(true);
    expect(
      deck.warnings.some((warning) =>
        warning.includes('estimates bracket 1 against pack bracket 3'),
      ),
    ).toBe(true);
    expect(
      report.warnings.some((warning) =>
        warning.includes('estimates bracket 1 against pack bracket 3'),
      ),
    ).toBe(true);
    expect(deck.collection.enqueuesWork).toBe(true);
    const human = await run(fixture.dbPath, previewArgs('exploratory'));
    expect(human.out).toContain('estimates bracket 1 against pack bracket 3');
  });
});
