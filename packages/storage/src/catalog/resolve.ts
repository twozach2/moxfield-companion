import { and, eq, inArray, like, sql } from 'drizzle-orm';
import type { ColorLetter } from '@moxfield-companion/contracts';
import { nameKey } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import { catalogCards, catalogNames, catalogPrintings } from '../schema.js';

/**
 * Catalog resolution (PLAN.md §8.1). Order: explicit Scryfall printing ID →
 * verified set/collector/language match → exact canonical name or curated
 * alias → unresolved with candidates. There is no automatic fuzzy match: an
 * ambiguous or missing identity stays unresolved and is reported, never
 * guessed.
 */
export type ResolutionVia =
  'oracle_id' | 'printing_id' | 'set_collector_language' | 'canonical_name' | 'face_name' | 'alias';

export interface CatalogFace {
  name: string;
  oracleId: string | null;
  colorIdentity: ColorLetter[] | null;
  typeLine: string | null;
}

export interface ResolvedCatalogCard {
  status: 'resolved' | 'ambiguous' | 'unresolved';
  via: ResolutionVia | null;
  oracleId: string | null;
  name: string | null;
  manaValue: number | null;
  colorIdentity: ColorLetter[] | null;
  typeLine: string | null;
  layout: string | null;
  oracleText: string | null;
  faces: CatalogFace[];
  commanderLegality: string | null;
  scryfallGameChanger: boolean | null;
  scryfallGameChangerCategory: string | null;
  printingId: string | null;
  /** For ambiguous results: the identities the input could refer to. */
  candidates: CatalogCandidate[];
  /** Normalized name the match was made on, when name-based. */
  matchedNameKey: string | null;
}

export interface CatalogCandidate {
  oracleId: string;
  name: string;
}

export interface ResolveCardRequest {
  rawName: string;
  /** Source-provided oracle id; trusted only if the catalog contains it. */
  oracleId?: string | null;
  printingId?: string | null;
  setCode?: string | null;
  collectorNumber?: string | null;
  language?: string | null;
  /** Bound candidate suggestions for unresolved inputs (default 5). */
  candidateLimit?: number;
}

interface CardRow {
  oracleId: string;
  name: string;
  manaValue: string | null;
  colorIdentityJson: string;
  typeLine: string | null;
  layout: string | null;
  oracleText: string | null;
  facesJson: string;
  commanderLegality: string | null;
  scryfallGameChanger: boolean | null;
  scryfallGameChangerCategory: string | null;
}

function cardFromRow(
  row: CardRow,
  via: ResolutionVia,
  printingId: string | null,
): ResolvedCatalogCard {
  let faces: CatalogFace[] = [];
  try {
    faces = JSON.parse(row.facesJson) as CatalogFace[];
  } catch {
    faces = [];
  }
  let colorIdentity: ColorLetter[] = [];
  try {
    colorIdentity = JSON.parse(row.colorIdentityJson) as ColorLetter[];
  } catch {
    colorIdentity = [];
  }
  return {
    status: 'resolved',
    via,
    oracleId: row.oracleId,
    name: row.name,
    manaValue: row.manaValue === null ? null : Number(row.manaValue),
    colorIdentity,
    typeLine: row.typeLine,
    layout: row.layout,
    oracleText: row.oracleText,
    faces,
    commanderLegality: row.commanderLegality,
    scryfallGameChanger: row.scryfallGameChanger,
    scryfallGameChangerCategory: row.scryfallGameChangerCategory,
    printingId,
    candidates: [],
    matchedNameKey: null,
  };
}

const unresolvedCard: ResolvedCatalogCard = {
  status: 'unresolved',
  via: null,
  oracleId: null,
  name: null,
  manaValue: null,
  colorIdentity: null,
  typeLine: null,
  layout: null,
  oracleText: null,
  faces: [],
  commanderLegality: null,
  scryfallGameChanger: null,
  scryfallGameChangerCategory: null,
  printingId: null,
  candidates: [],
  matchedNameKey: null,
};

function unresolvedWith(db: DbExecutor, key: string, candidateLimit: number): ResolvedCatalogCard {
  const rows = db
    .select({ oracleId: catalogNames.oracleId })
    .from(catalogNames)
    .where(like(catalogNames.nameKey, `${key}%`))
    .orderBy(catalogNames.nameKey)
    .limit(Math.max(0, candidateLimit))
    .all();
  const oracleIds = [...new Set(rows.map((r) => r.oracleId))];
  if (oracleIds.length === 0) return { ...unresolvedCard, matchedNameKey: key };
  const cards = db
    .select({ oracleId: catalogCards.oracleId, name: catalogCards.name })
    .from(catalogCards)
    .where(inArray(catalogCards.oracleId, oracleIds))
    .all()
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { ...unresolvedCard, candidates: cards, matchedNameKey: key };
}

function cardByOracleId(db: DbExecutor, oracleId: string): CardRow | undefined {
  return db
    .select({
      oracleId: catalogCards.oracleId,
      name: catalogCards.name,
      manaValue: catalogCards.manaValue,
      colorIdentityJson: catalogCards.colorIdentityJson,
      typeLine: catalogCards.typeLine,
      layout: catalogCards.layout,
      oracleText: catalogCards.oracleText,
      facesJson: catalogCards.facesJson,
      commanderLegality: catalogCards.commanderLegality,
      scryfallGameChanger: catalogCards.scryfallGameChanger,
      scryfallGameChangerCategory: catalogCards.scryfallGameChangerCategory,
    })
    .from(catalogCards)
    .where(eq(catalogCards.oracleId, oracleId))
    .get();
}

