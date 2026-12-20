import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import type { Command } from 'commander';
import {
  comboRecipeFromNormalized,
  type CombosDeckMatch,
  type CombosDeckReport,
  type CombosStatusReport,
  type CombosSyncReport,
  type NormalizedComboAlias,
  type NormalizedComboVariant,
} from '@moxfield-companion/contracts';
import {
  comboPieceCoverage,
  invalidInput,
  matchComboRecipes,
  notFound,
  providerBlocked,
  type ComboDeckSnapshot,
  type ComboMatch,
} from '@moxfield-companion/domain';
import {
  downloadSpellbookVariants,
  estimateBracket,
  normalizeSpellbookAlias,
  normalizeSpellbookVariant,
  parseEstimateBracketResponse,
  scanSpellbookDocument,
  SPELLBOOK_EXTERNAL_PROVIDER_VERSION,
} from '@moxfield-companion/providers';
import {
  candidateComboVariantIds,
  catalogStatus,
  closeDatabase,
  comboDatasetStatus,
  createComboDatasetImporter,
  getRevision,
  getRevisionCards,
  loadComboRecipes,
  loadExternalComboReport,
  openDatabase,
  requireActiveComboDataset,
  resolveCatalogSlots,
  saveExternalComboReport,
  type ResolvedCatalogCard,
} from '@moxfield-companion/storage';
import type { DeckCardRow } from '@moxfield-companion/storage';
import { resolveDeckRow } from '@moxfield-companion/sync';
import { loadConfig, resolveSpellbookRuntime } from '../config.js';
import { diagnostic, print, printJson, runCommand } from '../io.js';
import { withDatabase } from '../context.js';

/**
 * Combo commands (PLAN.md §11, M7). Local matching runs entirely offline
 * against the imported Spellbook bulk dataset (nothing about the decks
 * leaves the machine); the external estimate-bracket path discloses a
 * minimal card list (names + quantities only) and therefore requires both
 * SPELLBOOK_ENABLED=true and an explicit --external flag per query, with
 * results cached by functional hash, catalog version and provider version.
 */

function requireApprovedAdapter() {
  const runtime = resolveSpellbookRuntime();
  if (runtime.state !== 'approved' || runtime.adapter === null) {
    throw providerBlocked(
      'Spellbook access is disabled: set SPELLBOOK_ENABLED=true to allow Commander Spellbook requests (see docs/access-policy.md)',
    );
  }
  return runtime.adapter;
}

