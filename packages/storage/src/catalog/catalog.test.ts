import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  openDatabase,
  importCatalog,
  catalogStatus,
  catalogCounts,
  resolveCatalogCard,
} from '../index.js';

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const ORACLE_FIXTURE = path.join(REPO_ROOT, 'fixtures/synthetic/catalog/oracle-bulk.json');
const PRINTINGS_FIXTURE = path.join(REPO_ROOT, 'fixtures/synthetic/catalog/printings-bulk.json');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempFile(name: string, content: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-catalog-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe('catalog import (PLAN.md §8.1)', () => {
  it('imports gzipped JSONL bulk files, the current Scryfall distribution', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      const array = JSON.parse(fs.readFileSync(ORACLE_FIXTURE, 'utf8')) as unknown[];
      const jsonl = array
        .slice(0, 3)
        .map((record) => JSON.stringify(record))
        .join('\n');
      const gz = tempFile('oracle.jsonl.gz', Buffer.from(gzipSync(Buffer.from(jsonl, 'utf8'))));
      const summary = importCatalog(db, { oracleFile: gz });
      expect(summary.promoted).toBe(true);
      expect(summary.cardCount).toBe(3);
      // The same downloaded bytes re-import as a no-op through the digest.
      const again = importCatalog(db, { oracleFile: gz });
      expect(again.promoted).toBe(false);
      expect(again.versionId).toBe(summary.versionId);
      expect(catalogStatus(db).historyCount).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it('imports the synthetic Scryfall bulk fixtures and promotes one active version', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      const summary = importCatalog(
        db,
        { oracleFile: ORACLE_FIXTURE, printingsFile: PRINTINGS_FIXTURE },
        { importedAt: '2026-12-17T00:00:00.000Z' },
      );
      expect(summary.promoted).toBe(true);
      expect(summary.cardCount).toBeGreaterThan(40);
      expect(summary.printingCount).toBeGreaterThan(30);
      expect(summary.versionId).toMatch(/^catalog:scryfall:[0-9a-f]{16}$/);
      const status = catalogStatus(db);
      expect(status.activeVersion?.id).toBe(summary.versionId);
      expect(status.activeVersion?.kind).toBe('combined');
      expect(status.historyCount).toBe(1);
      expect(catalogCounts(db).cards).toBe(summary.cardCount);
      // A reversible-card printing carries its oracle id only on the faces;
      // the importer derives it and registers the display name as an alias.
      expect(resolveCatalogCard(db, { rawName: 'Sol Ring // Sol Ring' }).oracleId).toBe(
        '0a0a0a0a-0000-4000-8000-000000000005',
      );
      // Token-layout records are excluded (never deck content); colliding
      // display names keep a deterministic winner and are counted.
      expect(summary.ambiguousNameCount).toBe(1);
      expect(catalogCounts(db).cards).toBe(summary.cardCount);
      expect(resolveCatalogCard(db, { rawName: 'Synthetic Amajig' }).oracleId).toBe(
        '0a0a0a0a-0000-4000-8000-000000000070',
      );
      expect(resolveCatalogCard(db, { rawName: 'Synthetic Storm Crow' }).oracleId).toBeNull();
      // A printing of an excluded (token) oracle card is excluded with it.
      expect(summary.outsideContentCount).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it('re-importing the same payload keeps the active version (promoted: false)', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      const first = importCatalog(db, { oracleFile: ORACLE_FIXTURE });
      const second = importCatalog(db, { oracleFile: ORACLE_FIXTURE });
      expect(second.promoted).toBe(false);
      expect(second.versionId).toBe(first.versionId);
      expect(catalogStatus(db).historyCount).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it('a payload with any invalid record aborts before writing; the previous version stays active', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      const first = importCatalog(db, { oracleFile: ORACLE_FIXTURE });
      const bad = tempFile(
        'bad.json',
        JSON.stringify([{ oracle_id: 'not-a-uuid', name: 'Broken', cmc: 0, color_identity: [] }]),
      );
      expect(() => importCatalog(db, { oracleFile: bad })).toThrow(/failed validation/);
      const status = catalogStatus(db);
      expect(status.activeVersion?.id).toBe(first.versionId);
      expect(status.historyCount).toBe(1);
      // Content from the first import still resolves.
      expect(resolveCatalogCard(db, { rawName: 'Sol Ring' }).oracleId).toBe(
        '0a0a0a0a-0000-4000-8000-000000000005',
      );
    } finally {
      sqlite.close();
    }
  });

  it('printings-only import fails closed when an oracle id is unknown to the catalog', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      importCatalog(db, { oracleFile: ORACLE_FIXTURE });
      const unknownPrinting = tempFile(
        'p.json',
        JSON.stringify([
          {
            id: 'c0c0c0c0-0000-4000-8000-000000000001',
            oracle_id: 'ffff0000-0000-4000-8000-000000000001',
            name: 'Ghost',
            set: 'xyz',
            collector_number: '1',
            lang: 'en',
          },
        ]),
      );
      expect(() => importCatalog(db, { printingsFile: unknownPrinting })).toThrow(
        /unknown oracle id/,
      );
      // A valid printings-only update succeeds on top of the existing catalog.
      const knownPrinting = tempFile(
        'p2.json',
        JSON.stringify([
          {
            id: 'c0c0c0c0-0000-4000-8000-000000000002',
            oracle_id: '0a0a0a0a-0000-4000-8000-000000000005',
            name: 'Sol Ring',
            set: 'xln',
            collector_number: '313',
            lang: 'en',
          },
        ]),
      );
      const summary = importCatalog(db, { printingsFile: knownPrinting });
      expect(summary.promoted).toBe(true);
      expect(summary.cardCount).toBe(0); // oracle bulk absent; cards untouched by this payload
      expect(
        resolveCatalogCard(db, { setCode: 'xln', collectorNumber: '313', rawName: 'Sol Ring' })
          .oracleId,
      ).toBe('0a0a0a0a-0000-4000-8000-000000000005');
    } finally {
      sqlite.close();
    }
  });

  it('keeps every same-name oracle and lets commander-legality win the name (Pick Your Poison case)', () => {
    // Regression: a not_legal Mystery Booster playtest twin used to shadow
    // the real card both in the name index and by erasing the real card's
    // printings. Both oracles must keep card rows, the commander-legal one
    // must own the canonical name, and each twin must resolve by its own
    // printing.
    const playtestOracle = 'aaaaaaaa-0000-4000-8000-00000000bbbb';
    const realOracle = 'aaaaaaaa-0000-4000-8000-00000000aaaa';
    const oracleRecords = [
      {
        oracle_id: playtestOracle,
        name: 'Twin Example',
        cmc: 2,
        color_identity: ['B', 'G'],
        type_line: 'Instant',
        layout: 'normal',
        legalities: { commander: 'not_legal' },
        released_at: '2019-11-07',
      },
      {
        oracle_id: realOracle,
        name: 'Twin Example',
        cmc: 2,
        color_identity: ['G'],
        type_line: 'Instant',
        layout: 'normal',
        legalities: { commander: 'legal' },
        released_at: '2024-02-09',
      },
    ];
    const printingRecords = [
      {
        id: 'bbbbbbbb-0000-4000-8000-000000000001',
        oracle_id: playtestOracle,
        name: 'Twin Example',
        set: 'cmb1',
        collector_number: '97',
        lang: 'en',
        layout: 'normal',
      },
      {
        id: 'aaaaaaaa-0000-4000-8000-000000000001',
        oracle_id: realOracle,
        name: 'Twin Example',
        set: 'soa',
        collector_number: '55',
        lang: 'en',
        layout: 'normal',
      },
    ];
    const { db, sqlite } = openDatabase(':memory:');
    try {
      const summary = importCatalog(db, {
        oracleFile: tempFile('o.json', JSON.stringify(oracleRecords)),
        printingsFile: tempFile('p.json', JSON.stringify(printingRecords)),
      });
      expect(summary.promoted).toBe(true);
      expect(summary.cardCount).toBe(2); // both oracles kept
      expect(summary.ambiguousNameCount).toBe(1);
      // The canonical name is owned by the commander-legal card.
      const byName = resolveCatalogCard(db, { rawName: 'Twin Example' });
      expect(byName.oracleId).toBe(realOracle);
      expect(byName.colorIdentity).toEqual(['G']);
      // Each twin stays reachable through its own printing.
      const realPrinting = resolveCatalogCard(db, {
        rawName: 'Twin Example',
        setCode: 'soa',
        collectorNumber: '55',
      });
      expect(realPrinting.oracleId).toBe(realOracle);
      expect(realPrinting.colorIdentity).toEqual(['G']);
      const playtestPrinting = resolveCatalogCard(db, {
        rawName: 'Twin Example',
        setCode: 'cmb1',
        collectorNumber: '97',
      });
      expect(playtestPrinting.oracleId).toBe(playtestOracle);
      expect(playtestPrinting.colorIdentity).toEqual(['B', 'G']);
    } finally {
      sqlite.close();
    }
  });

  it('a malformed JSON file aborts the import with a diagnostic error', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      const broken = tempFile('broken.json', '{"not": "an array"');
      expect(() => importCatalog(db, { oracleFile: broken })).toThrow(/not valid JSON/);
      // A valid JSON object reads as one JSONL record; the record itself then
      // fails card validation.
      const notArray = tempFile('notarray.json', '{"hello": 1}');
      expect(() => importCatalog(db, { oracleFile: notArray })).toThrow(/failed validation/);
      const brokenLine = tempFile('broken-line.jsonl', '{"oracle_id": "x"}\n{"truncated":');
      expect(() => importCatalog(db, { oracleFile: brokenLine })).toThrow(
        /line 2 is not valid JSON/,
      );
      expect(catalogStatus(db).activeVersion).toBeNull();
    } finally {
      sqlite.close();
    }
  });
});

