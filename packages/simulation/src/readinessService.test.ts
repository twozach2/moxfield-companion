import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { GauntletReadinessReview } from '@moxfield-companion/contracts';
import { GAUNTLET_PILOT_TAXONOMY_VERSION } from '@moxfield-companion/contracts';
import {
  applyReadinessReviews,
  loadReadinessEvidence,
  loadReadinessReviewArtifacts,
  readinessEnvironment,
  resolveReadinessRevision,
} from './readinessService.js';
import {
  closeDatabase,
  findDeck,
  getRevision,
  openDatabase,
  setDeckCurrentRevision,
  upsertDeck,
} from '@moxfield-companion/storage';
import { insertRevision } from '@moxfield-companion/storage';

const workDir = mkdtempSync(path.join(tmpdir(), 'readiness-service-'));
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const SUITE_EVIDENCE = {
  schemaVersion: 1,
  command: 'forge-pilot-fixtures',
  group: 'all',
  status: 'passed',
  engine: {
    home: '/e/Droid/tools/forge/2.0.17-SNAPSHOT-12.27',
    jarSha256: 'e'.repeat(64),
    buildStamp: '2026-12-27 18:13:59',
  },
  launcher: { jarSha256: 'l'.repeat(64), freezeDate: '2026-12-27T18:14:00Z' },
  fixtures: {
    digest: 'f'.repeat(64),
    recipesDigest: 'r'.repeat(64),
  },
  counts: { catalog: 281, passed: 281, failed: 0 },
  results: [
    {
      fixture: 'oracle-consultation (focal seat 1)',
      expected: 'the consultation line wins the table:',
      status: 'passed',
      durationMs: 100,
      reason: null,
    },
    {
      fixture: 'mana-basalt',
      expected: 'unexpected mana-loop trace:',
      status: 'passed',
      durationMs: 30,
      reason: null,
    },
  ],
};

function validReview(overrides: Partial<GauntletReadinessReview> = {}): GauntletReadinessReview {
  return {
    schemaVersion: 1,
    kind: 'gauntlet-readiness-review',
    reviewId: 'r1',
    reviewedAt: '2026-12-28T00:00:00.000Z',
    reviewer: 'alice',
    strategy: { intent: 'combo', scope: 'terminal plan' },
    target: { deckId: 'deck-a', revisionId: 'rev-a1', functionalHash: 'h'.repeat(64) },
    datasetDigest: 'd'.repeat(64),
    taxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
    runtime: {
      engineVersion: '2.0.17-SNAPSHOT',
      engineBuild: '2026-12-27 18:13:59',
      engineJarSha256: 'e'.repeat(64),
      launcherSha256: 'l'.repeat(64),
    },
    recipesDigest: 'r'.repeat(64),
    fixturesDigest: 'f'.repeat(64),
    podConditions: [],
    candidates: [],
    ...overrides,
  };
}