function registerCombosSync(program: Command, combos: Command): void {
  combos
    .command('sync')
    .description(
      'Download and atomically import the Commander Spellbook bulk combo dataset\n' +
        '(one request to json.commanderspellbook.com; SPELLBOOK_ENABLED=true required)',
    )
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(async () => {
        const opts = options as { json: boolean };
        const adapter = requireApprovedAdapter();
        const tempPath = path.join(os.tmpdir(), `companion-spellbook-${process.pid}.json.gz`);
        try {
          const download = await downloadSpellbookVariants(globalThis.fetch, adapter, tempPath);
          const digest = createHash('sha256').update(fs.readFileSync(tempPath)).digest('hex');
          diagnostic(
            `downloaded ${(download.bytes / 1024 / 1024).toFixed(1)} MB (digest ${digest.slice(0, 12)}…)`,
          );
          // The decompressed document is ~775 MB: stream it through the
          // scanner; only normalized variants accumulate (in memory, then
          // atomically promoted in one transaction at finish()).
          const metaRef: { value: { timestamp: string; version: string } | null } = { value: null };
          const variants: NormalizedComboVariant[] = [];
          const aliases: NormalizedComboAlias[] = [];
          // The stored file may be gzip data (sniffed by the downloader) or
          // already-decompressed JSON, depending on how the transport served
          // the content-encoding; stream either straight into the scanner.
          const stored = fs.createReadStream(tempPath);
          const source = download.gzip ? stored.pipe(createGunzip()) : stored;
          await scanSpellbookDocument(source, {
            onMeta: (timestamp, version) => {
              metaRef.value = { timestamp, version };
            },
            onVariant: (raw) => {
              variants.push(normalizeSpellbookVariant(raw));
            },
            onAlias: (raw) => {
              aliases.push(normalizeSpellbookAlias(raw));
            },
          });
          if (metaRef.value === null) {
            throw invalidInput('spellbook bulk document carried no timestamp/version metadata');
          }
          const meta = metaRef.value;
          const config = loadConfig(program.opts<{ db?: string }>().db);
          const handle = openDatabase(config.databasePath);
          try {
            const importer = createComboDatasetImporter(handle.db, {
              source: 'spellbook',
              version: meta.version,
              datasetTimestamp: meta.timestamp,
              digest,
              sourceUrl: adapter.baseUrl,
            });
            for (const variant of variants) {
              importer.addVariant(variant);
            }
            for (const alias of aliases) {
              importer.addAlias(alias);
            }
            const summary = importer.finish();
            const report: CombosSyncReport = {
              schemaVersion: 1,
              command: 'combos-sync',
              ok: true,
              datasetId: summary.datasetId,
              source: summary.source,
              version: summary.version,
              datasetTimestamp: summary.datasetTimestamp,
              digest,
              variantCount: summary.variantCount,
              aliasCount: summary.aliasCount,
              promoted: summary.promoted,
              unverifiableCardCount: summary.unverifiableCardCount,
              warnings: [
                ...(summary.promoted
                  ? []
                  : ['this dataset digest was already active; nothing was rewritten']),
                ...(summary.unverifiableCardCount > 0
                  ? [
                      `${summary.unverifiableCardCount} required card(s) have no oracle id in the provider dataset; combos containing them always report as unresolved`,
                    ]
                  : []),
              ],
            };
            if (opts.json) {
              printJson(report);
              return 0;
            }
            print(
              [
                `Dataset: ${report.datasetId}`,
                `Provider version: ${report.version} · built ${report.datasetTimestamp}`,
                `Variants: ${report.variantCount} · aliases: ${report.aliasCount}`,
                report.promoted
                  ? 'Promoted (previous dataset superseded).'
                  : 'Already active; nothing changed.',
                ...report.warnings.map((warning) => `warning: ${warning}`),
              ].join('\n'),
            );
            return 0;
          } finally {
            closeDatabase(handle);
          }
        } finally {
          fs.rmSync(tempPath, { force: true });
        }
      }),
    );
}

function registerCombosStatus(program: Command, combos: Command): void {
  combos
    .command('status')
    .description('Show the active combo dataset')
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() =>
        withDatabase(program, (handle) => {
          const opts = options as { json: boolean };
          const status = comboDatasetStatus(handle.db);
          const dataset = status.activeDataset;
          const report: CombosStatusReport = {
            schemaVersion: 1,
            command: 'combos-status',
            ok: dataset !== null,
            dataset:
              dataset === null
                ? null
                : {
                    id: dataset.id,
                    version: dataset.version,
                    timestamp: dataset.datasetTimestamp,
                    variantCount: dataset.variantCount,
                    importedAt: dataset.importedAt,
                  },
            historyCount: status.historyCount,
            warnings:
              dataset === null
                ? ['no active combo dataset; run `companion combos sync` first']
                : [],
          };
          if (opts.json) {
            printJson(report);
            return 0;
          }
          print(
            dataset === null
              ? 'No combo dataset imported yet. Run `companion combos sync` (requires SPELLBOOK_ENABLED=true).'
              : [
                  `Dataset: ${dataset.id}`,
                  `Provider version: ${dataset.version} · built ${dataset.datasetTimestamp}`,
                  `Variants: ${dataset.variantCount} · imported ${dataset.importedAt}`,
                ].join('\n'),
          );
          return 0;
        }),
      ),
    );
}

interface DeckSurface {
  commanderOracleIds: string[];
  mainboardCount: number;
  commanderCount: number;
  unresolvedSlotCount: number;
  unresolvedCommanderCount: number;
  unresolvedNames: string[];
  snapshot: ComboDeckSnapshot;
}

/**
 * Deck surface via the same query-time catalog resolution audits use
 * (deck_cards.oracle_id is stored null by the sync ingest path by design —
 * c5667d2 — so resolution must happen here, not from the column).
 */
