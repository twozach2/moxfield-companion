import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { NormalizedComboVariant } from '@moxfield-companion/contracts';
import { matchComboRecipes } from '@moxfield-companion/domain';
import { closeDatabase, openDatabase, type DatabaseHandle } from '../db.js';
import { createComboDatasetImporter } from './import.js';
import { candidateComboVariantIds } from './query.js';
import { joinReadinessCandidates, loadReadinessCandidates } from './candidates.js';

const workDir = mkdtempSync(path.join(tmpdir(), 'candidates-test-'));
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const ORACLE_MONOLITH = '11111111-1111-1111-1111-111111111111';

function openTestDb(): DatabaseHandle {
  const file = path.join(workDir, `db-${Math.random().toString(36).slice(2)}.sqlite`);
  return openDatabase(file);
}

function variant(id: string, comboId: string): NormalizedComboVariant {
  return {
    id,
    comboId,
    status: 'OK',
    uses: [
      {
        cardId: 1,
        cardName: 'Basalt Monolith',
        oracleId: ORACLE_MONOLITH,
        quantity: 1,
        zoneLocations: ['B'],
        mustBeCommander: false,
        usedFace: 2,
        battlefieldCardState: 'untapped',
        exileCardState: null,
        libraryCardState: null,
        graveyardCardState: null,
      },
      {
        cardId: 2,
        cardName: 'Unpinnable Piece',
        oracleId: null,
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
    requires: [
      {
        templateId: 7,
        name: 'Another Creature',
        scryfallQuery: 't:creature',
        quantity: 1,
        zoneLocations: ['B', 'C'],
        mustBeCommander: true,
      },
    ],
    produces: [
      { featureId: 12, name: 'Infinite Mana', uncountable: false, status: 'S', quantity: 1 },
    ],
    ofIds: [99],
    includesIds: [100],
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

describe('rich readiness candidate projection', () => {
  it('preserves feature IDs, template constraints, zones and card states the reduced projection drops', () => {
    const handle = openTestDb();
    try {
      const importer = createComboDatasetImporter(handle.db, {
        source: 'spellbook',
        version: '7.7.2',
        datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
        digest: 'a'.repeat(64),
        sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
      });
      importer.addVariant(variant('100-1-2', '100'));
      importer.finish();

      const candidateIds = candidateComboVariantIds(handle.db, [ORACLE_MONOLITH]);
      expect(candidateIds).toEqual(['100-1-2']);
      const projections = loadReadinessCandidates(handle.db, candidateIds);
      expect(projections).toHaveLength(1);
      const { recipe, stored } = projections[0]!;
      // Domain recipe for the shared matcher keeps its documented reduced shape.
      expect(recipe.id).toBe('100-1-2');
      expect(recipe.unverifiableCardCount).toBe(1);
      // Rich stored metadata survives.
      expect(stored.templates[0]).toEqual({
        templateId: 7,
        name: 'Another Creature',
        scryfallQuery: 't:creature',
        quantity: 1,
        zoneLocations: ['B', 'C'],
        mustBeCommander: true,
      });
      expect(stored.features).toEqual([
        { featureId: 12, name: 'Infinite Mana', uncountable: false, status: 'S', quantity: 1 },
      ]);
      expect(stored.ofIds).toEqual([99]);
      expect(stored.includesIds).toEqual([100]);
      expect(stored.requiredCards[0]).toMatchObject({
        oracleId: ORACLE_MONOLITH,
        usedFace: 2,
        cardStates: { battlefield: 'untapped', exile: null, library: null, graveyard: null },
        zoneLocations: ['B'],
      });
      expect(stored.prerequisites).toEqual(['The monolith must be untapped.']);
      expect(stored.identity).toBe('U');
    } finally {
      closeDatabase(handle);
    }
  });

  it('joins match results into the inventory and fails loudly on a diverged matcher input', () => {
    const handle = openTestDb();
    try {
      const importer = createComboDatasetImporter(handle.db, {
        source: 'spellbook',
        version: '7.7.2',
        datasetTimestamp: '2026-12-20T14:10:51.204144+00:00',
        digest: 'b'.repeat(64),
        sourceUrl: 'https://json.commanderspellbook.com/variants.json.gz',
      });
      importer.addVariant(variant('100-1-2', '100'));
      importer.finish();
      const projections = loadReadinessCandidates(handle.db, ['100-1-2']);
      const snapshot = {
        commanders: [],
        cards: new Map([[ORACLE_MONOLITH, 1]]),
        unresolvedSlotCount: 0,
        unresolvedNames: [],
      };
      const matches = matchComboRecipes(
        projections.map((projection) => projection.recipe),
        snapshot,
      );
      expect(matches.matches[0]?.state).toBe('unresolved');
      const joined = joinReadinessCandidates(projections, matches);
      expect(joined[0]?.matchState).toBe('unresolved');
      expect(joined[0]?.warnings[0]).toContain('no oracle id');
      expect(() =>
        joinReadinessCandidates(projections, {
          matches: [],
          completeCount: 0,
          templateDependentCount: 0,
          missingOneCount: 0,
          missingManyCount: 0,
          unresolvedCount: 0,
        }),
      ).toThrow(/no match result/);
    } finally {
      closeDatabase(handle);
    }
  });
});