describe('readiness evidence loading', () => {
  it('loads a real suite-result artifact with its identity block and fixture rows', () => {
    const file = path.join(workDir, 'suite.json');
    writeFileSync(file, JSON.stringify(SUITE_EVIDENCE));
    const evidence = loadReadinessEvidence(file);
    expect(evidence.state).toBe('loaded');
    expect(evidence.identity).toEqual({
      engineBuild: '2026-12-27 18:13:59',
      engineJarSha256: 'e'.repeat(64),
      launcherSha256: 'l'.repeat(64),
      resourcesSha256: null,
      fixturesDigest: 'f'.repeat(64),
      recipesDigest: 'r'.repeat(64),
    });
    expect(evidence.fixtures?.get('mana-basalt')).toEqual({
      status: 'passed',
      expected: 'unexpected mana-loop trace:',
      // No asserted capability recorded: unknown, never a terminal pass.
      terminal: null,
    });
  });

  it('carries recorded resources and asserted terminal capability through to the reducer inputs', () => {
    const file = path.join(workDir, 'suite-identity.json');
    writeFileSync(
      file,
      JSON.stringify({
        ...SUITE_EVIDENCE,
        engine: {
          ...SUITE_EVIDENCE.engine,
          resourcesSha256: 'rs'.repeat(32),
        },
        results: [
          {
            fixture: 'oracle-consultation (focal seat 1)',
            expected: 'the consultation line wins the table:',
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
      }),
    );
    const evidence = loadReadinessEvidence(file);
    expect(evidence.identity?.resourcesSha256).toBe('rs'.repeat(32));
    expect(evidence.fixtures?.get('oracle-consultation (focal seat 1)')).toEqual({
      status: 'passed',
      expected: 'the consultation line wins the table:',
      terminal: true,
    });
    expect(evidence.fixtures?.get('mana-basalt')).toEqual({
      status: 'passed',
      expected: 'unexpected mana-loop trace:',
      terminal: false,
    });
  });

  it('stays explicitly unavailable without configuration, file, JSON or schema match', () => {
    expect(loadReadinessEvidence('')).toEqual({
      state: 'unavailable',
      unavailableReason: 'GAUNTLET_READINESS_EVIDENCE is not configured',
      identity: null,
      fixtures: null,
    });
    const missing = loadReadinessEvidence(path.join(workDir, 'nope.json'));
    expect(missing.state).toBe('unavailable');
    expect(missing.unavailableReason).toContain('cannot read');
    const badJson = path.join(workDir, 'bad.json');
    writeFileSync(badJson, '{not json');
    expect(loadReadinessEvidence(badJson).unavailableReason).toContain('not valid JSON');
    const badSchema = path.join(workDir, 'schema.json');
    writeFileSync(badSchema, JSON.stringify({ status: 'passed' }));
    expect(loadReadinessEvidence(badSchema).unavailableReason).toContain(
      'does not match the fixture-suite evidence schema',
    );
  });
});

describe('review artifact scanning', () => {
  it('treats a missing reviews directory as the normal unreviewed state', () => {
    const load = loadReadinessReviewArtifacts(path.join(workDir, 'no-reviews-dir'));
    expect(load.artifacts).toEqual([]);
    expect(load.warning).toBeNull();
  });

  it('parses valid artifacts and rejects invalid ones with precise causes', () => {
    const dir = path.join(workDir, 'reviews-mixed');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'a-valid.json'), JSON.stringify(validReview()));
    writeFileSync(path.join(dir, 'b-broken.json'), '{"schemaVersion": 1, "kind":');
    writeFileSync(
      path.join(dir, 'c-invalid.json'),
      JSON.stringify({
        ...validReview(),
        reviewId: 'r2',
        candidates: [{ variantId: 'v1', role: 'excluded' }],
      }),
    );
    writeFileSync(
      path.join(dir, 'd-proposal.json'),
      JSON.stringify({ ...validReview(), reviewId: 'r3', kind: 'gauntlet-binding-proposal' }),
    );
    const load = loadReadinessReviewArtifacts(dir);
    expect(load.artifacts).toHaveLength(4);
    expect(load.artifacts[0]?.artifact?.reviewId).toBe('r1');
    expect(load.artifacts[1]?.artifact).toBeNull();
    expect(load.artifacts[1]?.parseError).toContain('cannot parse');
    expect(load.artifacts[2]?.artifact).toBeNull();
    expect(load.artifacts[2]?.parseError).toContain('non-empty reason');
    expect(load.artifacts[3]?.artifact).toBeNull();
    expect(load.artifacts[3]?.parseError).toContain('fails its schema');
  });
});