describe('catalog resolution (PLAN.md §8.1 order)', () => {
  it('resolves in order: printing id → set/collector/language → canonical name → face name → alias', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      importCatalog(db, { oracleFile: ORACLE_FIXTURE, printingsFile: PRINTINGS_FIXTURE });

      // 1. Explicit printing id (Sol Ring, C21 310).
      const byPrinting = resolveCatalogCard(db, {
        rawName: 'anything',
        printingId: 'b0b0b0b0-0000-4000-8000-000000000005',
      });
      expect(byPrinting.status).toBe('resolved');
      expect(byPrinting.via).toBe('printing_id');
      expect(byPrinting.name).toBe('Sol Ring');

      // 2. Set + collector (+ language).
      const bySet = resolveCatalogCard(db, {
        rawName: 'whatever',
        setCode: 'mh2',
        collectorNumber: '317',
        language: 'en',
      });
      expect(bySet.via).toBe('set_collector_language');
      expect(bySet.name).toBe('Arcane Signet');

      // 3a. Exact canonical name.
      const byCanonical = resolveCatalogCard(db, { rawName: 'Rhystic Study' });
      expect(byCanonical.via).toBe('canonical_name');
      expect(byCanonical.colorIdentity).toEqual(['U']);
      expect(byCanonical.scryfallGameChanger).toBe(true);
      expect(byCanonical.scryfallGameChangerCategory).toBe('advantage');

      // 3b. Face name of a modal DFC resolves to the whole card.
      const byFace = resolveCatalogCard(db, { rawName: "Emeria's Call" });
      expect(byFace.via).toBe('face_name');
      expect(byFace.name).toBe("Emeria's Call // Emeria, Shattered Skyclaw");
      expect(byFace.faces).toHaveLength(2);
      expect(byFace.faces.some((face) => face.typeLine?.includes('Land'))).toBe(true);

      // 3c. Printing-level alias (renamed Secret Lair printing).
      const byAlias = resolveCatalogCard(db, {
        rawName: 'Shattergang Skyline (Sunny Super Series)',
      });
      expect(byAlias.via).toBe('alias');
      expect(byAlias.name).toBe('Shattergang Skyline');
      expect(byAlias.oracleId).toBe('0a0a0a0a-0000-4000-8000-000000000060');

      // 4. Unresolved with bounded candidates, never a fuzzy auto-match.
      const unresolved = resolveCatalogCard(db, { rawName: 'Not In Catalog' });
      expect(unresolved.status).toBe('unresolved');
      expect(unresolved.oracleId).toBeNull();
      const partial = resolveCatalogCard(db, { rawName: 'Goblin Ch' });
      expect(partial.status).toBe('unresolved');
      expect(partial.candidates.map((c) => c.name)).toContain('Goblin Chainwhirler');
    } finally {
      sqlite.close();
    }
  });

  it('a source oracle id is trusted only when the catalog knows it (D10 input discipline)', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      importCatalog(db, { oracleFile: ORACLE_FIXTURE });
      const known = resolveCatalogCard(db, {
        rawName: 'Sol Ring',
        oracleId: '0a0a0a0a-0000-4000-8000-000000000005',
      });
      expect(known.status).toBe('resolved');
      expect(known.via).toBe('oracle_id');
      const bogus = resolveCatalogCard(db, {
        rawName: 'Sol Ring',
        oracleId: '99999999-9999-4999-8999-999999999999',
      });
      // The stale id falls back to name resolution; a truly unknown card has
      // no name match either and stays unresolved.
      expect(bogus.status).toBe('resolved');
      const unknown = resolveCatalogCard(db, {
        rawName: 'Totally New 2027 Card',
        oracleId: '99999999-9999-4999-8999-999999999999',
      });
      expect(unknown.status).toBe('unresolved');
      expect(unknown.oracleId).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('D08: the renamed Secret Lair printing keeps its alias while resolving canonically', () => {
    const { db, sqlite } = openDatabase(':memory:');
    try {
      importCatalog(db, { oracleFile: ORACLE_FIXTURE, printingsFile: PRINTINGS_FIXTURE });
      const viaCanonical = resolveCatalogCard(db, { rawName: 'Shattergang Skyline' });
      const viaAlias = resolveCatalogCard(db, {
        rawName: 'Shattergang Skyline (Sunny Super Series)',
      });
      expect(viaCanonical.oracleId).toBe(viaAlias.oracleId);
      expect(viaAlias.name).toBe('Shattergang Skyline'); // canonical identity returned
      expect(viaAlias.via).toBe('alias'); // provenance recorded, alias preserved
    } finally {
      sqlite.close();
    }
  });
});
