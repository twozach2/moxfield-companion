import fs from 'node:fs';
import path from 'node:path';
import {
  aggregateSlots,
  computeDeckHashes,
  invalidInput,
  nameKey,
  type NormalizedCardSlot,
  type Visibility,
} from '@moxfield-companion/domain';
import {
  IMPORT_REPORT_SCHEMA_VERSION,
  type DeckImportOutcome,
  type ImportReport,
  type ImportWarning,
  type ManifestDeckEntry,
} from '@moxfield-companion/contracts';
import {
  detectDeckFileFormat,
  loadLibraryExport,
  loadManifest,
  parseCsvDeck,
  parseTextDeck,
} from '@moxfield-companion/providers';
import type { DatabaseHandle, DeckMetadataInput } from '@moxfield-companion/storage';
import {
  listRevisionsByIds,
  recordObservation,
  setSetting,
  setDeckStatus,
} from '@moxfield-companion/storage';
import { ingestDeck, type IngestResult } from './importService.js';

export interface ManifestImportOptions {
  dryRun: boolean;
}

export interface FileImportOptions {
  dryRun: boolean;
  name: string;
  localKey?: string;
  commanders: string[];
  format: string;
  visibility: Visibility;
  parserFormat?: string;
}

export interface ExportImportOptions {
  dryRun: boolean;
}

interface ParsedDeck {
  slots: NormalizedCardSlot[];
  commanderNames: string[];
  warnings: ImportWarning[];
  hasCommanderSection: boolean;
}

function parseDeckFile(filePath: string, explicitFormat?: string): ParsedDeck {
  const format = detectDeckFileFormat(filePath, explicitFormat);
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (cause) {
    throw invalidInput(`cannot read deck file "${filePath}": ${(cause as Error).message}`);
  }
  if (format === 'csv') {
    const result = parseCsvDeck(content);
    return {
      slots: result.slots,
      commanderNames: result.commanderNames,
      warnings: result.warnings,
      hasCommanderSection: result.commanderNames.length > 0,
    };
  }
  const result = parseTextDeck(content);
  return {
    slots: result.slots,
    commanderNames: result.commanderNames,
    warnings: result.warnings,
    hasCommanderSection: result.hasCommanderSection,
  };
}

function commanderSlots(names: string[]): NormalizedCardSlot[] {
  return names.map((name) => ({
    board: 'commanders' as const,
    quantity: 1,
    rawName: name,
    canonicalName: null,
    oracleId: null,
    printingId: null,
    sourceCardId: null,
    setCode: null,
    collectorNumber: null,
    finish: 'unknown' as const,
    language: null,
    tags: [],
  }));
}

function mergeCommanders(
  entryKey: string,
  parsed: ParsedDeck,
  declaredCommanders: string[],
  warnings: ImportWarning[],
): NormalizedCardSlot[] {
  if (parsed.hasCommanderSection) {
    const parsedKeys = new Set(parsed.commanderNames.map(nameKey));
    const declaredKeys = new Set(declaredCommanders.map(nameKey));
    const differs =
      parsedKeys.size !== declaredKeys.size ||
      [...declaredKeys].some((key) => !parsedKeys.has(key));
    if (differs && declaredCommanders.length > 0) {
      warnings.push({
        line: null,
        message: `deck "${entryKey}": manifest commanders differ from the file's commander section; using the file section`,
      });
    }
    return parsed.slots;
  }
  if (declaredCommanders.length === 0) {
    return parsed.slots;
  }
  const alreadyListed = new Set(
    parsed.slots.filter((slot) => slot.board === 'commanders').map((slot) => nameKey(slot.rawName)),
  );
  const missing = declaredCommanders.filter((name) => !alreadyListed.has(nameKey(name)));
  warnings.push({
    line: null,
    message: `deck "${entryKey}": commander(s) supplied by manifest/override, not by a section in the file`,
  });
  return [...parsed.slots, ...commanderSlots(missing)];
}

