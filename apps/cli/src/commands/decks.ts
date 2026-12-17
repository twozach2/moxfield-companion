import type { Command } from 'commander';
import type { DecksListReport } from '@moxfield-companion/contracts';
import { getLibrarySummaries } from '@moxfield-companion/sync';
import { pad, print, printJson, runCommand } from '../io.js';
import { withDatabase } from '../context.js';

function formatList(report: DecksListReport): string {
  const header =
    pad('KEY', 20) +
    pad('NAME', 30) +
    pad('FORMAT', 11) +
    pad('STATUS', 12) +
    pad('BR', 3) +
    pad('CARDS', 6) +
    pad('REVS', 5) +
    'LAST SEEN';
  const lines = [header];
  for (const deck of report.decks) {
    lines.push(
      pad(deck.externalId, 20) +
        pad(deck.name, 30) +
        pad(deck.format ?? '(none)', 11) +
        pad(deck.status, 12) +
        pad(deck.targetBracket === null ? '-' : String(deck.targetBracket), 3) +
        pad(deck.status === 'placeholder' ? '-' : String(deck.mainCount), 6) +
        pad(String(deck.revisionCount), 5) +
        (deck.lastSeenAt ?? '-'),
    );
  }
  if (report.decks.length === 0) {
    lines.push('(no decks; import a manifest with `companion import --manifest <path>`)');
  } else {
    lines.push(`${report.decks.length} deck(s)`);
  }
  return lines.join('\n');
}

export function registerDecks(program: Command): void {
  const decks = program.command('decks').description('Inspect the imported deck library');
  decks
    .command('list')
    .description('List cached deck metadata, freshness and coverage')
    .option('--format <format>', 'filter by deck format (e.g. commander)')
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as { format?: string; json: boolean };
        return withDatabase(program, (handle) => {
          const decksFound = getLibrarySummaries(handle, { format: opts.format });
          const report: DecksListReport = {
            schemaVersion: 1,
            command: 'decks-list',
            ok: true,
            decks: decksFound,
            warnings: [],
          };
          if (opts.json) {
            printJson(report);
          } else {
            print(formatList(report));
          }
          return 0;
        });
      }),
    );
}
