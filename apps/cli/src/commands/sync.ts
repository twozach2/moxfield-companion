import type { Command } from 'commander';
import { invalidInput, providerBlocked } from '@moxfield-companion/domain';
import type { SyncReport } from '@moxfield-companion/contracts';
import { dryRunSyncReport, runSync, SYNC_SOURCES } from '@moxfield-companion/sync';
import { closeDatabase, openDatabase } from '@moxfield-companion/storage';
import {
  fetchTransport,
  MoxfieldProvider,
  MOXFIELD_MAX_REQUESTS_PER_MINUTE,
} from '@moxfield-companion/providers';
import { loadConfig, resolveMoxfieldRuntime } from '../config.js';
import { print, printJson, runCommand } from '../io.js';

const EXIT_FOR_STATUS: Record<SyncReport['status'], number> = {
  complete: 0,
  partial: 3,
  blocked: 4,
  failed: 5,
};

export function formatSyncReport(report: SyncReport): string {
  const lines: string[] = [
    `Sync ${report.status}${report.dryRun ? ' (dry run)' : ''} — source ${report.source}` +
      (report.runId === null ? '' : ` · run ${report.runId}`),
    `Discovered: ${report.discoveredCount} · pages: ${report.pagesFetched}`,
    `Decks: ${report.fetchedCount} fetched, ${report.unchangedCount} unchanged, ` +
      `${report.skippedCount} skipped, ${report.failedCount} failed, ${report.notSeenCount} not seen`,
  ];
  for (const warning of report.warnings) {
    lines.push(`warning: ${warning}`);
  }
  return lines.join('\n');
}

export function registerSync(program: Command): void {
  program
    .command('sync')
    .description('Explicit upstream read sync (refused without documented provider permission)')
    .requiredOption('--source <source>', `sync source; implemented: ${SYNC_SOURCES.join(', ')}`)
    .option('--dry-run', 'local plan only; no upstream requests, no mutation', false)
    .option('--max-pages <n>', 'cap discovery pages for this run')
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(async () => {
        const opts = options as {
          source: string;
          dryRun: boolean;
          maxPages?: string;
          json: boolean;
        };
        if (!SYNC_SOURCES.includes(opts.source as (typeof SYNC_SOURCES)[number])) {
          throw invalidInput(
            `unsupported sync source "${opts.source}" (implemented: ${SYNC_SOURCES.join(', ')})`,
          );
        }
        let maxPagesOverride: number | undefined;
        if (opts.maxPages !== undefined) {
          maxPagesOverride = Number.parseInt(opts.maxPages, 10);
          if (!Number.isInteger(maxPagesOverride) || maxPagesOverride <= 0) {
            throw invalidInput(`--max-pages must be a positive integer, got "${opts.maxPages}"`);
          }
        }
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const runtime = resolveMoxfieldRuntime();

        if (opts.dryRun) {
          const warnings =
            runtime.state === 'disabled'
              ? ['MOXFIELD_ENABLED=false: a live run would be refused']
              : runtime.state === 'blocked'
                ? [runtime.reason ?? 'moxfield runtime is blocked']
                : [];
          const handle = openDatabase(config.databasePath);
          try {
            const report = dryRunSyncReport(handle, opts.source, warnings);
            if (opts.json) {
              printJson(report);
            } else {
              print(formatSyncReport(report));
            }
            return 0;
          } finally {
            closeDatabase(handle);
          }
        }

        if (runtime.state !== 'approved') {
          throw providerBlocked(
            runtime.reason ??
              'live sync requires MOXFIELD_ENABLED=true plus written provider permission recorded via MOXFIELD_ACCESS_APPROVED, an approved User-Agent, and the account username',
          );
        }
        const maxPages = maxPagesOverride ?? runtime.maxPages;
        const handle = openDatabase(config.databasePath);
        try {
          const provider = new MoxfieldProvider(runtime.adapter!, fetchTransport());
          const report = await runSync(handle, provider, {
            requestsPerMinute: runtime.requestsPerMinute,
            // Provider-stated ceiling (docs/access-policy.md): never faster
            // than 1 request/second regardless of configuration.
            maxRequestsPerMinute: MOXFIELD_MAX_REQUESTS_PER_MINUTE,
            pageSize: runtime.pageSize,
            maxPages,
          });
          if (opts.json) {
            printJson(report);
          } else {
            print(formatSyncReport(report));
          }
          return EXIT_FOR_STATUS[report.status];
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}
