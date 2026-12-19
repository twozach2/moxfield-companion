import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { and, eq } from 'drizzle-orm';
import {
  scryfallOracleCardSchema,
  scryfallPrintingSchema,
  type ScryfallCardFace,
  type ScryfallOracleCard,
  type ScryfallPrinting,
} from '@moxfield-companion/contracts';
import { compareStrings, nameKey } from '@moxfield-companion/domain';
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
  /** Distinct display names claimed by more than one oracle card. */
  ambiguousNameCount: number;
  /** Printings of cards excluded as non-deck-content (e.g. tokens). */
  outsideContentCount: number;
  /** False when this exact version was already active (no rewrite). */
  promoted: boolean;
}

/**
 * Layouts that never appear in a deck's card boards (PLAN.md: token boards
 * are not deck content). Their records also collide with real cards' names
 * — a Storm Crow token shares its name with the Storm Crow card — so they
 * are excluded from the catalog entirely (observed in the 2026-12-17 bulk
 * distribution).
 */
const NON_DECK_LAYOUTS = new Set([
  'token',
  'double_faced_token',
  'emblem',
  'art_series',
  'scheme',
  'planar',
  'vanguard',
  'augment',
  'host',
]);

function isDeckContentLayout(layout: string | null | undefined): boolean {
  return layout === null || layout === undefined || !NON_DECK_LAYOUTS.has(layout);
}

interface ParsedBulk<T> {
  records: T[];
  digest: string;
  count: number;
}

