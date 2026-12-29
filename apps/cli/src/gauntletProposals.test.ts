import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogCards,
  catalogNames,
  catalogPrintings,
  closeDatabase,
  createComboDatasetImporter,
  insertRevision,
  insertRevisionCards,
  listDecks,
  openDatabase,
  setDeckCurrentRevision,
  upsertDeck,
} from '@moxfield-companion/storage';
import { nameKey } from '@moxfield-companion/domain';
import { gauntletProposalsReportSchema } from '@moxfield-companion/contracts';
import { resetOutputWriters } from './io.js';
import { loadDeckCandidateInventory } from './deckCandidateInventory.js';
import { cleanTempDirs, runCli, stubHermeticGateDefaults } from './testSupport.js';

/**
 * VAL-QUAL-013/014/015 at the CLI boundary: the read-only `gauntlet
 * proposals` surface exposes inspectable classification and binding
 * proposals with strict schema-valid JSON and human output, rejects the
 * named unsafe cases in-band, and never mutates the archive, reviews,
 * recipes, engines or providers.
 */

const ORACLE_BASALT = '10000000-0000-0000-0000-000000000001';
const ORACLE_KINNAN = '10000000-0000-0000-0000-000000000002';
const ORACLE_BALLISTA = '10000000-0000-0000-0000-000000000003';
const ORACLE_ELDER = '10000000-0000-0000-0000-000000000004';
const ORACLE_FREED = '10000000-0000-0000-0000-000000000005';
const ORACLE_FILLER = '10000000-0000-0000-0000-000000000006';

const DATASET_DIGEST = 'cd16'.padEnd(64, '0');

interface ProposalsFixture {
  dir: string;
  dbPath: string;
  deckA: string;
  deckB: string;
  deckC: string;
  deckD: string;
}

type ComboVariantInput = Parameters<ReturnType<typeof createComboDatasetImporter>['addVariant']>[0];
type RevisionCard = Parameters<typeof insertRevisionCards>[2][number];

function revisionCard(
  rawName: string,
  oracleId: string | null,
  quantity = 1,
  board: RevisionCard['board'] = 'mainboard',
  overrides: Partial<RevisionCard> = {},
): RevisionCard {
  return {
    board,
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
    ...overrides,
  };
}

interface VariantCardInput {
  name: string;
  oracleId: string | null;
  quantity?: number;
  mustBeCommander?: boolean;
  zoneLocations?: string[];
}

