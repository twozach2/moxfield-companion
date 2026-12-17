import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import {
  scryfallOracleCardSchema,
  scryfallPrintingSchema,
  type ScryfallCardFace,
  type ScryfallOracleCard,
  type ScryfallPrinting,
} from '@moxfield-companion/contracts';
import { nameKey } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import { catalogCards, catalogNames, catalogPrintings, catalogVersions } from '../schema.js';

/**
 * Catalog import (PLAN.md §8.1): read Scryfall bulk files, validate every
 * record, then atomically promote one catalog version inside a single
 * transaction. A failed validation aborts before any write, leaving the
 * previous active version intact.
 */
export type CatalogBulkKind = 'oracle' | 'printings';

export interface CatalogImportInputs {
  oracleFile?: string;
  printingsFile?: string;
}

export interface CatalogImportSummary {
  versionId: string;
  source: string;
  digest: string;
  cardCount: number;
  nameCount: number;
  printingCount: number;
  /** False when this exact version was already active (no rewrite). */
  promoted: boolean;
}

interface ParsedBulk<T> {
  records: T[];
  digest: string;
  count: number;
}

/** Read a Scryfall bulk JSON file, hash it, and validate every record. */
function parseBulkFile<T>(
  filePath: string,
  parseRecord: (value: unknown) => ParseResult<T>,
  label: string,
): ParsedBulk<T> {
  const bytes = fs.readFileSync(filePath);
  const digest = createHash('sha256').update(bytes).digest('hex');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (cause) {
    throw new Error(`${label} bulk file is not valid JSON: ${(cause as Error).message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${label} bulk file must contain a non-empty JSON array`);
  }
  const records: T[] = [];
  const problems: string[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const result = parseRecord(parsed[i]);
    if (result.ok) {
      records.push(result.value);
    } else {
      problems.push(`record ${i}: ${result.error}`);
      if (problems.length >= 5) break;
    }
  }
  if (problems.length > 0) {
    throw new Error(`${label} bulk file failed validation (${problems.join('; ')})`);
  }
  return { records, digest, count: records.length };
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

interface SafeParser<T> {
  safeParse(
    value: unknown,
  ): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } };
}

function safeParse<T>(parser: SafeParser<T>, value: unknown): ParseResult<T> {
  const result = parser.safeParse(value);
  if (result.success) {
    return { ok: true, value: result.data };
  }
  return {
    ok: false,
    error: result.error?.issues.map((i) => i.message).join(', ') ?? 'invalid record',
  };
}

interface PreparedCard {
  oracleId: string;
  name: string;
  nameKey: string;
  manaValue: string | null;
  colorIdentityJson: string;
  typeLine: string | null;
  layout: string | null;
  oracleText: string | null;
  facesJson: string;
  commanderLegality: string | null;
  scryfallGameChanger: boolean | null;
  scryfallGameChangerCategory: string | null;
  releasedAt: string | null;
}

interface PreparedName {
  nameKey: string;
  oracleId: string;
  kind: 'canonical' | 'face' | 'alias';
  printingId: string | null;
}

interface PreparedPrinting {
  id: string;
  oracleId: string;
  name: string;
  nameKey: string;
  setCode: string;
  collectorNumber: string;
  language: string;
  releasedAt: string | null;
  digital: boolean;
}

interface PreparedCatalog {
  cards: PreparedCard[];
  names: PreparedName[];
  printings: PreparedPrinting[];
  digest: string;
}

function faceRecords(card: ScryfallOracleCard): ScryfallCardFace[] {
  return card.card_faces ?? [];
}

