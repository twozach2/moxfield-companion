import {
  APP_VERSION,
  EXPORT_SCHEMA_VERSION,
  LIBRARY_EXPORT_KIND,
} from '@moxfield-companion/contracts';
import { exportEnvelopeSchema, type LibraryExportEnvelope } from '@moxfield-companion/contracts';
import { internalError } from '@moxfield-companion/domain';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  getDeckMetadata,
  getRevisionCards,
  getSetting,
  listDecks,
  listObservations,
  listRevisionsChronologically,
} from '@moxfield-companion/storage';
import { compareStrings } from '@moxfield-companion/domain';

export interface LibraryExportOptions {
  /** Include private notes; excluded by default (PLAN.md §13.3). */
  includeNotes?: boolean;
  /** Overrides the stored expectedDeckCount for the coverage block. */
  expectedCountOverride?: number;
}

/**
 * Build the portable library export (PLAN.md §13.3): enough data to re-import
 * without losing identity or quantity; no secrets, raw payloads, private
 * notes (unless opted in) or inventory costs.
 */
export function buildLibraryExport(
  handle: DatabaseHandle,
  options: LibraryExportOptions = {},
): LibraryExportEnvelope {
  const warnings: string[] = [];
  const deckRows = [...listDecks(handle.db)].sort(
    (a, b) => compareStrings(a.source, b.source) || compareStrings(a.externalId, b.externalId),
  );
  let notesExcluded = false;
  const decks = deckRows.map((deckRow) => {
    const metadataRow = getDeckMetadata(handle.db, deckRow.id);
    if (!options.includeNotes && metadataRow?.notes != null && metadataRow.notes !== '') {
      notesExcluded = true;
    }
    const revisions = listRevisionsChronologically(handle.db, deckRow.id).map((revision) => ({
      revisionId: revision.id,
      functionalHash: revision.functionalHash,
      printingHash: revision.printingHash,
      sourceUpdatedAt: revision.sourceUpdatedAt,
      observedAt: revision.observedAt,
      normalizationVersion: revision.normalizationVersion,
      completeness: revision.completeness as 'complete' | 'partial',
      slots: getRevisionCards(handle.db, revision.id).map((row) => ({
        board: row.board,
        quantity: row.quantity,
        rawName: row.rawName,
        canonicalName: row.canonicalName,
        oracleId: row.oracleId,
        printingId: row.printingId,
        sourceCardId: row.sourceCardId,
        setCode: row.setCode,
        collectorNumber: row.collectorNumber,
        finish: row.finish,
        language: row.language,
        tags: safeTags(row.tagsJson),
      })),
    }));
    const observations = listObservations(handle.db, deckRow.id).map((observation) => ({
      revisionId: observation.revisionId,
      observedAt: observation.observedAt,
      source: observation.source,
      warnings: safeTags(observation.warningsJson),
    }));
    return {
      deckId: deckRow.id,
      source: deckRow.source,
      externalId: deckRow.externalId,
      name: deckRow.name,
      format: deckRow.format,
      visibility: deckRow.visibility,
      sourceUrl: deckRow.sourceUrl,
      status: deckRow.status,
      metadata: {
        familyId: metadataRow?.familyId ?? null,
        targetBracket: metadataRow?.targetBracket ?? null,
        buildStatus: metadataRow?.buildStatus ?? 'unknown',
        budgetCents: metadataRow?.budgetCents ?? null,
        notes: options.includeNotes ? (metadataRow?.notes ?? null) : null,
        labels: metadataRow ? safeTags(metadataRow.labelsJson) : [],
      },
      revisions,
      observations,
    };
  });
  if (notesExcluded) {
    warnings.push('private notes excluded by default; re-run with --include-notes to export them');
  }

  const settingRaw = getSetting(handle.db, 'expectedDeckCount');
  const expectedCount =
    options.expectedCountOverride ??
    (settingRaw !== undefined ? Number.parseInt(settingRaw, 10) : null);
  const exportedCount = decks.length;
  let missingCount: number | null = null;
  if (expectedCount !== null && Number.isFinite(expectedCount)) {
    missingCount = Math.max(0, expectedCount - exportedCount);
    if (exportedCount > expectedCount) {
      warnings.push(
        `exported ${exportedCount} decks but expectedDeckCount is ${expectedCount}; check for duplicate imports or stale manifests`,
      );
    }
  }

  const envelope = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    kind: LIBRARY_EXPORT_KIND,
    generatedAt: new Date().toISOString(),
    scope: 'full-library',
    engineVersion: APP_VERSION,
    coverage: {
      expectedCount:
        expectedCount !== null && Number.isFinite(expectedCount) ? expectedCount : null,
      exportedCount,
      missingCount,
    },
    rulesetId: null,
    catalogVersion: null,
    decks,
    warnings,
  };
  const parsed = exportEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw internalError(`built export does not satisfy its own schema: ${summary}`);
  }
  return parsed.data;
}

function safeTags(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return parsed.filter((tag): tag is string => typeof tag === 'string');
    }
  } catch {
    // fall through
  }
  return [];
}
