import type { DeckReadinessRecord, ReadinessCandidateRecord } from '@moxfield-companion/contracts';
import { invalidInput, matchComboRecipes, notFound } from '@moxfield-companion/domain';
import {
  buildDeckSurface,
  candidateComboVariantIds,
  comboDatasetStatus,
  getRevisionCards,
  joinReadinessCandidates,
  listDecks,
  loadReadinessCandidates,
  resolveCatalogSlots,
  type DatabaseHandle,
  type DeckRow,
  type ResolvedCatalogCard,
} from '@moxfield-companion/storage';
import { resolveDeckRow } from '@moxfield-companion/sync';
import { resolveReadinessRevision } from '@moxfield-companion/simulation';

/**
 * Shared read-only deck-candidate pipeline for the readiness and proposals
 * services: exact-revision resolution, active-dataset identity, rich
 * candidate matching and the resolved deck slots (with catalog color
 * identities) that zone-aware consumers need. Opens no database itself and
 * mutates nothing.
 */

/** One resolved (or unresolved) revision slot with its catalog facts. */
interface InventorySlot {
  board: string;
  quantity: number;
  /** Catalog-resolved canonical name when the slot resolved; otherwise the
   * revision's canonical (or raw) display name. Role binding consumes this
   * resolved identity, never the raw alias display. */
  canonicalName: string;
  /** Raw import display name, retained separately from resolution. */
  rawName: string;
  oracleId: string | null;
  colorIdentity: readonly string[];
}

export interface DeckCandidateInventory {
  revisionId: string | null;
  functionalHash: string | null;
  dataset: DeckReadinessRecord['dataset'];
  /** Full matched candidate inventory (every state, never pre-filtered). */
  candidates: ReadinessCandidateRecord[];
  /** Canonical mainboard card names (pod-condition inputs). */
  mainboardCardNames: string[];
  /** Revision slots in canonical order with catalog resolution facts. */
  slots: InventorySlot[];
}

/** One deck selection: the resolved deck row plus an optional exact revision. */
export interface ReadinessDeckSelection {
  deck: DeckRow;
  /** Explicit `--revision` (single-deck scope only); null selects current. */
  requestedRevisionId: string | null;
}

export function loadDeckCandidateInventory(
  handle: DatabaseHandle,
  deck: DeckRow,
  requestedRevisionId: string | null,
): DeckCandidateInventory {
  const revision = resolveReadinessRevision(handle.db, deck, requestedRevisionId);
  const datasetRow = comboDatasetStatus(handle.db).activeDataset;
  const dataset =
    datasetRow === null
      ? null
      : {
          datasetId: datasetRow.id,
          source: datasetRow.source,
          version: datasetRow.version,
          digest: datasetRow.digest,
          variantCount: datasetRow.variantCount,
        };
  if (revision.revisionId === null) {
    return {
      revisionId: null,
      functionalHash: null,
      dataset,
      candidates: [],
      mainboardCardNames: [],
      slots: [],
    };
  }
  const cards = getRevisionCards(handle.db, revision.revisionId);
  const resolved: ResolvedCatalogCard[] = resolveCatalogSlots(
    handle.db,
    cards.map((row) => ({
      board: row.board,
      quantity: row.quantity,
      rawName: row.rawName,
      oracleId: row.oracleId,
      printingId: row.printingId,
      setCode: row.setCode,
      collectorNumber: row.collectorNumber,
      language: row.language,
    })),
  );
  const surface = buildDeckSurface(cards, resolved);
  const candidateIds = candidateComboVariantIds(handle.db, [...surface.snapshot.cards.keys()]);
  const projections = loadReadinessCandidates(handle.db, candidateIds);
  const matches = matchComboRecipes(
    projections.map((projection) => projection.recipe),
    surface.snapshot,
  );
  return {
    revisionId: revision.revisionId,
    functionalHash: revision.functionalHash,
    dataset,
    candidates: joinReadinessCandidates(projections, matches),
    mainboardCardNames: cards
      .filter((row) => row.board === 'mainboard')
      .map((row) => row.canonicalName ?? row.rawName),
    slots: cards.map((row, index) => {
      const catalog = resolved[index];
      // Query-time catalog resolution is the shared identity source: a slot
      // resolved from a recognized alias or printing coordinates carries the
      // catalog's canonical name for role binding (QUAL-SCR-011), while the
      // raw import display name stays available separately.
      const resolvedName = catalog?.status === 'resolved' ? catalog.name : null;
      return {
        board: row.board,
        quantity: row.quantity,
        canonicalName: resolvedName ?? row.canonicalName ?? row.rawName,
        rawName: row.rawName,
        oracleId: catalog?.status === 'resolved' ? (catalog.oracleId ?? null) : null,
        colorIdentity: catalog?.colorIdentity ?? [],
      };
    }),
  };
}

/** Scope selectors shared by `gauntlet readiness` and `gauntlet proposals`. */
export interface DeckReportSelectors {
  deck?: string;
  revision?: string;
  all: boolean;
}

/** One deck to report on, with an optional exact-revision requirement. */
export interface DeckReportSelection {
  deck: DeckRow;
  requestedRevisionId: string | null;
}

/**
 * Validates the shared scope selectors: `--revision`/`--variant` style
 * follow-ups require `--deck`, `--all` conflicts with every other selector,
 * and one scope must be given. The readiness and proposals commands must
 * fail on exactly the same conflicts.
 */
export function assertDeckReportSelectors(selectors: DeckReportSelectors): void {
  const { deck, revision, all } = selectors;
  if (revision !== undefined && deck === undefined) {
    throw invalidInput(
      '--revision requires --deck; a revision is always read through its owning deck',
    );
  }
  if (deck !== undefined && all) {
    throw invalidInput('--deck and --all are conflicting selectors; pass one scope');
  }
  if (revision !== undefined && all) {
    throw invalidInput('--revision and --all are conflicting selectors; pass one scope');
  }
  if (deck === undefined && !all) {
    throw invalidInput('pass --deck <id> (optionally --revision <id>) or --all');
  }
}

/**
 * Resolves the validated selectors against the read-only database: one deck
 * at its requested (or current) revision, or every deck at its current
 * revision in deterministic id order.
 */
export function resolveDeckReportSelections(
  handle: DatabaseHandle,
  selectors: DeckReportSelectors,
): DeckReportSelection[] {
  assertDeckReportSelectors(selectors);
  if (selectors.deck !== undefined) {
    const deck = resolveDeckRow(handle, selectors.deck);
    if (deck === undefined) {
      throw notFound(`deck not found: ${selectors.deck}`);
    }
    return [{ deck, requestedRevisionId: selectors.revision ?? null }];
  }
  return listDecks(handle.db)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((deck) => ({ deck, requestedRevisionId: null as string | null }));
}