describe('review application against exact revisions', () => {
  function seed() {
    const file = path.join(workDir, `apply-${Math.random().toString(36).slice(2)}.sqlite`);
    const handle = openDatabase(file);
    const deckA = upsertDeck(handle.db, {
      source: 'import',
      externalId: 'a',
      name: 'Deck A',
      format: null,
      visibility: 'public',
      sourceUrl: null,
      lastSeenAt: '2026-12-28T00:00:00.000Z',
    });
    const deckB = upsertDeck(handle.db, {
      source: 'import',
      externalId: 'b',
      name: 'Deck B',
      format: null,
      visibility: 'public',
      sourceUrl: null,
      lastSeenAt: '2026-12-28T00:00:00.000Z',
    });
    const revA0 = insertRevision(handle.db, {
      id: 'rev-a0',
      deckId: deckA.id,
      contentHash: 'c0'.repeat(32),
      functionalHash: 'a0'.repeat(32),
      printingHash: 'p0'.repeat(32),
      sourceUpdatedAt: null,
      observedAt: '2026-12-27T00:00:00.000Z',
      normalizationVersion: '1',
      rawRef: null,
      completeness: 'complete',
    });
    const revA1 = insertRevision(handle.db, {
      id: 'rev-a1',
      deckId: deckA.id,
      contentHash: 'c1'.repeat(32),
      functionalHash: 'a1'.repeat(32),
      printingHash: 'p1'.repeat(32),
      sourceUpdatedAt: null,
      observedAt: '2026-12-28T00:00:00.000Z',
      normalizationVersion: '1',
      rawRef: null,
      completeness: 'complete',
    });
    const revB0 = insertRevision(handle.db, {
      id: 'rev-b0',
      deckId: deckB.id,
      contentHash: 'cb'.repeat(32),
      functionalHash: 'b0'.repeat(32),
      printingHash: 'pb'.repeat(32),
      sourceUpdatedAt: null,
      observedAt: '2026-12-28T00:00:00.000Z',
      normalizationVersion: '1',
      rawRef: null,
      completeness: 'complete',
    });
    setDeckCurrentRevision(handle.db, deckA.id, revA1.id, '2026-12-28T00:00:00.000Z');
    setDeckCurrentRevision(handle.db, deckB.id, revB0.id, '2026-12-28T00:00:00.000Z');
    return {
      handle,
      deckA: findDeck(handle.db, { deckId: deckA.id }) ?? deckA,
      deckB: findDeck(handle.db, { deckId: deckB.id }) ?? deckB,
      revA0,
      revA1,
      revB0,
    };
  }

  it('applies only an exact deck/revision/hash match and rejects misrecorded identities', () => {
    const { handle, deckA } = seed();
    try {
      const exact = applyReadinessReviews(handle.db, deckA.id, 'rev-a1', [
        {
          sourceFile: 'exact.json',
          artifact: validReview({
            target: { deckId: deckA.id, revisionId: 'rev-a1', functionalHash: 'a1'.repeat(32) },
          }),
          parseError: null,
        },
      ]);
      expect(exact).toHaveLength(1);
      expect(exact[0]?.state).toBe('applicable');

      const wrongHash = applyReadinessReviews(handle.db, deckA.id, 'rev-a1', [
        {
          sourceFile: 'wrong.json',
          artifact: validReview({
            target: { deckId: deckA.id, revisionId: 'rev-a1', functionalHash: 'zz'.repeat(32) },
          }),
          parseError: null,
        },
      ]);
      expect(wrongHash[0]?.state).toBe('rejected');
      expect(wrongHash[0]?.reason).toContain('actual hash');

      const unknownRevision = applyReadinessReviews(handle.db, deckA.id, 'rev-a1', [
        {
          sourceFile: 'gone.json',
          artifact: validReview({
            target: { deckId: deckA.id, revisionId: 'rev-gone', functionalHash: 'a1'.repeat(32) },
          }),
          parseError: null,
        },
      ]);
      expect(unknownRevision[0]?.state).toBe('rejected');
      expect(unknownRevision[0]?.reason).toContain('does not exist');

      const foreign = applyReadinessReviews(handle.db, deckA.id, 'rev-a1', [
        {
          sourceFile: 'foreign.json',
          artifact: validReview({
            target: { deckId: deckA.id, revisionId: 'rev-b0', functionalHash: 'b0'.repeat(32) },
          }),
          parseError: null,
        },
      ]);
      expect(foreign[0]?.state).toBe('rejected');
      expect(foreign[0]?.reason).toContain('belongs to another deck');
    } finally {
      closeDatabase(handle);
    }
  });

  it('marks valid history for other real revisions stale, never applicable', () => {
    const { handle, deckA } = seed();
    try {
      const stale = applyReadinessReviews(handle.db, deckA.id, 'rev-a1', [
        {
          sourceFile: 'old.json',
          artifact: validReview({
            target: { deckId: deckA.id, revisionId: 'rev-a0', functionalHash: 'a0'.repeat(32) },
          }),
          parseError: null,
        },
      ]);
      expect(stale[0]?.state).toBe('stale');
      expect(stale[0]?.reason).toContain('rev-a0');
      expect(stale[0]?.reason).toContain('not the requested revision rev-a1');
    } finally {
      closeDatabase(handle);
    }
  });

  it('keeps other decks\u2019 reviews out of this deck\u2019s record entirely', () => {
    const { handle, deckA, deckB } = seed();
    try {
      const applications = applyReadinessReviews(handle.db, deckA.id, 'rev-a1', [
        {
          sourceFile: 'deck-b.json',
          artifact: validReview({
            target: { deckId: deckB.id, revisionId: 'rev-b0', functionalHash: 'b0'.repeat(32) },
          }),
          parseError: null,
        },
      ]);
      expect(applications).toEqual([]);
    } finally {
      closeDatabase(handle);
    }
  });
});