function prepareOracleCards(records: ScryfallOracleCard[]): {
  cards: PreparedCard[];
  names: PreparedName[];
} {
  const cards: PreparedCard[] = [];
  const names = new Map<string, PreparedName>();
  for (const card of records) {
    const key = nameKey(card.name);
    const canonical: PreparedName = {
      nameKey: key,
      oracleId: card.oracle_id,
      kind: 'canonical',
      printingId: null,
    };
    if (!names.has(key)) names.set(key, canonical);
    for (const face of faceRecords(card)) {
      const faceKey = nameKey(face.name);
      if (faceKey === key || names.has(faceKey)) continue;
      names.set(faceKey, {
        nameKey: faceKey,
        oracleId: card.oracle_id,
        kind: 'face',
        printingId: null,
      });
    }
    const faces = faceRecords(card).map((face) => ({
      name: face.name,
      oracleId: face.oracle_id ?? null,
      colorIdentity: face.color_identity ?? null,
      typeLine: face.type_line ?? null,
    }));
    cards.push({
      oracleId: card.oracle_id,
      name: card.name,
      nameKey: key,
      manaValue: card.cmc === null || card.cmc === undefined ? null : String(card.cmc),
      colorIdentityJson: JSON.stringify(card.color_identity),
      typeLine: card.type_line ?? null,
      layout: card.layout ?? null,
      oracleText: card.oracle_text ?? null,
      facesJson: JSON.stringify(faces),
      commanderLegality: card.legalities?.commander ?? null,
      scryfallGameChanger: card.game_changer ?? null,
      scryfallGameChangerCategory: card.game_changer_category ?? null,
      releasedAt: card.released_at ?? null,
    });
  }
  return { cards, names: [...names.values()] };
}

function preparePrintings(
  records: ScryfallPrinting[],
  knownNames: Map<string, PreparedName>,
): PreparedPrinting[] {
  const printings: PreparedPrinting[] = [];
  for (const printing of records) {
    const key = nameKey(printing.name);
    printings.push({
      id: printing.id,
      oracleId: printing.oracle_id,
      name: printing.name,
      nameKey: key,
      setCode: printing.set,
      collectorNumber: printing.collector_number,
      language: printing.lang,
      releasedAt: printing.released_at ?? null,
      digital: printing.digital ?? false,
    });
    if (!knownNames.has(key)) {
      knownNames.set(key, {
        nameKey: key,
        oracleId: printing.oracle_id,
        kind: 'alias',
        printingId: printing.id,
      });
    }
  }
  return printings;
}

function insertBatched<T>(rows: T[], size: number, insert: (batch: T[]) => void): void {
  for (let i = 0; i < rows.length; i += size) {
    insert(rows.slice(i, i + size));
  }
}

/** Deterministic version id over the combined payload digest. */
function versionIdFor(source: string, digest: string): string {
  return `catalog:${source}:${digest.slice(0, 16)}`;
}

/**
 * Import and promote a catalog version from validated Scryfall bulk files.
 * Both files are optional, but at least one must be provided. The whole
 * content replacement plus the version bookkeeping runs in one transaction.
 */