function requireCommander(
  entryKey: string,
  format: string | null,
  slots: NormalizedCardSlot[],
): void {
  if (format !== 'commander') {
    return;
  }
  if (!slots.some((slot) => slot.board === 'commanders')) {
    throw invalidInput(
      `deck "${entryKey}": format is commander but no commander was identified (section header, manifest entry, or --commander override required)`,
    );
  }
}

function requireCards(entryKey: string, slots: NormalizedCardSlot[]): void {
  if (slots.length === 0) {
    throw invalidInput(`deck "${entryKey}" has no card slots`);
  }
}

function countsFor(slots: NormalizedCardSlot[]): {
  cardCount: number;
  unresolvedCount: number;
} {
  const aggregated = aggregateSlots(slots);
  let cardCount = 0;
  let unresolvedCount = 0;
  for (const slot of aggregated) {
    cardCount += slot.quantity;
    if (slot.oracleId === null) unresolvedCount += 1;
  }
  return { cardCount, unresolvedCount };
}

function previewOutcome(
  entryKey: string,
  name: string,
  slots: NormalizedCardSlot[],
  warnings: ImportWarning[],
  fileCount: number,
): DeckImportOutcome {
  const counts = countsFor(slots);
  return {
    localKey: entryKey,
    name,
    status: fileCount === 0 ? 'placeholder' : 'imported',
    deckId: null,
    revisionId: null,
    change: null,
    revisionCount: fileCount,
    cardCount: counts.cardCount,
    unresolvedCount: counts.unresolvedCount,
    warnings,
    error: null,
  };
}

function revisionChange(
  handle: DatabaseHandle,
  result: IngestResult,
  previousRevisionId: string | null,
): DeckImportOutcome['change'] {
  if (result.revisionId === null) return null;
  if (previousRevisionId === null) return { previousRevisionId, kind: 'initial' };
  if (previousRevisionId === result.revisionId) return { previousRevisionId, kind: 'unchanged' };
  const revisions = listRevisionsByIds(handle.db, [previousRevisionId, result.revisionId]);
  const before = revisions.find((revision) => revision.id === previousRevisionId);
  const after = revisions.find((revision) => revision.id === result.revisionId);
  if (before?.deckId !== result.deckId || after?.deckId !== result.deckId) return null;
  const kind =
    before.functionalHash !== after.functionalHash
      ? 'functional_hash_changed'
      : before.printingHash !== after.printingHash
        ? 'printing_only'
        : 'unchanged';
  return { previousRevisionId, kind };
}

function outcomeFromResult(
  handle: DatabaseHandle,
  entryKey: string,
  name: string,
  result: IngestResult,
  warnings: ImportWarning[],
  fileCount: number,
  previousRevisionId = result.previousCurrentRevisionId,
): DeckImportOutcome {
  return {
    localKey: entryKey,
    name,
    status: result.status,
    deckId: result.deckId,
    revisionId: result.revisionId,
    change: revisionChange(handle, result, previousRevisionId),
    revisionCount: fileCount,
    cardCount: result.cardCount,
    unresolvedCount: result.unresolvedCount,
    warnings,
    error: null,
  };
}

function failedOutcome(entryKey: string, name: string, cause: unknown): DeckImportOutcome {
  const message = cause instanceof Error ? cause.message : String(cause);
  return {
    localKey: entryKey,
    name,
    status: 'failed',
    deckId: null,
    revisionId: null,
    change: null,
    revisionCount: 0,
    cardCount: 0,
    unresolvedCount: 0,
    warnings: [],
    error: message,
  };
}