function buildDeckSurface(rows: DeckCardRow[], resolved: ResolvedCatalogCard[]): DeckSurface {
  const commanderOracleIds: string[] = [];
  const unresolvedNames: string[] = [];
  let unresolvedSlotCount = 0;
  let unresolvedCommanderCount = 0;
  let mainboardCount = 0;
  const cardQuantities = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 1) {
    const card = rows[index];
    const catalog = resolved[index];
    if (
      card === undefined ||
      catalog === undefined ||
      catalog.status !== 'resolved' ||
      catalog.oracleId === null
    ) {
      unresolvedSlotCount += 1;
      unresolvedNames.push(card?.canonicalName ?? card?.rawName ?? '(unknown)');
      if (card?.board === 'commanders') {
        unresolvedCommanderCount += 1;
      }
      continue;
    }
    if (card.board === 'commanders') {
      commanderOracleIds.push(catalog.oracleId);
    } else if (card.board === 'mainboard') {
      mainboardCount += 1;
    } else {
      continue;
    }
    cardQuantities.set(
      catalog.oracleId,
      (cardQuantities.get(catalog.oracleId) ?? 0) + card.quantity,
    );
  }
  return {
    commanderOracleIds,
    mainboardCount,
    commanderCount: commanderOracleIds.length,
    unresolvedSlotCount,
    unresolvedCommanderCount,
    unresolvedNames,
    snapshot: {
      commanders: commanderOracleIds,
      cards: cardQuantities,
      unresolvedSlotCount,
      unresolvedNames,
    },
  };
}

function matchToContract(
  match: ComboMatch,
  variantCount: number,
  coveragePoints: Array<{ cardsSeen: number; probability: number }> | null,
): CombosDeckMatch {
  return {
    comboId: match.recipe.comboId,
    variantId: match.recipe.id,
    state: match.state,
    status: match.recipe.status,
    missing: match.missing.map((piece) => piece.name),
    outcomes: match.recipe.outcomes,
    manaNeeded: match.recipe.manaNeeded,
    commanderLegal: match.recipe.commanderLegal,
    sourceUrl: match.recipe.sourceUrl,
    variantCount,
    coveragePoints,
  };
}

/** Collapse same-combo variants into one entry (first variant wins; the
 * variantCount carries how many shared it). Input must be pre-sorted. */
function dedupeByCombo(matches: CombosDeckMatch[]): CombosDeckMatch[] {
  const seen = new Set<string>();
  return matches.filter((match) => {
    if (seen.has(match.comboId)) {
      return false;
    }
    seen.add(match.comboId);
    return true;
  });
}

/** Merge external-only matches into the local report, keyed by variant id. */
function mergeExternalMatches(
  localMatches: ComboMatch[],
  externalMatches: ComboMatch[],
): ComboMatch[] {
  const byVariantId = new Map(localMatches.map((match) => [match.recipe.id, match]));
  for (const match of externalMatches) {
    if (!byVariantId.has(match.recipe.id)) {
      byVariantId.set(match.recipe.id, match);
    }
  }
  return [...byVariantId.values()];
}