export function importCatalog(
  db: DbExecutor,
  inputs: CatalogImportInputs,
  options: { source?: string; importedAt?: string } = {},
): CatalogImportSummary {
  const source = options.source ?? 'scryfall';
  if (!inputs.oracleFile && !inputs.printingsFile) {
    throw new Error('catalog import requires an oracle bulk file, a printings bulk file, or both');
  }
  const prepared: PreparedCatalog = { cards: [], names: [], printings: [], digest: '' };
  const digests: string[] = [];
  if (inputs.oracleFile) {
    const parsed = parseBulkFile(
      inputs.oracleFile,
      (value) => safeParse(scryfallOracleCardSchema, value),
      'oracle cards',
    );
    digests.push(`oracle:${parsed.digest}`);
    const { cards, names } = prepareOracleCards(parsed.records);
    prepared.cards = cards;
    const nameMap = new Map(names.map((n) => [n.nameKey, n]));
    prepared.names = names;
    if (inputs.printingsFile) {
      const printings = parseBulkFile(
        inputs.printingsFile,
        (value) => safeParse(scryfallPrintingSchema, value),
        'printings',
      );
      digests.push(`printings:${printings.digest}`);
      prepared.printings = preparePrintings(printings.records, nameMap);
      prepared.names = [...nameMap.values()];
    }
  } else if (inputs.printingsFile) {
    // Printings reference oracle cards; a printings-only import can only
    // succeed on top of an existing catalog. Validate against it below.
    const printings = parseBulkFile(
      inputs.printingsFile,
      (value) => safeParse(scryfallPrintingSchema, value),
      'printings',
    );
    digests.push(`printings:${printings.digest}`);
    const known = new Map<string, PreparedName>();
    for (const row of db.select().from(catalogNames).all()) {
      known.set(row.nameKey, {
        nameKey: row.nameKey,
        oracleId: row.oracleId,
        kind: row.kind as PreparedName['kind'],
        printingId: row.printingId,
      });
    }
    const cardExists = new Set(
      db
        .select({ oracleId: catalogCards.oracleId })
        .from(catalogCards)
        .all()
        .map((c) => c.oracleId),
    );
    for (const printing of printings.records) {
      if (!cardExists.has(printing.oracle_id)) {
        throw new Error(
          `printings bulk file references unknown oracle id ${printing.oracle_id}; import the oracle cards bulk first`,
        );
      }
    }
    prepared.printings = preparePrintings(printings.records, known);
    prepared.names = [...known.values()];
  }
  const digest = createHash('sha256').update(digests.join('\n')).digest('hex');
  const versionId = versionIdFor(source, digest);

  const active = db
    .select()
    .from(catalogVersions)
    .where(eq(catalogVersions.status, 'active'))
    .all();
  const current = active[0];
  if (current && current.id === versionId) {
    return {
      versionId,
      source,
      digest,
      cardCount: current.cardCount,
      nameCount: current.nameCount,
      printingCount: current.printingCount,
      promoted: false,
    };
  }

  const importedAt = options.importedAt ?? new Date().toISOString();
  const nameCount = prepared.names.length;
  const cardCount = prepared.cards.length;
  const printingCount = prepared.printings.length;
  const fullImport = prepared.cards.length > 0;

  const kind: 'oracle' | 'printings' | 'combined' = inputs.oracleFile
    ? inputs.printingsFile
      ? 'combined'
      : 'oracle'
    : 'printings';

  db.transaction(() => {
    if (fullImport) {
      // Oracle-bearing import: replace the whole content set atomically.
      db.delete(catalogNames).run();
      db.delete(catalogPrintings).run();
      db.delete(catalogCards).run();
      insertBatched(prepared.cards, 500, (batch) => db.insert(catalogCards).values(batch).run());
      insertBatched(prepared.names, 1000, (batch) => db.insert(catalogNames).values(batch).run());
      insertBatched(prepared.printings, 1000, (batch) =>
        db.insert(catalogPrintings).values(batch).run(),
      );
    } else {
      // Printings-only import: oracle cards and their name index stay in
      // place; only the printings table and alias rows are replaced.
      db.delete(catalogNames).where(eq(catalogNames.kind, 'alias')).run();
      db.delete(catalogPrintings).run();
      insertBatched(prepared.printings, 1000, (batch) =>
        db.insert(catalogPrintings).values(batch).run(),
      );
      const aliases = prepared.names.filter((name) => name.kind === 'alias');
      insertBatched(aliases, 1000, (batch) => db.insert(catalogNames).values(batch).run());
    }
    for (const row of active) {
      db.update(catalogVersions)
        .set({ status: 'superseded' })
        .where(eq(catalogVersions.id, row.id))
        .run();
    }
    db.insert(catalogVersions)
      .values({
        id: versionId,
        source,
        kind,
        digest,
        cardCount,
        nameCount,
        printingCount,
        status: 'active',
        importedAt,
      })
      .run();
  });
  return { versionId, source, digest, cardCount, nameCount, printingCount, promoted: true };
}

export interface CatalogStatusSummary {
  activeVersion: {
    id: string;
    source: string;
    kind: string;
    digest: string;
    cardCount: number;
    nameCount: number;
    printingCount: number;
    importedAt: string;
  } | null;
  historyCount: number;
}

export function catalogStatus(db: DbExecutor): CatalogStatusSummary {
  const active = db
    .select()
    .from(catalogVersions)
    .where(eq(catalogVersions.status, 'active'))
    .all();
  const history = db.select({ id: catalogVersions.id }).from(catalogVersions).all();
  const row = active[0];
  return {
    activeVersion: row
      ? {
          id: row.id,
          source: row.source,
          kind: row.kind,
          digest: row.digest,
          cardCount: row.cardCount,
          nameCount: row.nameCount,
          printingCount: row.printingCount,
          importedAt: row.importedAt,
        }
      : null,
    historyCount: history.length,
  };
}

export function findCatalogVersion(
  db: DbExecutor,
  id: string,
): { id: string; status: string } | undefined {
  return db
    .select({ id: catalogVersions.id, status: catalogVersions.status })
    .from(catalogVersions)
    .where(and(eq(catalogVersions.id, id), eq(catalogVersions.status, 'active')))
    .get();
}