function buildReport(
  outcomes: DeckImportOutcome[],
  extra: {
    dryRun: boolean;
    manifestPath: string | null;
    sourcePath: string | null;
    expectedDeckCount: number | null;
  },
): ImportReport {
  const importedCount = outcomes.filter((o) => o.status === 'imported').length;
  const unchangedCount = outcomes.filter((o) => o.status === 'unchanged').length;
  const placeholderCount = outcomes.filter((o) => o.status === 'placeholder').length;
  const failedCount = outcomes.filter((o) => o.status === 'failed').length;
  const warnings: ImportWarning[] = [];
  const { expectedDeckCount } = extra;
  if (expectedDeckCount !== null && expectedDeckCount !== outcomes.length) {
    warnings.push({
      line: null,
      message: `expectedDeckCount ${expectedDeckCount} does not match the ${outcomes.length} deck(s) in this import`,
    });
  }
  return {
    schemaVersion: IMPORT_REPORT_SCHEMA_VERSION,
    command: 'import',
    ok: failedCount === 0,
    dryRun: extra.dryRun,
    manifestPath: extra.manifestPath,
    sourcePath: extra.sourcePath,
    expectedDeckCount,
    deckCount: outcomes.length,
    importedCount,
    unchangedCount,
    placeholderCount,
    failedCount,
    decks: outcomes,
    warnings,
  };
}

function metadataForEntry(entry: ManifestDeckEntry): DeckMetadataInput {
  return {
    familyId: entry.family ?? null,
    targetBracket: entry.targetBracket ?? null,
    buildStatus: entry.buildStatus,
    budgetCents: null,
    notes: entry.notes ?? null,
    labels: [],
  };
}

/** Import a project-owned manifest: parse, normalize, then ingest each deck. */
export function runManifestImport(
  handle: DatabaseHandle,
  manifestPath: string,
  options: ManifestImportOptions,
): ImportReport {
  const loaded = loadManifest(manifestPath);
  const outcomes: DeckImportOutcome[] = [];
  for (const { entry, files } of loaded.entries) {
    const metadata = metadataForEntry(entry);
    try {
      if (files.length === 0) {
        if (options.dryRun) {
          outcomes.push(previewOutcome(entry.localKey, entry.name, [], [], 0));
          continue;
        }
        const result = ingestDeck(
          handle,
          {
            source: 'import',
            externalId: entry.localKey,
            name: entry.name,
            format: entry.format,
            visibility: entry.visibility,
            sourceUpdatedAt: null,
            observedAt: new Date().toISOString(),
            declaredBracket: entry.targetBracket ?? null,
            sourceBracketEstimate: null,
            slots: [],
            warnings: ['placeholder deck: contents missing (PLAN.md §2.4)'],
          },
          {
            observationSource: 'import:manifest',
            metadata,
            applyMetadata: true,
            placeholder: true,
          },
        );
        outcomes.push(outcomeFromResult(handle, entry.localKey, entry.name, result, [], 0));
        continue;
      }
      let previousRevisionId: string | null = null;
      let lastResult: IngestResult | null = null;
      const warnings: ImportWarning[] = [];
      const multiFile = files.length > 1;
      let lastSlots: NormalizedCardSlot[] = [];
      for (const file of files) {
        const parsed = parseDeckFile(file.absolutePath);
        const fileWarnings = parsed.warnings.map((warning) =>
          multiFile
            ? { line: warning.line, message: `${file.relativePath}: ${warning.message}` }
            : warning,
        );
        const slots = mergeCommanders(entry.localKey, parsed, entry.commanders ?? [], fileWarnings);
        requireCommander(entry.localKey, entry.format, slots);
        warnings.push(...fileWarnings);
        lastSlots = slots;
        if (options.dryRun) {
          requireCards(entry.localKey, slots);
          continue;
        }
        const result = ingestDeck(
          handle,
          {
            source: 'import',
            externalId: entry.localKey,
            name: entry.name,
            format: entry.format,
            visibility: entry.visibility,
            sourceUpdatedAt: file.sourceUpdatedAt,
            observedAt: file.observedAt ?? new Date().toISOString(),
            declaredBracket: entry.targetBracket ?? null,
            sourceBracketEstimate: null,
            slots,
            warnings: fileWarnings.map((warning) => warning.message),
          },
          {
            observationSource: 'import:manifest',
            metadata,
            applyMetadata: true,
          },
        );
        // A multi-file manifest replays history. Compare only its final snapshot
        // to the current pointer before replay began.
        if (lastResult === null) previousRevisionId = result.previousCurrentRevisionId;
        lastResult = result;
      }
      outcomes.push(
        options.dryRun
          ? previewOutcome(entry.localKey, entry.name, lastSlots, warnings, files.length)
          : outcomeFromResult(
              handle,
              entry.localKey,
              entry.name,
              lastResult as IngestResult,
              warnings,
              files.length,
              previousRevisionId,
            ),
      );
    } catch (cause) {
      outcomes.push(failedOutcome(entry.localKey, entry.name, cause));
    }
  }
  const report = buildReport(outcomes, {
    dryRun: options.dryRun,
    manifestPath,
    sourcePath: null,
    expectedDeckCount: loaded.manifest.expectedDeckCount ?? null,
  });
  if (!options.dryRun && loaded.manifest.expectedDeckCount !== undefined) {
    setSetting(handle.db, 'expectedDeckCount', String(loaded.manifest.expectedDeckCount));
  }
  return report;
}