function comboVariant(
  id: string,
  comboId: string,
  cards: VariantCardInput[],
  overrides: {
    features?: ComboVariantInput['produces'];
    templates?: ComboVariantInput['requires'];
    easyPrerequisites?: string | null;
  } = {},
): ComboVariantInput {
  return {
    id,
    comboId,
    status: 'OK',
    uses: cards.map((card, index) => ({
      cardId: index + 1,
      cardName: card.name,
      oracleId: card.oracleId,
      quantity: card.quantity ?? 1,
      zoneLocations: card.zoneLocations ?? ['B'],
      mustBeCommander: card.mustBeCommander ?? false,
      usedFace: null,
      battlefieldCardState: null,
      exileCardState: null,
      libraryCardState: null,
      graveyardCardState: null,
    })),
    requires: overrides.templates ?? [],
    produces: overrides.features ?? [
      { featureId: 12, name: 'Infinite Mana', uncountable: false, status: 'S', quantity: 1 },
    ],
    ofIds: [],
    includesIds: [],
    identity: 'U',
    manaNeeded: null,
    manaValueNeeded: null,
    easyPrerequisites: overrides.easyPrerequisites ?? null,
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

function evidenceDocument(): Record<string, unknown> {
  const results = [
    'mana-counter-cast',
    'mana-counter-charge',
    'mana-counter-low-yield-pod',
    'mana-counter-over-cap',
    'mana-counter-untap-mill',
    'mana-counter-aura',
    'mana-counter-forty',
    'mana-counter-full-life-pod',
  ].map((fixture) => ({
    fixture,
    expected: 'unexpected mana-loop trace:',
    status: 'passed',
    durationMs: 30,
    reason: null,
  }));
  return {
    schemaVersion: 1,
    command: 'forge-pilot-fixtures',
    group: 'all',
    status: 'passed',
    engine: { jarSha256: 'e'.repeat(64), buildStamp: '2026-12-28 18:15:08' },
    launcher: { jarSha256: 'l'.repeat(64) },
    fixtures: { digest: 'f'.repeat(64), recipesDigest: 'r'.repeat(64) },
    results,
  };
}

function seedProposalsFixture(prefix: string): ProposalsFixture {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  const dbPath = path.join(dir, 'library.sqlite');
  const handle = openDatabase(dbPath);
  try {
    const catalogRows: Array<[string, string, string]> = [
      [ORACLE_BASALT, 'Basalt Monolith', '[]'],
      [ORACLE_KINNAN, 'Kinnan, Bonder Prodigy', '["G","U"]'],
      [ORACLE_BALLISTA, 'Walking Ballista', '[]'],
      [ORACLE_ELDER, 'Faeburrow Elder', '["G","W"]'],
      [ORACLE_FREED, 'Freed from the Real', '["U"]'],
      [ORACLE_FILLER, 'Unrelated Filler', '["R"]'],
    ];
    for (const [oracleId, name, colorIdentityJson] of catalogRows) {
      handle.db
        .insert(catalogCards)
        .values({ oracleId, name, nameKey: name.toLowerCase(), colorIdentityJson })
        .run();
    }
    const now = '2026-12-28T00:00:00.000Z';
    const mkDeck = (externalId: string, name: string) =>
      upsertDeck(handle.db, {
        source: 'import',
        externalId,
        name,
        format: null,
        visibility: 'public',
        sourceUrl: null,
        lastSeenAt: now,
      });
    const deckA = mkDeck('alpha', 'Alpha Mana Loops');
    const deckB = mkDeck('beta', 'Beta Aura Loops');
    const deckC = mkDeck('gamma', 'Gamma Sideboard Payoff');
    const deckD = mkDeck('delta', 'Delta Unrelated');
    const mkRevision = (deckId: string, id: string, hash: string) =>
      insertRevision(handle.db, {
        id,
        deckId,
        contentHash: id.padEnd(10, 'c'),
        functionalHash: hash,
        printingHash: id.padEnd(10, 'p'),
        sourceUpdatedAt: null,
        observedAt: now,
        normalizationVersion: '1',
        rawRef: null,
        completeness: 'complete',
      });
    const revA = mkRevision(deckA.id, 'rev-a1', 'a1'.repeat(32));
    insertRevisionCards(handle.db, revA.id, [
      revisionCard('Basalt Monolith', ORACLE_BASALT),
      revisionCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
      revisionCard('Walking Ballista', ORACLE_BALLISTA),
      revisionCard('Unrelated Filler', ORACLE_FILLER, 20),
    ]);
    setDeckCurrentRevision(handle.db, deckA.id, revA.id, now);
    const revB = mkRevision(deckB.id, 'rev-b1', 'b1'.repeat(32));
    insertRevisionCards(handle.db, revB.id, [
      revisionCard('Faeburrow Elder', ORACLE_ELDER),
      revisionCard('Freed from the Real', ORACLE_FREED),
      revisionCard('Walking Ballista', ORACLE_BALLISTA),
    ]);
    setDeckCurrentRevision(handle.db, deckB.id, revB.id, now);
    const revC = mkRevision(deckC.id, 'rev-c1', 'c1'.repeat(32));
    insertRevisionCards(handle.db, revC.id, [
      revisionCard('Basalt Monolith', ORACLE_BASALT),
      revisionCard('Kinnan, Bonder Prodigy', ORACLE_KINNAN),
      revisionCard('Walking Ballista', ORACLE_BALLISTA, 1, 'sideboard'),
    ]);
    setDeckCurrentRevision(handle.db, deckC.id, revC.id, now);
    const revD = mkRevision(deckD.id, 'rev-d1', 'd1'.repeat(32));
    insertRevisionCards(handle.db, revD.id, [revisionCard('Unrelated Filler', ORACLE_FILLER, 40)]);
    setDeckCurrentRevision(handle.db, deckD.id, revD.id, now);

    const importer = createComboDatasetImporter(handle.db, {
      source: 'spellbook',
      version: '7.7.2',
      datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
      digest: DATASET_DIGEST,
      sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
    });
    importer.addVariant(
      comboVariant('300-1-2', '300', [
        { name: 'Basalt Monolith', oracleId: ORACLE_BASALT },
        { name: 'Kinnan, Bonder Prodigy', oracleId: ORACLE_KINNAN },
        { name: 'Walking Ballista', oracleId: ORACLE_BALLISTA },
      ]),
    );
    importer.addVariant(
      comboVariant('400-1-2', '400', [
        { name: 'Faeburrow Elder', oracleId: ORACLE_ELDER },
        { name: 'Freed from the Real', oracleId: ORACLE_FREED },
        { name: 'Walking Ballista', oracleId: ORACLE_BALLISTA },
      ]),
    );
    importer.addVariant(
      comboVariant(
        '450-1',
        '450',
        [
          { name: 'Basalt Monolith', oracleId: ORACLE_BASALT },
          { name: 'Walking Ballista', oracleId: ORACLE_BALLISTA },
        ],
        {
          templates: [
            {
              templateId: 7,
              name: 'Another untap effect',
              scryfallQuery: 't:enchantment o:untap',
              quantity: 1,
              zoneLocations: ['B'],
              mustBeCommander: false,
            },
          ],
        },
      ),
    );
    importer.addVariant(
      comboVariant(
        '700-1',
        '700',
        [
          { name: 'Unrelated Filler', oracleId: ORACLE_FILLER },
          { name: 'Unrelated Filler', oracleId: ORACLE_FILLER, quantity: 2 },
        ],
        {
          features: [
            { featureId: 5, name: 'Win the game', uncountable: false, status: 'S', quantity: 1 },
          ],
        },
      ),
    );
    importer.finish();
    return { dir, dbPath, deckA: deckA.id, deckB: deckB.id, deckC: deckC.id, deckD: deckD.id };
  } finally {
    closeDatabase(handle);
  }
}

function hashFile(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

let fixture: ProposalsFixture;
let evidencePath: string;
let reviewsDir: string;

beforeAll(() => {
  fixture = seedProposalsFixture('mfc-proposals-shared-');
  evidencePath = path.join(fixture.dir, 'suite.json');
  fs.writeFileSync(evidencePath, JSON.stringify(evidenceDocument()));
  reviewsDir = path.join(fixture.dir, 'reviews');
  fs.mkdirSync(reviewsDir, { recursive: true });
});

afterAll(() => {
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

beforeEach(() => {
  stubHermeticGateDefaults();
  vi.stubEnv('GAUNTLET_READINESS_EVIDENCE', evidencePath);
});

afterEach(() => {
  resetOutputWriters();
  process.exitCode = 0;
  vi.unstubAllEnvs();
  cleanTempDirs();
});

const run = runCli;

describe('gauntlet proposals report (VAL-QUAL-013/014)', () => {
  it('emits a schema-valid report that proposes both supported combinations', async () => {
    const before = hashFile(fixture.dbPath);
    const { out, exitCode } = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--deck',
      fixture.deckA,
      '--json',
    ]);
    expect(exitCode).toBe(0);
    const report = gauntletProposalsReportSchema.parse(JSON.parse(out));
    expect(report.command).toBe('gauntlet-proposals');
    expect(report.scope).toBe('deck');
    expect(report.evidence.state).toBe('loaded');
    expect(report.taxonomyVersion).toBe(
      report.decks[0]?.candidates[0]?.classification.taxonomyVersion,
    );
    const record = report.decks[0]?.candidates;
    // Full inventory, sorted by (comboId, variantId): the supported Basalt
    // line proposes, the Elder line (its Elder/Freed pieces live in another
    // deck) rejects, the template line needs review, and the unrelated line
    // is reported as not-in-family.
    expect(record?.map((entry) => [entry.variantId, entry.decision])).toEqual([
      ['300-1-2', 'proposed'],
      ['400-1-2', 'rejected'],
      ['450-1', 'needs-review'],
      ['700-1', 'not-in-family'],
    ]);
    const proposal = record?.[0]?.proposal;
    expect(proposal?.status).toBe('proposed');
    expect(proposal?.executable).toBe(false);
    expect(proposal?.reviewed).toBe(false);
    expect(proposal?.roles.map((role) => role.role)).toEqual([
      'producer',
      'untapper',
      'payoff',
      'support',
    ]);
    expect(proposal?.fixtureEvidence.every((row) => row.state === 'recorded-passed')).toBe(true);
    // Rich metadata round-trips: prerequisites, templates, commander and
    // zone restrictions from storage survive into the report projection.
    const templateCandidate = record?.[2];
    expect(templateCandidate?.candidate.templates[0]?.mustBeCommander).toBe(false);
    expect(templateCandidate?.candidate.templates[0]?.zoneLocations).toEqual(['B']);
    expect(templateCandidate?.classification.unclassifiedFeatures).toEqual([]);
    const unrelated = record?.[3];
    expect(unrelated?.candidate.requiredCards[0]?.name).toBe('Unrelated Filler');
    expect(unrelated?.reasons[0]?.code).toBe('not-in-family');
    expect(unrelated?.reasons[0]?.detail).toContain('reviewed role registry');
    expect(hashFile(fixture.dbPath)).toBe(before);
  });

  it('binds the Elder/Freed/Ballista combination with its own recorded evidence', async () => {
    const { out, exitCode } = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--deck',
      fixture.deckB,
      '--json',
    ]);
    expect(exitCode).toBe(0);
    const report = gauntletProposalsReportSchema.parse(JSON.parse(out));
    const proposal = report.decks[0]?.candidates.find(
      (entry) => entry.variantId === '400-1-2',
    )?.proposal;
    expect(proposal?.roles.map((role) => [role.role, role.name])).toEqual([
      ['producer', 'Faeburrow Elder'],
      ['untapper', 'Freed from the Real'],
      ['payoff', 'Walking Ballista'],
    ]);
    expect(proposal?.fixtureEvidence.map((row) => row.fixture)).toEqual([
      'mana-counter-aura',
      'mana-counter-forty',
      'mana-counter-full-life-pod',
    ]);
    expect(proposal?.resources.funding.status).toBe('board-dependent');
  });

  it('rejects the sideboard-only payoff through the actual surface without writes', async () => {
    const before = hashFile(fixture.dbPath);
    const reviewsBefore = fs.readdirSync(reviewsDir).length;
    const { out, exitCode } = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--deck',
      fixture.deckC,
      '--json',
    ]);
    expect(exitCode).toBe(0);
    const report = gauntletProposalsReportSchema.parse(JSON.parse(out));
    const entry = report.decks[0]?.candidates[0];
    expect(entry?.decision).toBe('rejected');
    expect(entry?.reasons[0]?.code).toBe('wrong-zone');
    expect(entry?.proposal).toBeNull();
    expect(fs.readdirSync(reviewsDir).length).toBe(reviewsBefore);
    expect(hashFile(fixture.dbPath)).toBe(before);
  });

  it('selects one variant with --variant and fails usefully on an unknown one', async () => {
    const selected = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--deck',
      fixture.deckA,
      '--variant',
      '400-1-2',
      '--json',
    ]);
    expect(selected.exitCode).toBe(0);
    const report = gauntletProposalsReportSchema.parse(JSON.parse(selected.out));
    expect(report.decks[0]?.candidates.map((entry) => entry.variantId)).toEqual(['400-1-2']);
    const missing = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--deck',
      fixture.deckA,
      '--variant',
      'no-such-variant',
    ]);
    expect(missing.exitCode).toBe(2);
    expect(missing.err).toContain('not a candidate of deck');
  });

  it('keeps unknown knowledge explicit when no dataset is active', async () => {
    const empty = fs.mkdtempSync(path.join(tmpdir(), 'mfc-proposals-empty-'));
    try {
      const dbPath = path.join(empty, 'library.sqlite');
      const handle = openDatabase(dbPath);
      const deck = upsertDeck(handle.db, {
        source: 'import',
        externalId: 'solo',
        name: 'Solo Deck',
        format: null,
        visibility: 'public',
        sourceUrl: null,
        lastSeenAt: '2026-12-28T00:00:00.000Z',
      });
      const revision = insertRevision(handle.db, {
        id: 'rev-solo',
        deckId: deck.id,
        contentHash: 's'.repeat(32),
        functionalHash: 'f'.repeat(32),
        printingHash: 'p'.repeat(32),
        sourceUpdatedAt: null,
        observedAt: '2026-12-28T00:00:00.000Z',
        normalizationVersion: '1',
        rawRef: null,
        completeness: 'complete',
      });
      insertRevisionCards(handle.db, revision.id, [
        revisionCard('Unrelated Filler', ORACLE_FILLER),
      ]);
      setDeckCurrentRevision(handle.db, deck.id, revision.id, '2026-12-28T00:00:00.000Z');
      closeDatabase(handle);
      const { out, exitCode } = await run(dbPath, [
        'gauntlet',
        'proposals',
        '--deck',
        deck.id,
        '--json',
      ]);
      expect(exitCode).toBe(0);
      const report = gauntletProposalsReportSchema.parse(JSON.parse(out));
      expect(report.decks[0]?.dataset).toBeNull();
      expect(report.decks[0]?.candidates).toEqual([]);
      expect(report.decks[0]?.warnings.join(' ')).toContain('no active local combo dataset');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('binds supported pieces imported via alias and printing coordinates on the normal canonicalName=null path (QUAL-SCR-011)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'mfc-proposals-alias-'));
    try {
      const dbPath = path.join(dir, 'library.sqlite');
      let deckId = '';
      const handle = openDatabase(dbPath);
      try {
        // Normal imports retain canonicalName=null and a raw display name
        // (csv.ts); the catalog resolves aliases and printing coordinates at
        // query time, and that resolved identity must drive role binding.
        const catalogRows: Array<[string, string, string]> = [
          [ORACLE_BASALT, 'Basalt Monolith', '[]'],
          [ORACLE_KINNAN, 'Kinnan, Bonder Prodigy', '["G","U"]'],
          [ORACLE_BALLISTA, 'Walking Ballista', '[]'],
        ];
        for (const [oracleId, name, colorIdentityJson] of catalogRows) {
          handle.db
            .insert(catalogCards)
            .values({ oracleId, name, nameKey: nameKey(name), colorIdentityJson })
            .run();
        }
        handle.db
          .insert(catalogNames)
          .values([
            {
              nameKey: nameKey('Basalt Monolith'),
              oracleId: ORACLE_BASALT,
              kind: 'canonical',
              printingId: null,
            },
            {
              nameKey: nameKey('Kinnan, Bonder Prodigy'),
              oracleId: ORACLE_KINNAN,
              kind: 'canonical',
              printingId: null,
            },
            {
              nameKey: nameKey('Walking Ballista'),
              oracleId: ORACLE_BALLISTA,
              kind: 'canonical',
              printingId: null,
            },
            {
              nameKey: nameKey('Ballista, Walking'),
              oracleId: ORACLE_BALLISTA,
              kind: 'alias',
              printingId: null,
            },
          ])
          .run();
        handle.db
          .insert(catalogPrintings)
          .values({
            id: 'pid-basalt-alias',
            oracleId: ORACLE_BASALT,
            name: 'Basalt Monolith',
            nameKey: nameKey('Basalt Monolith'),
            setCode: 'M10',
            collectorNumber: '201',
            language: 'en',
          })
          .run();
        const now = '2026-12-28T00:00:00.000Z';
        const deck = upsertDeck(handle.db, {
          source: 'import',
          externalId: 'epsilon',
          name: 'Epsilon Alias Imports',
          format: null,
          visibility: 'public',
          sourceUrl: null,
          lastSeenAt: now,
        });
        deckId = deck.id;
        const revision = insertRevision(handle.db, {
          id: 'rev-e1',
          deckId: deck.id,
          contentHash: 'e'.repeat(32),
          functionalHash: 'e1'.repeat(16),
          printingHash: 'ep'.repeat(16),
          sourceUpdatedAt: null,
          observedAt: now,
          normalizationVersion: '1',
          rawRef: null,
          completeness: 'complete',
        });
        insertRevisionCards(handle.db, revision.id, [
          revisionCard('Ballista, Walking', null, 1, 'mainboard', { canonicalName: null }),
          revisionCard('Basalt Monolith', null, 1, 'mainboard', {
            canonicalName: null,
            setCode: 'M10',
            collectorNumber: '201',
          }),
          revisionCard('Kinnan, Bonder Prodigy', null, 1, 'mainboard', { canonicalName: null }),
        ]);
        setDeckCurrentRevision(handle.db, deck.id, revision.id, now);
        const importer = createComboDatasetImporter(handle.db, {
          source: 'spellbook',
          version: '7.7.2',
          datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
          digest: DATASET_DIGEST,
          sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
        });
        importer.addVariant(
          comboVariant('300-1-2', '300', [
            { name: 'Basalt Monolith', oracleId: ORACLE_BASALT },
            { name: 'Kinnan, Bonder Prodigy', oracleId: ORACLE_KINNAN },
            { name: 'Walking Ballista', oracleId: ORACLE_BALLISTA },
          ]),
        );
        importer.finish();
      } finally {
        closeDatabase(handle);
      }
      // Inventory projection: the resolved canonical name rides alongside the
      // resolved Oracle identity while the raw import display stays separate.
      const inventoryHandle = openDatabase(dbPath);
      try {
        const deckRow = listDecks(inventoryHandle.db)[0];
        expect(deckRow).toBeDefined();
        const inventory = loadDeckCandidateInventory(inventoryHandle, deckRow!, null);
        const ballista = inventory.slots.find((slot) => slot.rawName === 'Ballista, Walking');
        expect(ballista?.canonicalName).toBe('Walking Ballista');
        expect(ballista?.oracleId).toBe(ORACLE_BALLISTA);
        expect(ballista?.rawName).toBe('Ballista, Walking');
        const basalt = inventory.slots.find((slot) => slot.rawName === 'Basalt Monolith');
        expect(basalt?.canonicalName).toBe('Basalt Monolith');
        expect(basalt?.oracleId).toBe(ORACLE_BASALT);
      } finally {
        closeDatabase(inventoryHandle);
      }
      const { out, exitCode } = await run(dbPath, [
        'gauntlet',
        'proposals',
        '--deck',
        deckId,
        '--json',
      ]);
      expect(exitCode).toBe(0);
      const report = gauntletProposalsReportSchema.parse(JSON.parse(out));
      const entry = report.decks[0]?.candidates[0];
      expect(entry?.variantId).toBe('300-1-2');
      expect(entry?.decision).toBe('proposed');
      expect(entry?.proposal?.roles.map((role) => [role.role, role.name])).toEqual([
        ['producer', 'Basalt Monolith'],
        ['untapper', 'Basalt Monolith'],
        ['payoff', 'Walking Ballista'],
        ['support', 'Kinnan, Bonder Prodigy'],
      ]);
      expect(entry?.proposal?.resources.funding.status).toBe('fundable');
      expect(entry?.proposal?.executable).toBe(false);
      expect(entry?.proposal?.reviewed).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders human output with decisions and reason codes', async () => {
    const { out, exitCode } = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--deck',
      fixture.deckA,
    ]);
    expect(exitCode).toBe(0);
    expect(out).toContain('Alpha Mana Loops');
    expect(out).toContain('proposed');
    expect(out).toContain('needs-review');
    expect(out).toContain('not-in-family');
    expect(out).toContain('mana-counter-cast');
    expect(out).toContain('never executable');
  });

  it('rejects conflicting or incomplete selectors', async () => {
    const both = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--deck',
      fixture.deckA,
      '--all',
    ]);
    expect(both.exitCode).toBe(2);
    const variantOnly = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--variant',
      '300-1-2',
    ]);
    expect(variantOnly.exitCode).toBe(2);
    const none = await run(fixture.dbPath, ['gauntlet', 'proposals']);
    expect(none.exitCode).toBe(2);
  });

  it('reports pending evidence explicitly when no suite artifact is configured', async () => {
    vi.stubEnv('GAUNTLET_READINESS_EVIDENCE', '');
    const { out, exitCode } = await run(fixture.dbPath, [
      'gauntlet',
      'proposals',
      '--deck',
      fixture.deckA,
      '--json',
    ]);
    expect(exitCode).toBe(0);
    const report = gauntletProposalsReportSchema.parse(JSON.parse(out));
    expect(report.evidence.state).toBe('unavailable');
    const proposal = report.decks[0]?.candidates[0]?.proposal;
    expect(proposal?.evidenceState).toBe('pending');
    expect(proposal?.fixtureEvidence[0]?.state).toBe('evidence-unavailable');
  });
});

