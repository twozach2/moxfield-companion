import type { Command } from 'commander';
import type { CatalogImportReport, CatalogStatusReport } from '@moxfield-companion/contracts';
import { invalidInput } from '@moxfield-companion/domain';
import { catalogStatus, importCatalog } from '@moxfield-companion/storage';
import { print, printJson, runCommand } from '../io.js';
import { withDatabase } from '../context.js';

/**
 * Catalog commands (PLAN.md §8.1): import validated Scryfall bulk files and
 * report the active catalog version. The import is atomic: either the new
 * version is promoted or the previous version stays active.
 */
export function registerCatalog(program: Command): void {
  const catalog = program
    .command('catalog')
    .description('Manage the local card catalog (Scryfall bulk imports)');

  catalog
    .command('import')
    .description(
      'Validate and atomically promote a catalog version from Scryfall bulk JSON files\n' +
        '(download e.g. https://api.scryfall.com/bulk-data/oracle-cards; no network in this command)',
    )
    .option('--oracle <path>', 'path to an "Oracle Cards" bulk JSON file')
    .option('--printings <path>', 'path to a printings bulk JSON file (e.g. "Default Cards")')
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() =>
        withDatabase(program, (handle) => {
          const opts = options as { oracle?: string; printings?: string; json: boolean };
          if (!opts.oracle && !opts.printings) {
            throw invalidInput('nothing to import: pass --oracle and/or --printings');
          }
          const summary = importCatalog(handle.db, {
            oracleFile: opts.oracle,
            printingsFile: opts.printings,
          });
          const report: CatalogImportReport = {
            schemaVersion: 1,
            command: 'catalog-import',
            ok: true,
            versionId: summary.versionId,
            source: summary.source,
            digest: summary.digest,
            cardCount: summary.cardCount,
            nameCount: summary.nameCount,
            printingCount: summary.printingCount,
            ambiguousNameCount: summary.ambiguousNameCount,
            excludedPrintingCount: summary.outsideContentCount,
            promoted: summary.promoted,
            warnings: [
              ...(summary.promoted
                ? []
                : ['this catalog version was already active; nothing was rewritten']),
              ...(summary.ambiguousNameCount > 0
                ? [
                    `${summary.ambiguousNameCount} display name(s) belong to more than one oracle card; every oracle keeps its own card row and the name index prefers the commander-legal oracle (printing and set/collector resolution reach every twin)`,
                  ]
                : []),
              ...(summary.outsideContentCount > 0
                ? [
                    `${summary.outsideContentCount} printing(s) of non-deck-content cards (tokens and similar) were excluded with their oracle cards`,
                  ]
                : []),
            ],
          };
          if (opts.json) {
            printJson(report);
            return 0;
          }
          const lines = [
            `Catalog version: ${report.versionId}`,
            `Source: ${report.source}`,
            `Oracle cards: ${report.cardCount} · names: ${report.nameCount} · printings: ${report.printingCount}`,
            ...(report.ambiguousNameCount > 0
              ? [
                  `Ambiguous display names: ${report.ambiguousNameCount} (commander-legal oracle wins the name; printing resolution reaches every twin)`,
                ]
              : []),
            ...(report.excludedPrintingCount > 0
              ? [`Excluded non-deck-content printings: ${report.excludedPrintingCount}`]
              : []),
            report.promoted
              ? 'Promoted (previous version superseded).'
              : 'Already active; nothing changed.',
          ];
          print(lines.join('\n'));
          return 0;
        }),
      ),
    );

  catalog
    .command('status')
    .description('Show the active catalog version and import history')
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() =>
        withDatabase(program, (handle) => {
          const opts = options as { json: boolean };
          const status = catalogStatus(handle.db);
          const report: CatalogStatusReport = {
            schemaVersion: 1,
            command: 'catalog-status',
            ok: status.activeVersion !== null,
            activeVersion: status.activeVersion,
            historyCount: status.historyCount,
            warnings:
              status.activeVersion === null
                ? ['no active catalog version; audit resolution will report cards as unresolved']
                : [],
          };
          if (opts.json) {
            printJson(report);
            return report.ok ? 0 : 3;
          }
          const lines = [
            status.activeVersion
              ? `Active catalog: ${status.activeVersion.id} (${status.activeVersion.kind}, imported ${status.activeVersion.importedAt})`
              : 'No active catalog version.',
            `Oracle cards: ${status.activeVersion?.cardCount ?? 0} · names: ${status.activeVersion?.nameCount ?? 0} · printings: ${status.activeVersion?.printingCount ?? 0}`,
            `Import history: ${status.historyCount} version(s)`,
          ];
          print(lines.join('\n'));
          return report.ok ? 0 : 3;
        }),
      ),
    );
}
