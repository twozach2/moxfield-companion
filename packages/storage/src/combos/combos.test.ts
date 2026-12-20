import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { NormalizedComboAlias, NormalizedComboVariant } from '@moxfield-companion/contracts';
import { closeDatabase, openDatabase, type DatabaseHandle } from '../db.js';
import {
  candidateComboVariantIds,
  externalReportId,
  loadComboRecipes,
  loadExternalComboReport,
  saveExternalComboReport,
} from './query.js';
import { comboDatasetStatus, createComboDatasetImporter } from './import.js';

const workDir = mkdtempSync(path.join(tmpdir(), 'combos-test-'));
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function openTestDb(): DatabaseHandle {
  const file = path.join(workDir, `db-${Math.random().toString(36).slice(2)}.sqlite`);
  return openDatabase(file);
}

const ORACLE_A = '11111111-1111-1111-1111-111111111111';
const ORACLE_B = '22222222-2222-2222-2222-222222222222';
const ORACLE_C = '33333333-3333-3333-3333-333333333333';

function variant(
  id: string,
  comboId: string,
  oracleIds: Array<string | null>,
): NormalizedComboVariant {
  return {
    id,
    comboId,
    status: 'OK',
    uses: oracleIds.map((oracleId, index) => ({
      cardId: index + 1,
      cardName: `Card ${index + 1}`,
      oracleId,
      quantity: 1,
      zoneLocations: ['B'],
      mustBeCommander: false,
      usedFace: null,
      battlefieldCardState: null,
      exileCardState: null,
      libraryCardState: null,
      graveyardCardState: null,
    })),
    requires:
      comboId === '200'
        ? [
            {
              templateId: 7,
              name: 'Another Creature',
              scryfallQuery: 't:creature',
              quantity: 1,
              zoneLocations: ['B'],
              mustBeCommander: false,
            },
          ]
        : [],
    produces: [
      { featureId: 12, name: 'Infinite Mana', uncountable: false, status: 'S', quantity: 1 },
    ],
    ofIds: [],
    includesIds: [],
    identity: 'U',
    manaNeeded: '{2}',
    manaValueNeeded: 0,
    easyPrerequisites: 'The monolith must be untapped.',
    notablePrerequisites: null,
    description: 'Test combo.',
    notes: null,
    popularity: 10,
    salt: '0.5',
    saltVoteCount: 3,
    spoiler: false,
    bracketTag: '3',
    commanderLegal: true,
  };
}

function importDataset(
  handle: DatabaseHandle,
  digest: string,
  variants: NormalizedComboVariant[],
  aliases: NormalizedComboAlias[] = [],
) {
  const importer = createComboDatasetImporter(handle.db, {
    source: 'spellbook',
    version: '7.7.2',
    datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
    digest,
    sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
  });
  for (const item of variants) {
    importer.addVariant(item);
  }
  for (const alias of aliases) {
    importer.addAlias(alias);
  }
  return importer.finish();
}

describe('combo dataset import', () => {
  it('promotes a dataset atomically and reports the active version', () => {
    const handle = openTestDb();
    try {
      const summary = importDataset(handle, 'a'.repeat(64), [
        variant('100-1-2', '100', [ORACLE_A, ORACLE_B]),
        variant('200-3', '200', [ORACLE_C, null]),
      ]);
      expect(summary.promoted).toBe(true);
      expect(summary.variantCount).toBe(2);
      expect(summary.unverifiableCardCount).toBe(1);
      expect(summary.datasetId).toBe(`combos:spellbook:${'a'.repeat(16)}`);
      const status = comboDatasetStatus(handle.db);
      expect(status.activeDataset?.id).toBe(summary.datasetId);
      expect(status.activeDataset?.status).toBe('active');
      expect(status.historyCount).toBe(1);
    } finally {
      closeDatabase(handle);
    }
  });

  it('is a no-op when the same digest is already active', () => {
    const handle = openTestDb();
    try {
      importDataset(handle, 'b'.repeat(64), [variant('100-1-2', '100', [ORACLE_A, ORACLE_B])]);
      const summary = importDataset(handle, 'b'.repeat(64), [
        variant('100-1-2', '100', [ORACLE_A, ORACLE_B]),
      ]);
      expect(summary.promoted).toBe(false);
      const status = comboDatasetStatus(handle.db);
      expect(status.historyCount).toBe(1);
      expect(loadComboRecipes(handle.db, ['100-1-2'])).toHaveLength(1);
    } finally {
      closeDatabase(handle);
    }
  });

  it('supersedes the previous dataset and replaces content rows', () => {
    const handle = openTestDb();
    try {
      importDataset(handle, 'c'.repeat(64), [variant('100-1-2', '100', [ORACLE_A, ORACLE_B])]);
      const second = importDataset(handle, 'd'.repeat(64), [variant('500-9', '500', [ORACLE_C])]);
      const status = comboDatasetStatus(handle.db);
      expect(status.activeDataset?.id).toBe(second.datasetId);
      expect(status.historyCount).toBe(2);
      const oldRecipes = loadComboRecipes(handle.db, ['100-1-2']);
      expect(oldRecipes).toEqual([]);
      const newRecipes = loadComboRecipes(handle.db, ['500-9']);
      expect(newRecipes).toHaveLength(1);
      expect(newRecipes[0]?.comboId).toBe('500');
    } finally {
      closeDatabase(handle);
    }
  });
});