function slugFromFilePath(filePath: string): string {
  const base = path.basename(filePath).replace(/\.[^.]+$/, '');
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'imported-deck' : slug;
}

/** Import one deck file with explicit CLI metadata. */
export function runFileImport(
  handle: DatabaseHandle,
  filePath: string,
  options: FileImportOptions,
): ImportReport {
  const localKey = options.localKey ?? slugFromFilePath(filePath);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(localKey)) {
    throw invalidInput(
      `local key "${localKey}" must be a slug (letters, digits, dot, dash, underscore)`,
    );
  }
  const parsed = parseDeckFile(filePath, options.parserFormat);
  const warnings: ImportWarning[] = [...parsed.warnings];
  const slots = mergeCommanders(localKey, parsed, options.commanders, warnings);
  requireCommander(localKey, options.format, slots);
  const metadata: DeckMetadataInput = {
    familyId: null,
    targetBracket: null,
    buildStatus: 'unknown',
    budgetCents: null,
    notes: null,
    labels: [],
  };
  if (options.dryRun) {
    requireCards(localKey, slots);
    return buildReport([previewOutcome(localKey, options.name, slots, warnings, 1)], {
      dryRun: true,
      manifestPath: null,
      sourcePath: filePath,
      expectedDeckCount: null,
    });
  }
  const result = ingestDeck(
    handle,
    {
      source: 'import',
      externalId: localKey,
      name: options.name,
      format: options.format,
      visibility: options.visibility,
      sourceUpdatedAt: null,
      observedAt: new Date().toISOString(),
      declaredBracket: null,
      sourceBracketEstimate: null,
      slots,
      warnings: warnings.map((warning) => warning.message),
    },
    {
      observationSource: 'import:file',
      metadata,
      applyMetadata: true,
    },
  );
  return buildReport([outcomeFromResult(handle, localKey, options.name, result, warnings, 1)], {
    dryRun: false,
    manifestPath: null,
    sourcePath: filePath,
    expectedDeckCount: null,
  });
}