/** Read a Scryfall bulk file, hash it, and validate every record. */
function parseBulkFile<T>(
  filePath: string,
  parseRecord: (value: unknown) => ParseResult<T>,
  label: string,
): ParsedBulk<T> {
  const bytes = fs.readFileSync(filePath);
  // The digest identifies the exact downloaded file, compressed or not.
  const digest = createHash('sha256').update(bytes).digest('hex');
  // Scryfall distributes bulk data as gzipped JSONL (one record per line,
  // observed 2026-12-17); legacy JSON arrays remain supported for fixtures.
  // The decompressed printings file exceeds V8's maximum string length, so
  // JSONL content stays a Buffer and lines are parsed individually.
  let content: Buffer;
  try {
    content = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
  } catch (cause) {
    throw new Error(`${label} bulk file could not be read: ${(cause as Error).message}`);
  }
  const recordsRaw: Array<{ line: number; value: unknown }> = [];
  const firstByte = content[0];
  if (firstByte === 0x5b /* '[' */) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content.toString('utf8'));
    } catch (cause) {
      throw new Error(`${label} bulk file is not valid JSON: ${(cause as Error).message}`);
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error(`${label} bulk file must contain a non-empty JSON array`);
    }
    recordsRaw.push(...(parsed as unknown[]).map((value, index) => ({ line: index, value })));
  } else if (firstByte === 0x7b /* '{' */) {
    let lineStart = 0;
    let lineNumber = 0;
    while (lineStart < content.length) {
      const newline = content.indexOf(10, lineStart);
      const lineEnd = newline === -1 ? content.length : newline;
      const line = content.subarray(lineStart, lineEnd).toString('utf8').trim();
      lineStart = newline === -1 ? content.length : newline + 1;
      lineNumber += 1;
      if (line === '') {
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch (cause) {
        throw new Error(
          `${label} bulk file line ${lineNumber} is not valid JSON: ${(cause as Error).message}`,
        );
      }
      recordsRaw.push({ line: lineNumber - 1, value });
    }
    if (recordsRaw.length === 0) {
      throw new Error(`${label} bulk file must contain at least one record`);
    }
  } else {
    throw new Error(`${label} bulk file is neither a JSON array nor JSONL`);
  }
  const records: T[] = [];
  const problems: string[] = [];
  for (const { line, value } of recordsRaw) {
    const result = parseRecord(value);
    if (result.ok) {
      records.push(result.value);
    } else {
      problems.push(`record ${line}: ${result.error}`);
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
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
}

function safeParse<T>(parser: SafeParser<T>, value: unknown): ParseResult<T> {
  const result = parser.safeParse(value);
  if (result.success) {
    return { ok: true, value: result.data };
  }
  return {
    ok: false,
    error:
      result.error?.issues
        .map((issue) =>
          issue.path.length > 0
            ? `${issue.path.map(String).join('.')}: ${issue.message}`
            : issue.message,
        )
        .join(', ') ?? 'invalid record',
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

function earlierRelease(a: ScryfallOracleCard, b: ScryfallOracleCard): boolean {
  const aReleased = a.released_at ?? '9999-99-99';
  const bReleased = b.released_at ?? '9999-99-99';
  if (aReleased !== bReleased) {
    return aReleased < bReleased;
  }
  return compareStrings(a.oracle_id, b.oracle_id) < 0;
}

function prepareOracleCards(records: ScryfallOracleCard[]): {
  cards: PreparedCard[];
  names: PreparedName[];
  ambiguousNameCount: number;
} {
  // Group by display name first: distinct oracle cards can share a name
  // (Mystery Booster playtest cards such as Everythingamajig ship six
  // different oracle ids under one name). Every oracle keeps its own card
  // row so printing-id and set/collector resolution reach the real card;
  // the canonical NAME index keeps a deterministic winner per name — a
  // commander-legal oracle beats a not_legal playtest twin, then earlier
  // release, then lower oracle id in code-unit order. Ambiguity is
  // reported, not silently resolved.
  const byKey = new Map<string, ScryfallOracleCard[]>();
  for (const card of records) {
    const key = nameKey(card.name);
    const bucket = byKey.get(key);
    if (bucket === undefined) {
      byKey.set(key, [card]);
    } else {
      bucket.push(card);
    }
  }
  const cards: PreparedCard[] = [];
  const names = new Map<string, PreparedName>();
  let ambiguousNameCount = 0;
  for (const [key, bucket] of byKey) {
    let winner = bucket[0]!;
    for (const challenger of bucket.slice(1)) {
      if (canonicalBeats(challenger, winner)) {
        winner = challenger;
      }
    }
    if (bucket.length > 1) {
      ambiguousNameCount += 1;
    }
    const canonical: PreparedName = {
      nameKey: key,
      oracleId: winner.oracle_id,
      kind: 'canonical',
      printingId: null,
    };
    if (!names.has(key)) names.set(key, canonical);
    for (const face of faceRecords(winner)) {
      const faceKey = nameKey(face.name);
      if (faceKey === key || names.has(faceKey)) continue;
      names.set(faceKey, {
        nameKey: faceKey,
        oracleId: winner.oracle_id,
        kind: 'face',
        printingId: null,
      });
    }
    for (const card of bucket) {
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
  }
  return { cards, names: [...names.values()], ambiguousNameCount };
}

/**
 * Canonical-name tiebreak for distinct oracle ids sharing one name: the
 * oracle that is actually legal in Commander represents the name (a
 * `not_legal` playtest twin must not shadow the real card), then earlier
 * release, then lower oracle id for full determinism.
 */
function canonicalBeats(challenger: ScryfallOracleCard, winner: ScryfallOracleCard): boolean {
  const challengerLegal = (challenger.legalities?.commander ?? 'not_legal') !== 'not_legal';
  const winnerLegal = (winner.legalities?.commander ?? 'not_legal') !== 'not_legal';
  if (challengerLegal !== winnerLegal) {
    return challengerLegal;
  }
  return earlierRelease(challenger, winner);
}

function preparePrintings(
  records: ScryfallPrinting[],
  knownNames: Map<string, PreparedName>,
  allowedOracleIds: Set<string> | null,
): { printings: PreparedPrinting[]; outsideContentCount: number } {
  const printings: PreparedPrinting[] = [];
  const problems: string[] = [];
  let outsideContentCount = 0;
  for (const printing of records) {
    // Reversible-card printings carry their oracle id only on the card faces
    // (observed 2026-12-17); both faces of such a card share the same id.
    const oracleId = printing.oracle_id ?? printing.card_faces?.[0]?.oracle_id ?? null;
    if (oracleId === null) {
      problems.push(
        `printing ${printing.id} (${printing.name}) has no oracle id at the top level or on its first face`,
      );
      if (problems.length >= 5) break;
      continue;
    }
    // In a combined import the oracle side defines the content universe: a
    // printing whose oracle card was excluded (tokens and friends) is
    // excluded with it — e.g. the reversible Secret Lair token printings.
    if (allowedOracleIds !== null && !allowedOracleIds.has(oracleId)) {
      outsideContentCount += 1;
      continue;
    }
    const key = nameKey(printing.name);
    printings.push({
      id: printing.id,
      oracleId,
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
        oracleId,
        kind: 'alias',
        printingId: printing.id,
      });
    }
  }
  if (problems.length > 0) {
    throw new Error(`printings bulk records failed preparation (${problems.join('; ')})`);
  }
  return { printings, outsideContentCount };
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
  let ambiguousNameCount = 0;
  let outsideContentCount = 0;
  if (inputs.oracleFile) {
    const parsed = parseBulkFile(
      inputs.oracleFile,
      (value) => safeParse(scryfallOracleCardSchema, value),
      'oracle cards',
    );
    digests.push(`oracle:${parsed.digest}`);
    const deckRecords = parsed.records.filter((record) => isDeckContentLayout(record.layout));
    const { cards, names, ambiguousNameCount: ambiguous } = prepareOracleCards(deckRecords);
    ambiguousNameCount = ambiguous;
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
      const deckPrintingRecords = printings.records.filter((record) =>
        isDeckContentLayout(record.layout),
      );
      const oracleUniverse = new Set(cards.map((card) => card.oracleId));
      const preparedPrintings = preparePrintings(deckPrintingRecords, nameMap, oracleUniverse);
      prepared.printings = preparedPrintings.printings;
      outsideContentCount = preparedPrintings.outsideContentCount;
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
    const preparedPrintings = preparePrintings(
      printings.records.filter((record) => isDeckContentLayout(record.layout)),
      known,
      null,
    );
    prepared.printings = preparedPrintings.printings;
    outsideContentCount = preparedPrintings.outsideContentCount;
    prepared.names = [...known.values()];
    for (const printing of prepared.printings) {
      if (!cardExists.has(printing.oracleId)) {
        throw new Error(
          `printings bulk file references unknown oracle id ${printing.oracleId}; import the oracle cards bulk first`,
        );
      }
    }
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
      ambiguousNameCount,
      outsideContentCount,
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
  return {
    versionId,
    source,
    digest,
    cardCount,
    nameCount,
    printingCount,
    ambiguousNameCount,
    outsideContentCount,
    promoted: true,
  };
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