describe('combo queries', () => {
  it('finds candidate variants by oracle-id intersection', () => {
    const handle = openTestDb();
    try {
      importDataset(handle, 'e'.repeat(64), [
        variant('100-1-2', '100', [ORACLE_A, ORACLE_B]),
        variant('200-3', '200', [ORACLE_C]),
        variant('300-4-5', '300', [ORACLE_A, ORACLE_C]),
      ]);
      expect(candidateComboVariantIds(handle.db, [ORACLE_A])).toEqual(['100-1-2', '300-4-5']);
      expect(candidateComboVariantIds(handle.db, [ORACLE_B, ORACLE_C])).toEqual([
        '100-1-2',
        '200-3',
        '300-4-5',
      ]);
      expect(candidateComboVariantIds(handle.db, ['ffff-ffff'])).toEqual([]);
    } finally {
      closeDatabase(handle);
    }
  });

  it('loads recipes with templates, outcomes, and unverifiable counts', () => {
    const handle = openTestDb();
    try {
      importDataset(handle, 'f'.repeat(64), [
        variant('100-1-2', '100', [ORACLE_A, ORACLE_B]),
        variant('200-3', '200', [ORACLE_C, null]),
      ]);
      const recipes = loadComboRecipes(handle.db, ['100-1-2', '200-3']);
      expect(recipes.map((recipe) => recipe.comboId)).toEqual(['100', '200']);
      const complete = recipes[0];
      expect(complete?.required).toHaveLength(2);
      expect(complete?.required[0]?.mustBeCommander).toBe(false);
      expect(complete?.outcomes).toEqual(['Infinite Mana']);
      expect(complete?.manaNeeded).toBe('{2}');
      expect(complete?.prerequisites).toEqual(['The monolith must be untapped.']);
      expect(complete?.unverifiableCardCount).toBe(0);
      const templated = recipes[1];
      expect(templated?.templates).toHaveLength(1);
      expect(templated?.templates[0]?.name).toBe('Another Creature');
      expect(templated?.unverifiableCardCount).toBe(1);
      expect(templated?.sourceUrl).toBe('https://commanderspellbook.com/combo/200/');
    } finally {
      closeDatabase(handle);
    }
  });

  it('caches external reports by functional hash, catalog version, and provider version', () => {
    const handle = openTestDb();
    try {
      const key = {
        deckId: 'deck-1',
        functionalHash: 'fnh-1',
        catalogVersionId: 'catalog:scryfall:abc',
        providerVersion: 'spellbook-estimate-bracket:v1',
      };
      expect(loadExternalComboReport(handle.db, key)).toBeNull();
      saveExternalComboReport(handle.db, key, {
        responseJson: '{"bracketTag":"3"}',
        requestJson: '{"main":[{"card":"Sol Ring","quantity":1}]}',
        fetchedAt: '2026-12-20T15:00:00Z',
      });
      const loaded = loadExternalComboReport(handle.db, key);
      expect(loaded?.responseJson).toBe('{"bracketTag":"3"}');
      expect(loaded?.fetchedAt).toBe('2026-12-20T15:00:00Z');
      // A different revision hash is a different cache entry.
      expect(loadExternalComboReport(handle.db, { ...key, functionalHash: 'fnh-2' })).toBeNull();
      // Same key overwrites (refresh).
      saveExternalComboReport(handle.db, key, {
        responseJson: '{"bracketTag":"4"}',
        requestJson: '{}',
        fetchedAt: '2026-12-20T16:00:00Z',
      });
      expect(loadExternalComboReport(handle.db, key)?.responseJson).toBe('{"bracketTag":"4"}');
      expect(externalReportId(key)).toContain('fnh-1');
    } finally {
      closeDatabase(handle);
    }
  });
});