/** Re-import a companion library export into this (typically fresh) database. */
export function runExportImport(
  handle: DatabaseHandle,
  exportPath: string,
  options: ExportImportOptions,
): ImportReport {
  const envelope = loadLibraryExport(exportPath);
  const outcomes: DeckImportOutcome[] = [];
  for (const deckExport of envelope.decks) {
    try {
      const metadata: DeckMetadataInput = {
        familyId: deckExport.metadata.familyId,
        targetBracket: deckExport.metadata.targetBracket,
        buildStatus: deckExport.metadata.buildStatus,
        budgetCents: deckExport.metadata.budgetCents,
        notes: deckExport.metadata.notes,
        labels: deckExport.metadata.labels,
      };
      const observationSource = `export:${envelope.engineVersion}`;
      const isPlaceholder =
        deckExport.status === 'placeholder' || deckExport.revisions.length === 0;
      if (isPlaceholder) {
        if (options.dryRun) {
          outcomes.push(previewOutcome(deckExport.externalId, deckExport.name, [], [], 0));
        } else {
          const result = ingestDeck(
            handle,
            {
              source: deckExport.source,
              externalId: deckExport.externalId,
              name: deckExport.name,
              format: deckExport.format,
              visibility: deckExport.visibility,
              sourceUpdatedAt: null,
              observedAt: new Date().toISOString(),
              declaredBracket: deckExport.metadata.targetBracket,
              sourceBracketEstimate: null,
              slots: [],
              warnings: ['placeholder deck: contents missing'],
            },
            {
              observationSource,
              metadata,
              applyMetadata: true,
              placeholder: true,
              skipObservation: true,
            },
          );
          for (const observation of deckExport.observations) {
            recordObservation(handle.db, {
              deckId: result.deckId,
              revisionId: null,
              observedAt: observation.observedAt,
              source: observation.source,
              warnings: observation.warnings,
            });
          }
          outcomes.push(
            outcomeFromResult(handle, deckExport.externalId, deckExport.name, result, [], 0),
          );
        }
        continue;
      }
      let previousRevisionId: string | null = null;
      let lastResult: IngestResult | null = null;
      let lastSlots: NormalizedCardSlot[] = [];
      const warnings: ImportWarning[] = [];
      for (const revision of deckExport.revisions) {
        const recomputed = computeDeckHashes(aggregateSlots(revision.slots));
        if (
          recomputed.functionalHash !== revision.functionalHash ||
          recomputed.printingHash !== revision.printingHash
        ) {
          warnings.push({
            line: null,
            message: `embedded hash mismatch for revision ${revision.revisionId}; recomputed hashes were used`,
          });
        }
        if (options.dryRun) {
          requireCards(deckExport.externalId, revision.slots);
          lastSlots = revision.slots;
          continue;
        }
        const result = ingestDeck(
          handle,
          {
            source: deckExport.source,
            externalId: deckExport.externalId,
            name: deckExport.name,
            format: deckExport.format,
            visibility: deckExport.visibility,
            sourceUpdatedAt: revision.sourceUpdatedAt,
            observedAt: revision.observedAt,
            declaredBracket: deckExport.metadata.targetBracket,
            sourceBracketEstimate: null,
            slots: revision.slots,
            warnings: [],
          },
          {
            observationSource,
            metadata,
            applyMetadata: true,
            revisionId: revision.revisionId,
            skipObservation: true,
          },
        );
        if (lastResult === null) previousRevisionId = result.previousCurrentRevisionId;
        lastResult = result;
      }
      if (lastResult !== null) {
        for (const observation of deckExport.observations) {
          if (observation.revisionId === null) {
            warnings.push({
              line: null,
              message: `export inconsistency: non-placeholder deck "${deckExport.externalId}" has a null-revision observation`,
            });
            continue;
          }
          recordObservation(handle.db, {
            deckId: lastResult.deckId,
            revisionId: observation.revisionId,
            observedAt: observation.observedAt,
            source: observation.source,
            warnings: observation.warnings,
          });
        }
        if (deckExport.status !== 'active') {
          setDeckStatus(handle.db, lastResult.deckId, deckExport.status);
        }
      }
      outcomes.push(
        lastResult === null
          ? previewOutcome(
              deckExport.externalId,
              deckExport.name,
              lastSlots,
              warnings,
              deckExport.revisions.length,
            )
          : outcomeFromResult(
              handle,
              deckExport.externalId,
              deckExport.name,
              lastResult,
              warnings,
              deckExport.revisions.length,
              previousRevisionId,
            ),
      );
    } catch (cause) {
      outcomes.push(failedOutcome(deckExport.externalId, deckExport.name, cause));
    }
  }
  // Carry the exported reconciliation target into this database so coverage
  // reporting keeps working after a restore.
  if (!options.dryRun && envelope.coverage.expectedCount !== null) {
    setSetting(handle.db, 'expectedDeckCount', String(envelope.coverage.expectedCount));
  }
  return buildReport(outcomes, {
    dryRun: options.dryRun,
    manifestPath: null,
    sourcePath: exportPath,
    expectedDeckCount: envelope.coverage.expectedCount,
  });
}