describe('gauntlet proposals through the real CLI entry (subprocess)', () => {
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
    const subprocessFixture = seedProposalsFixture('mfc-proposals-sub-');
    const subprocessEvidence = path.join(subprocessFixture.dir, 'suite.json');
    fs.writeFileSync(subprocessEvidence, JSON.stringify(evidenceDocument()));
    try {
      const env = {
        GAUNTLET_READINESS_EVIDENCE: subprocessEvidence,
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
          'proposals',
          '--deck',
          subprocessFixture.deckA,
          '--json',
        ],
        env,
      );
      expect(json.status, `subprocess stderr: ${json.stderr ?? ''}`).toBe(0);
      const report = gauntletProposalsReportSchema.parse(JSON.parse(json.stdout ?? ''));
      expect(report.decks[0]?.candidates[0]?.decision).toBe('proposed');

      const human = runSubprocess(
        [
          '--db',
          subprocessFixture.dbPath,
          'gauntlet',
          'proposals',
          '--deck',
          subprocessFixture.deckB,
        ],
        env,
      );
      expect(human.status).toBe(0);
      expect(human.stdout ?? '').toContain('Beta Aura Loops');
      expect(human.stdout ?? '').toContain('proposed');

      const unknownDeck = runSubprocess(
        ['--db', subprocessFixture.dbPath, 'gauntlet', 'proposals', '--deck', 'missing-deck'],
        env,
      );
      expect(unknownDeck.status).toBe(2);
    } finally {
      fs.rmSync(subprocessFixture.dir, { recursive: true, force: true });
    }
  });
});