/** Resolve one deck card slot against the active catalog. */
export function resolveCatalogCard(
  db: DbExecutor,
  request: ResolveCardRequest,
): ResolvedCatalogCard {
  const candidateLimit = request.candidateLimit ?? 5;

  // 0. A source-provided oracle id is trusted only when the catalog knows it;
  // otherwise the slot stays unresolved (D10) rather than guessed.
  if (request.oracleId) {
    const card = cardByOracleId(db, request.oracleId);
    if (card) return cardFromRow(card, 'oracle_id', null);
  }

  // 1. Explicit printing ID.
  if (request.printingId) {
    const printing = db
      .select({ oracleId: catalogPrintings.oracleId, id: catalogPrintings.id })
      .from(catalogPrintings)
      .where(eq(catalogPrintings.id, request.printingId))
      .get();
    if (printing) {
      const card = cardByOracleId(db, printing.oracleId);
      if (card) return cardFromRow(card, 'printing_id', printing.id);
    }
  }

  // 2. Verified set/collector/language match.
  if (request.setCode && request.collectorNumber) {
    const conditions = [
      and(
        eq(catalogPrintings.setCode, request.setCode),
        eq(catalogPrintings.collectorNumber, request.collectorNumber),
      ),
    ];
    if (request.language) {
      conditions.push(eq(catalogPrintings.language, request.language));
    }
    const rows = db
      .select({ oracleId: catalogPrintings.oracleId, id: catalogPrintings.id })
      .from(catalogPrintings)
      .where(and(...conditions))
      .all();
    const distinctOracleIds = [...new Set(rows.map((r) => r.oracleId))];
    const firstRow = rows[0];
    const soleOracleId = distinctOracleIds.length === 1 ? distinctOracleIds[0] : undefined;
    if (soleOracleId && firstRow) {
      const card = cardByOracleId(db, soleOracleId);
      if (card) return cardFromRow(card, 'set_collector_language', firstRow.id);
    }
    if (distinctOracleIds.length > 1) {
      const candidates = db
        .select({ oracleId: catalogCards.oracleId, name: catalogCards.name })
        .from(catalogCards)
        .where(inArray(catalogCards.oracleId, distinctOracleIds))
        .all()
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return { ...unresolvedCard, status: 'ambiguous', candidates };
    }
  }

  // 3. Exact canonical name, then face name, then printing alias.
  const key = nameKey(request.rawName);
  const nameRows = db
    .select({ oracleId: catalogNames.oracleId, kind: catalogNames.kind })
    .from(catalogNames)
    .where(eq(catalogNames.nameKey, key))
    .all();
  const canonical = nameRows.find((r) => r.kind === 'canonical');
  const face = nameRows.find((r) => r.kind === 'face');
  const preferred = canonical ?? face ?? nameRows[0];
  if (preferred) {
    const card = cardByOracleId(db, preferred.oracleId);
    if (card) {
      const via: ResolutionVia =
        preferred.kind === 'canonical'
          ? 'canonical_name'
          : preferred.kind === 'face'
            ? 'face_name'
            : 'alias';
      const resolved = cardFromRow(card, via, null);
      resolved.matchedNameKey = key;
      return resolved;
    }
  }

  // 4. Unresolved, with bounded candidate suggestions (never auto-fuzzy).
  return unresolvedWith(db, key, candidateLimit);
}

export interface DeckSlotRef {
  board: string;
  quantity: number;
  rawName: string;
  /** Source-provided oracle id, trusted only when the catalog knows it. */
  oracleId?: string | null;
  printingId?: string | null;
  setCode?: string | null;
  collectorNumber?: string | null;
  language?: string | null;
}

/** Resolve a batch of deck slots; preserves input order. */
export function resolveCatalogSlots(
  db: DbExecutor,
  slots: readonly DeckSlotRef[],
): ResolvedCatalogCard[] {
  return slots.map((slot) =>
    resolveCatalogCard(db, {
      rawName: slot.rawName,
      oracleId: slot.oracleId ?? null,
      printingId: slot.printingId ?? null,
      setCode: slot.setCode ?? null,
      collectorNumber: slot.collectorNumber ?? null,
      language: slot.language ?? null,
    }),
  );
}

/** Catalog coverage counts used by doctor/audit diagnostics. */
export function catalogCounts(db: DbExecutor): {
  cards: number;
  names: number;
  printings: number;
} {
  const cards = db
    .select({ n: sql<number>`count(*)` })
    .from(catalogCards)
    .get();
  const names = db
    .select({ n: sql<number>`count(*)` })
    .from(catalogNames)
    .get();
  const printings = db
    .select({ n: sql<number>`count(*)` })
    .from(catalogPrintings)
    .get();
  return { cards: cards?.n ?? 0, names: names?.n ?? 0, printings: printings?.n ?? 0 };
}

export function catalogCardByOracleId(
  db: DbExecutor,
  oracleId: string,
): ResolvedCatalogCard | undefined {
  const row = cardByOracleId(db, oracleId);
  return row ? cardFromRow(row, 'oracle_id', null) : undefined;
}
