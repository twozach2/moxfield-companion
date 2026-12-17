import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { invalidInput } from '@moxfield-companion/domain';
import type { ExportReceipt } from '@moxfield-companion/contracts';
import { buildLibraryExport } from '@moxfield-companion/sync';
import { print, printJson, runCommand } from '../io.js';
import { withDatabase } from '../context.js';

function resolveOutPath(out: string, exportDir: string): string {
  if (path.isAbsolute(out) || out.includes('/') || out.includes('\\')) {
    return path.resolve(out);
  }
  return path.resolve(exportDir, out);
}

export function registerExport(program: Command): void {
  program
    .command('export')
    .description('Export the portable library snapshot (round-trippable JSON, PLAN.md §13.3)')
    .option('--format <format>', 'export format (json)', 'json')
    .option(
      '--out <path>',
      'output file; a bare filename resolves under EXPORT_DIR. Omit to print to stdout',
    )
    .option('--include-notes', 'include private notes (excluded by default)', false)
    .option('--expected-count <n>', 'override the coverage expectedCount (reconciliation target)')
    .option('--json', 'with --out: print a machine-readable receipt instead of a summary', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as {
          format: string;
          out?: string;
          includeNotes: boolean;
          expectedCount?: string;
          json: boolean;
        };
        if (opts.format !== 'json') {
          throw invalidInput(
            `unsupported export format "${opts.format}" (only json is implemented)`,
          );
        }
        let expectedCountOverride: number | undefined;
        if (opts.expectedCount !== undefined) {
          expectedCountOverride = Number.parseInt(opts.expectedCount, 10);
          if (!Number.isInteger(expectedCountOverride) || expectedCountOverride <= 0) {
            throw invalidInput(
              `--expected-count must be a positive integer, got "${opts.expectedCount}"`,
            );
          }
        }
        return withDatabase(program, (handle, config) => {
          const envelope = buildLibraryExport(handle, {
            includeNotes: opts.includeNotes,
            expectedCountOverride,
          });
          if (opts.out === undefined) {
            printJson(envelope);
            return 0;
          }
          const outPath = resolveOutPath(opts.out, config.exportDir);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, `${JSON.stringify(envelope, null, 2)}\n`);
          const revisionCount = envelope.decks.reduce(
            (sum, deck) => sum + deck.revisions.length,
            0,
          );
          const receipt: ExportReceipt = {
            schemaVersion: 1,
            command: 'export',
            ok: true,
            outPath,
            deckCount: envelope.decks.length,
            revisionCount,
            coverage: envelope.coverage,
            warnings: envelope.warnings,
          };
          if (opts.json) {
            printJson(receipt);
          } else {
            const lines = [
              `Exported ${receipt.deckCount} deck(s), ${receipt.revisionCount} revision(s) → ${outPath}`,
              `Coverage: expected ${envelope.coverage.expectedCount ?? 'unknown'}, exported ${envelope.coverage.exportedCount}, missing ${envelope.coverage.missingCount ?? 'unknown'}`,
              `Private notes: ${opts.includeNotes ? 'included' : 'excluded (default)'}`,
            ];
            for (const warning of envelope.warnings) {
              lines.push(`warning: ${warning}`);
            }
            print(lines.join('\n'));
          }
          return 0;
        });
      }),
    );
}