describe('exact-revision selection', () => {
  function seedSelection() {
    const file = path.join(workDir, `select-${Math.random().toString(36).slice(2)}.sqlite`);
    const handle = openDatabase(file);
    const deck = upsertDeck(handle.db, {
      source: 'import',
      externalId: 'a',
      name: 'Deck A',
      format: null,
      visibility: 'public',
      sourceUrl: null,
      lastSeenAt: '2026-12-28T00:00:00.000Z',
    });
    const rev = insertRevision(handle.db, {
      id: 'rev-a1',
      deckId: deck.id,
      contentHash: 'c1'.repeat(32),
      functionalHash: 'a1'.repeat(32),
      printingHash: 'p1'.repeat(32),
      sourceUpdatedAt: null,
      observedAt: '2026-12-28T00:00:00.000Z',
      normalizationVersion: '1',
      rawRef: null,
      completeness: 'complete',
    });
    setDeckCurrentRevision(handle.db, deck.id, rev.id, '2026-12-28T00:00:00.000Z');
    return { handle, deck: findDeck(handle.db, { deckId: deck.id }) ?? deck, rev };
  }

  it('selects the current revision by default and honors an explicit owned revision', () => {
    const { handle, deck } = seedSelection();
    try {
      expect(resolveReadinessRevision(handle.db, deck, null)).toEqual({
        revisionId: 'rev-a1',
        functionalHash: 'a1'.repeat(32),
        requestedRevisionId: null,
      });
      expect(resolveReadinessRevision(handle.db, deck, 'rev-a1')).toEqual({
        revisionId: 'rev-a1',
        functionalHash: 'a1'.repeat(32),
        requestedRevisionId: 'rev-a1',
      });
    } finally {
      closeDatabase(handle);
    }
  });

  it('rejects unknown and wrong-owner revisions with precise errors', () => {
    const { handle, deck } = seedSelection();
    try {
      expect(() => resolveReadinessRevision(handle.db, deck, 'rev-gone')).toThrow(
        /revision not found: rev-gone/,
      );
      const other = upsertDeck(handle.db, {
        source: 'import',
        externalId: 'b',
        name: 'Deck B',
        format: null,
        visibility: 'public',
        sourceUrl: null,
        lastSeenAt: '2026-12-28T00:00:00.000Z',
      });
      expect(() => resolveReadinessRevision(handle.db, other, 'rev-a1')).toThrow(
        /belongs to another deck/,
      );
    } finally {
      closeDatabase(handle);
    }
  });

  it('reports a revision-less deck as unselected, never as a guessed revision', () => {
    const { handle } = seedSelection();
    const bare = upsertDeck(handle.db, {
      source: 'import',
      externalId: 'bare',
      name: 'Bare',
      format: null,
      visibility: 'public',
      sourceUrl: null,
      lastSeenAt: '2026-12-28T00:00:00.000Z',
    });
    try {
      expect(resolveReadinessRevision(handle.db, bare, null)).toEqual({
        revisionId: null,
        functionalHash: null,
        requestedRevisionId: null,
      });
    } finally {
      closeDatabase(handle);
    }
  });

  it('exposes the pinned runtime and taxonomy as the readiness environment', () => {
    const environment = readinessEnvironment();
    expect(environment.currentEngineVersion).toBe('2.0.17-SNAPSHOT');
    expect(environment.currentEngineBuild).toBe('2026-12-27 18:13:59');
    expect(environment.currentTaxonomyVersion).toBe(GAUNTLET_PILOT_TAXONOMY_VERSION);
  });

  it('keeps getRevision consistent with the seeded rows used above', () => {
    const { handle, rev } = seedSelection();
    try {
      expect(getRevision(handle.db, rev.id)?.functionalHash).toBe('a1'.repeat(32));
    } finally {
      closeDatabase(handle);
    }
  });
});