function registerCombosDeck(program: Command, combos: Command): void {
  // The deck-matching flow lives on the parent command itself (PLAN.md
  // §13.2 syntax: `combos --deck <id>`), with sync/status as subcommands.
  // The option stays optional at parse time so subcommands never inherit the
  // requirement; the action enforces it with a clear error instead.
  combos
    .option('--deck <id>', 'deck id (or external id) to match against the local combo dataset')
    .option(
      '--external',
      'opt-in: send a minimal card list (names + quantities) to Commander Spellbook estimate-bracket',
      false,
    )
    .option('--json', 'machine-readable output on stdout', false)
    .action((options, command) => {
      const invoked = command as Command;
      if (invoked.args.length > 0) {
        // A subcommand is running; let it own the invocation.
        return;
      }
      return runCommand(async () => {
        const opts = options as { deck?: string; external: boolean; json: boolean };
        if (opts.deck === undefined) {
          throw invalidInput(
            'pass --deck <id> to match a deck, or use `combos sync` / `combos status`',
          );
        }
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabase(config.databasePath);
        try {
          const deck = resolveDeckRow(handle, opts.deck);
          if (deck === undefined) {
            throw notFound(`deck not found: ${opts.deck}`);
          }
          if (deck.currentRevisionId === null) {
            throw invalidInput(
              `deck ${deck.id} has no committed revision yet; run sync or import first`,
            );
          }
          const revision = getRevision(handle.db, deck.currentRevisionId);
          if (revision === undefined) {
            throw notFound(`revision not found: ${deck.currentRevisionId}`);
          }
          const cards = getRevisionCards(handle.db, deck.currentRevisionId);
          const resolved = resolveCatalogSlots(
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
          if (surface.commanderCount === 0) {
            throw invalidInput(
              `deck ${deck.id} has no resolved commander slots; resolve the catalog and re-sync first`,
            );
          }
          const dataset = requireActiveComboDataset(handle.db);
          const candidateIds = candidateComboVariantIds(handle.db, [
            ...surface.snapshot.cards.keys(),
          ]);
          const recipes = loadComboRecipes(handle.db, candidateIds);
          const localReport = matchComboRecipes(recipes, surface.snapshot);

          const warnings: string[] = [];
          if (surface.unresolvedSlotCount > 0) {
            warnings.push(
              `${surface.unresolvedSlotCount} unresolved slot(s): combos whose missing pieces may hide there report as unresolved`,
            );
          }
          if (surface.unresolvedCommanderCount > 0) {
            warnings.push(
              `${surface.unresolvedCommanderCount} commander slot(s) unresolved: command-zone requirements may be undercounted`,
            );
          }
          warnings.push(
            'coverage numbers are piece-draw probabilities only; they are not execution or win probabilities (PLAN.md §11.2)',
          );

          const librarySize = Math.max(40, 100 - surface.commanderCount);
          let matches = localReport.matches;
          let externalSummary: CombosDeckReport['external'] = null;
          let providerVerifiedIds: Set<string> = new Set();
          if (opts.external) {
            if (
              deck.visibility === 'private' &&
              (process.env.ALLOW_PRIVATE_EXTERNAL_ANALYSIS ?? '').trim().toLowerCase() !== 'true'
            ) {
              throw providerBlocked(
                'refusing to send a private deck list to an external provider; set ALLOW_PRIVATE_EXTERNAL_ANALYSIS=true only if you accept the disclosure (PLAN.md §11)',
              );
            }
            const adapter = requireApprovedAdapter();
            const catalog = catalogStatus(handle.db);
            const cacheKey = {
              deckId: deck.id,
              functionalHash: revision.functionalHash,
              catalogVersionId: catalog.activeVersion?.id ?? 'no-catalog',
              providerVersion: SPELLBOOK_EXTERNAL_PROVIDER_VERSION,
            };
            const cached = loadExternalComboReport(handle.db, cacheKey);
            let outcome: {
              result: Awaited<ReturnType<typeof estimateBracket>>['result'];
              fetchedAt: string;
              cached: boolean;
            };
            if (cached !== null) {
              outcome = {
                result: parseEstimateBracketResponse(cached.responseJson),
                fetchedAt: cached.fetchedAt,
                cached: true,
              };
            } else {
              // Minimal disclosure: resolved card names + quantities only,
              // no username, deck URL, comments or collection identity.
              // Resolution mirrors the local matcher (query-time catalog).
              const requested = {
                main: cards
                  .map((card, index) => ({ card, catalog: resolved[index] }))
                  .filter(
                    (entry): entry is { card: DeckCardRow; catalog: ResolvedCatalogCard } =>
                      entry.card.board === 'mainboard' &&
                      entry.catalog !== undefined &&
                      entry.catalog.status === 'resolved' &&
                      entry.catalog.oracleId !== null,
                  )
                  .map((entry) => ({
                    card: entry.card.canonicalName ?? entry.card.rawName,
                    quantity: entry.card.quantity,
                  })),
                commanders: cards
                  .map((card, index) => ({ card, catalog: resolved[index] }))
                  .filter(
                    (entry): entry is { card: DeckCardRow; catalog: ResolvedCatalogCard } =>
                      entry.card.board === 'commanders' &&
                      entry.catalog !== undefined &&
                      entry.catalog.status === 'resolved' &&
                      entry.catalog.oracleId !== null,
                  )
                  .map((entry) => ({
                    card: entry.card.canonicalName ?? entry.card.rawName,
                    quantity: entry.card.quantity,
                  })),
              };
              const fetched = await estimateBracket(globalThis.fetch, adapter, requested);
              saveExternalComboReport(handle.db, cacheKey, {
                responseJson: fetched.rawBody,
                requestJson: JSON.stringify(requested),
                fetchedAt: new Date().toISOString(),
              });
              outcome = {
                result: fetched.result,
                fetchedAt: new Date().toISOString(),
                cached: false,
              };
              if (surface.unresolvedSlotCount > 0) {
                warnings.push(
                  `${surface.unresolvedSlotCount} unresolved slot(s) were omitted from the external submission`,
                );
              }
            }
            const externalRecipes = outcome.result.variants.map(comboRecipeFromNormalized);
            const externalReport = matchComboRecipes(externalRecipes, surface.snapshot);
            matches = mergeExternalMatches(localReport.matches, externalReport.matches);
            // The provider's relevant flag is its engine's verdict that the
            // combo is fully satisfiable by the submitted list — including
            // the template slots a local list match cannot verify. Promote
            // those matches to complete with explicit provenance; anything
            // else keeps the local classification.
            const providerVerified = new Set<string>();
            for (const [variantId, flags] of outcome.result.relevance) {
              if (flags.relevant) {
                providerVerified.add(variantId);
              }
            }
            matches = matches.map((match) => {
              if (match.state === 'template-dependent' && providerVerified.has(match.recipe.id)) {
                return {
                  ...match,
                  state: 'complete' as const,
                  warnings: [
                    ...match.warnings,
                    'template requirements verified by the provider via external analysis',
                  ],
                };
              }
              return match;
            });
            providerVerifiedIds = providerVerified;
            externalSummary = {
              cached: outcome.cached,
              fetchedAt: outcome.fetchedAt,
              providerVersion: SPELLBOOK_EXTERNAL_PROVIDER_VERSION,
              bracketTag: outcome.result.bracketTag,
              relevantCount: outcome.result.relevantCount,
            };
          }

          const summary = {
            complete: 0,
            templateDependent: 0,
            missingOne: 0,
            missingMany: 0,
            unresolved: 0,
          };
          for (const match of matches) {
            if (match.state === 'complete') summary.complete += 1;
            else if (match.state === 'template-dependent') summary.templateDependent += 1;
            else if (match.state === 'missing-one') summary.missingOne += 1;
            else if (match.state === 'missing-many') summary.missingMany += 1;
            else summary.unresolved += 1;
          }
          const coverageByVariantId = new Map<
            string,
            Array<{ cardsSeen: number; probability: number }>
          >();
          for (const match of matches) {
            if (match.state !== 'complete') {
              continue;
            }
            const coverage = comboPieceCoverage(match.recipe, surface.snapshot, { librarySize });
            if (coverage !== null) {
              coverageByVariantId.set(match.recipe.id, coverage.points);
            }
          }
          const variantCountsByCombo = new Map<string, number>();
          for (const match of matches) {
            variantCountsByCombo.set(
              match.recipe.comboId,
              (variantCountsByCombo.get(match.recipe.comboId) ?? 0) + 1,
            );
          }
          const bucket = (state: ComboMatch['state']) =>
            matches
              .filter((match) => match.state === state)
              .map((match) => {
                const entry = matchToContract(
                  match,
                  variantCountsByCombo.get(match.recipe.comboId) ?? 1,
                  coverageByVariantId.get(match.recipe.id) ?? null,
                );
                if (providerVerifiedIds.has(match.recipe.id)) {
                  entry.verifiedBy = 'external-provider';
                }
                return entry;
              });

          const report: CombosDeckReport = {
            schemaVersion: 1,
            command: 'combos-deck',
            ok: true,
            deckId: deck.id,
            deckName: deck.name,
            revisionId: deck.currentRevisionId,
            functionalHash: revision.functionalHash,
            dataset: {
              id: dataset.id,
              version: dataset.version,
              timestamp: dataset.datasetTimestamp,
            },
            cards: {
              commanders: surface.commanderCount,
              mainboard: surface.mainboardCount,
              unresolvedSlots: surface.unresolvedSlotCount,
            },
            summary,
            complete: bucket('complete'),
            templateDependent: bucket('template-dependent'),
            missingOne: bucket('missing-one'),
            unresolved: bucket('unresolved'),
            warnings,
            external: externalSummary,
          };
          if (opts.json) {
            printJson(report);
            return 0;
          }
          const lines = [
            `Deck: ${deck.name}`,
            `Dataset: ${dataset.version} (built ${dataset.datasetTimestamp})`,
            `Cards: ${surface.commanderCount} commanders + ${surface.mainboardCount} mainboard` +
              (surface.unresolvedSlotCount > 0
                ? ` · ${surface.unresolvedSlotCount} unresolved`
                : ''),
            `Complete: ${summary.complete} matching variant(s) across ${dedupeByCombo(report.complete).length} distinct combo(s)` +
              ` · template-dependent: ${summary.templateDependent}` +
              ` · missing-one: ${summary.missingOne} · missing-many: ${summary.missingMany}` +
              ` · unresolved: ${summary.unresolved}`,
          ];
          for (const match of dedupeByCombo(report.complete)) {
            lines.push(
              `  ✓ #${match.comboId} ${match.outcomes.join(', ') || '(no listed outcome)'}` +
                `${match.manaNeeded ? ` · mana ${match.manaNeeded}` : ''}` +
                `${match.variantCount > 1 ? ` · ${match.variantCount} variants` : ''}` +
                `${match.verifiedBy === 'external-provider' ? ' · provider-verified' : ''}` +
                ` — ${match.sourceUrl}`,
            );
            const points = match.coveragePoints;
            if (points && points.length > 0) {
              lines.push(
                `    piece draw coverage: ${points
                  .map(
                    (point) => `${point.cardsSeen} cards: ${(point.probability * 100).toFixed(1)}%`,
                  )
                  .join(' · ')}`,
              );
            }
          }
          for (const match of dedupeByCombo(report.templateDependent).slice(0, 20)) {
            lines.push(
              `  ≈ #${match.comboId} ${match.outcomes.join(', ') || '(no listed outcome)'}` +
                ` · template requirements unverifiable from a list` +
                `${(match.variantCount ?? 1) > 1 ? ` · ${match.variantCount} variants` : ''}` +
                ` — ${match.sourceUrl}`,
            );
          }
          if (report.templateDependent.length > 20) {
            lines.push(
              `  … and ${report.templateDependent.length - 20} more template-dependent combo(s) (--json for the full list)`,
            );
          }
          for (const match of dedupeByCombo(report.missingOne).slice(0, 20)) {
            lines.push(
              `  −1 #${match.comboId} · missing: ${match.missing.join(', ')} — ${match.sourceUrl}`,
            );
          }
          if (report.missingOne.length > 20) {
            lines.push(
              `  … and ${report.missingOne.length - 20} more missing-one combo(s) (--json for the full list)`,
            );
          }
          for (const match of report.unresolved) {
            lines.push(`  ? #${match.comboId} · cannot verify from this list — ${match.sourceUrl}`);
          }
          if (externalSummary !== null) {
            lines.push(
              `External: ${externalSummary.cached ? 'cached' : 'fetched'} ${externalSummary.fetchedAt}` +
                ` · bracket tag ${externalSummary.bracketTag ?? 'unknown'}` +
                ` · ${externalSummary.relevantCount} relevant combo(s)`,
            );
          }
          for (const warning of warnings) {
            lines.push(`warning: ${warning}`);
          }
          print(lines.join('\n'));
          return 0;
        } finally {
          closeDatabase(handle);
        }
      });
    });
}

export function registerCombos(program: Command): void {
  const combos = program
    .command('combos')
    .description(
      'Combo discovery (PLAN.md §11): match decks against the local Spellbook dataset; external analysis is opt-in',
    );
  registerCombosStatus(program, combos);
  registerCombosSync(program, combos);
  registerCombosDeck(program, combos);
}
