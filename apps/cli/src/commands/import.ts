import type { Command } from 'commander';
import { invalidInput, type Visibility } from '@moxfield-companion/domain';
import type { DeckImportOutcome, ImportReport } from '@moxfield-companion/contracts';
import { runExportImport, runFileImport, runManifestImport } from '@moxfield-companion/sync';
import { print, printJson, runCommand } from '../io.js';
import { withDatabase } from '../context.js';

const VISIBILITIES: Visibility[] = ['public', 'unlisted', 'private', 'unknown'];

const STATUS_MARKS: Record<DeckImportOutcome['status'], string> = {
  imported: '✓',
  unchanged: '=',
  placeholder: '·',
  failed: '✗',
};

export function formatImportReport(report: ImportReport): string {
  const lines: string[] = [];
  lines.push(report.dryRun ? 'Import preview (dry run; nothing written)' : 'Import report');
  for (const deck of report.decks) {
    const mark = STATUS_MARKS[deck.status];
    const detail =
      deck.status === 'failed'
        ? `failed: ${deck.error ?? 'unknown error'}`
        : `${deck.revisionCount} revision(s), ${deck.cardCount} cards, ${deck.unresolvedCount} unresolved`;
    lines.push(`  ${mark} ${deck.localKey}  ${deck.status}  ${detail}`);
    for (const warning of deck.warnings) {
      const at = warning.line === null ? '' : `[line ${warning.line}] `;
      lines.push(`      warning: ${at}${warning.message}`);
    }
  }
  lines.push(
    `Summary: ${report.deckCount} deck(s): ${report.importedCount} imported, ` +
      `${report.unchangedCount} unchanged, ${report.placeholderCount} placeholder, ` +
      `${report.failedCount} failed`,
  );
  if (report.expectedDeckCount !== null) {
    lines.push(`Declared expectedDeckCount: ${report.expectedDeckCount}`);
  }
  for (const warning of report.warnings) {
    const at = warning.line === null ? '' : `[line ${warning.line}] `;
    lines.push(`warning: ${at}${warning.message}`);
  }
  return lines.join('\n');
}

export function registerImport(program: Command): void {
  program
    .command('import')
    .description('Import deck lists from a manifest or a single file (preview with --dry-run)')
    .option('--manifest <path>', 'project-owned import manifest (JSON)')
    .option('--file <path>', 'single deck file (plain text or CSV)')
    .option(
      '--library-export <path>',
      're-import a companion library export (restore/round-trip into this database)',
    )
    .option('--name <name>', 'deck name for --file imports')
    .option('--local-key <key>', 'stable local key for --file imports (default: file basename)')
    .option(
      '--commander <name>',
      'commander override when the file has no commander section; repeat for partners',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option('--format <format>', 'parser format: auto | text | csv', 'auto')
    .option('--visibility <visibility>', 'public | unlisted | private | unknown', 'unknown')
    .option('--dry-run', 'preview the import without writing to the database', false)
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as {
          manifest?: string;
          file?: string;
          libraryExport?: string;
          name?: string;
          localKey?: string;
          commander: string[];
          format: string;
          visibility: string;
          dryRun: boolean;
          json: boolean;
        };
        const sources = [opts.manifest, opts.file, opts.libraryExport].filter(
          (source) => source !== undefined,
        );
        if (sources.length > 1) {
          throw invalidInput('use only one of --manifest, --file or --library-export');
        }
        if (sources.length === 0) {
          throw invalidInput(
            'nothing to import: pass --manifest <path>, --file <path> or --library-export <path>',
          );
        }
        if (
          opts.manifest === undefined &&
          opts.libraryExport === undefined &&
          opts.name === undefined
        ) {
          throw invalidInput('--file imports require --name');
        }
        if (!VISIBILITIES.includes(opts.visibility as Visibility)) {
          throw invalidInput(`invalid visibility "${opts.visibility}"`);
        }
        return withDatabase(program, (handle) => {
          const report =
            opts.manifest !== undefined
              ? runManifestImport(handle, opts.manifest, { dryRun: opts.dryRun })
              : opts.libraryExport !== undefined
                ? runExportImport(handle, opts.libraryExport, { dryRun: opts.dryRun })
                : runFileImport(handle, opts.file!, {
                    dryRun: opts.dryRun,
                    name: opts.name!,
                    localKey: opts.localKey,
                    commanders: opts.commander,
                    format: 'commander',
                    visibility: opts.visibility as Visibility,
                    parserFormat: opts.format,
                  });
          if (opts.json) {
            printJson(report);
          } else {
            print(formatImportReport(report));
          }
          return report.failedCount > 0 ? 3 : 0;
        });
      }),
    );
}
