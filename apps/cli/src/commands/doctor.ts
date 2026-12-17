import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import type { DoctorReport } from '@moxfield-companion/contracts';
import { providerBlocked } from '@moxfield-companion/domain';
import { MoxfieldProvider, fetchTransport } from '@moxfield-companion/providers';
import {
  catalogStatus,
  getSetting,
  listDecks,
  closeDatabase,
  migrationsApplied,
  openDatabase,
} from '@moxfield-companion/storage';
import { loadConfig, resolveMoxfieldRuntime } from '../config.js';
import { loadRuleset } from '../rulesets.js';
import { print, printJson, runCommand } from '../io.js';

export function registerDoctor(program: Command): void {
  program
    .command('doctor')
    .description(
      'Validate local configuration, database and ruleset status; no network unless --live',
    )
    .option(
      '--live',
      'perform ONE approved smoke request (requires approval metadata; nothing is stored)',
      false,
    )
    .option('--deck-id <id>', 'deck public id for the --live smoke request (PLAN.md §2.5)')
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(async () => {
        const opts = options as { live: boolean; deckId?: string; json: boolean };
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const runtime = resolveMoxfieldRuntime();
        const databasePath = path.resolve(config.databasePath);
        const exists = fs.existsSync(databasePath);
        let migrationsOk = false;
        let deckCount = 0;
        let expectedDeckCount: number | null = null;
        const warnings: string[] = [];
        if (!exists) {
          warnings.push(
            `database not found at ${databasePath}; run \`pnpm db:migrate\` or any command to create it`,
          );
        } else {
          const handle = openDatabase(databasePath, { migrate: false });
          try {
            migrationsOk = migrationsApplied(handle);
            if (!migrationsOk) {
              warnings.push('migrations have not been applied; run `pnpm db:migrate`');
            } else {
              deckCount = listDecks(handle.db).length;
              const raw = getSetting(handle.db, 'expectedDeckCount');
              if (raw !== undefined) {
                const parsed = Number.parseInt(raw, 10);
                if (Number.isInteger(parsed)) {
                  expectedDeckCount = parsed;
                }
              }
              if (expectedDeckCount === null) {
                warnings.push(
                  'no expectedDeckCount recorded; import a manifest that declares one to enable coverage checks',
                );
              }
            }
          } finally {
            closeDatabase(handle);
          }
        }

        // Ruleset + catalog readiness (PLAN.md §13.1: doctor validates
        // ruleset status; no network involved).
        let rulesetStatus: DoctorReport['rulesetStatus'] = 'not-loaded';
        let rulesetId: string | null = null;
        let rulesetVerified: boolean | null = null;
        let catalogVersionId: string | null = null;
        try {
          const loaded = loadRuleset(config.rulesetsDir, config.rulesetId);
          rulesetStatus = loaded.ruleset.status;
          rulesetId = loaded.ruleset.id;
          rulesetVerified = loaded.verified;
          if (!loaded.verified) {
            warnings.push(
              `ruleset "${loaded.ruleset.id}" is a ${loaded.ruleset.status} ruleset awaiting human review; audits require --allow-draft until it is reviewed`,
            );
          }
        } catch (cause) {
          warnings.push(`ruleset "${config.rulesetId}" not usable: ${(cause as Error).message}`);
        }
        if (exists && migrationsOk) {
          const handle = openDatabase(databasePath, { migrate: false });
          try {
            // Doctor is a diagnostic: an unreadable catalog is a warning,
            // never a crash (PLAN.md §13.1).
            let catalogChecked = false;
            try {
              catalogVersionId = catalogStatus(handle.db).activeVersion?.id ?? null;
              catalogChecked = true;
            } catch (cause) {
              warnings.push(`catalog status unavailable: ${(cause as Error).message}`);
            }
            if (catalogChecked && catalogVersionId === null) {
              warnings.push(
                'no active catalog version; audit resolution will report cards as unresolved (import Scryfall bulk data)',
              );
            }
          } finally {
            closeDatabase(handle);
          }
        }

        const buildReport = (liveResult: DoctorReport['live']): DoctorReport => ({
          schemaVersion: 1,
          command: 'doctor',
          ok:
            exists &&
            migrationsOk &&
            rulesetStatus !== 'not-loaded' &&
            (liveResult === null || liveResult.ok),
          databasePath,
          databaseReady: exists && migrationsOk,
          migrationsApplied: migrationsOk,
          deckCount,
          expectedDeckCount,
          rulesetStatus,
          rulesetId,
          rulesetVerified,
          catalogVersionId,
          providers: {
            moxfield: runtime.state,
            scryfall: 'disabled',
            spellbook: 'disabled',
            mcp: 'disabled',
          },
          live: liveResult,
          warnings,
        });

        const emit = (report: DoctorReport): void => {
          if (opts.json) {
            printJson(report);
          } else {
            const lines = [
              `Database: ${report.databasePath}`,
              `Migrations applied: ${report.migrationsApplied ? 'yes' : 'no'}`,
              `Decks stored: ${report.deckCount}`,
              `Expected deck count (reconciliation target): ${report.expectedDeckCount ?? 'not recorded'}`,
              `Ruleset: ${report.rulesetStatus}${report.rulesetId ? ` (${report.rulesetId})` : ''}${report.rulesetVerified === false ? ' — draft, audits require --allow-draft' : ''}`,
              `Catalog: ${report.catalogVersionId ?? 'none'}`,
              `Providers: moxfield ${report.providers.moxfield} · scryfall/spellbook/mcp disabled`,
              ...(report.live === null
                ? []
                : [`Live smoke: ${report.live.outcome} — ${report.live.message}`]),
              ...report.warnings.map((warning) => `warning: ${warning}`),
            ];
            print(lines.join('\n'));
          }
        };

        if (!opts.live) {
          const report = buildReport(null);
          emit(report);
          return report.ok ? 0 : 3;
        }

        // --live: exactly one approved smoke request per PLAN.md §2.5; the
        // response is validated and discarded — never persisted.
        if (opts.deckId === undefined) {
          throw providerBlocked(
            '--live requires --deck-id <publicId> for the single approved smoke request',
          );
        }
        if (runtime.state !== 'approved') {
          const report = buildReport({
            attempted: true,
            ok: false,
            outcome: 'blocked',
            message:
              runtime.reason ??
              'MOXFIELD_ENABLED=false; enabling requires written provider permission (MOXFIELD_ACCESS_APPROVED), an approved User-Agent, and the account username',
          });
          emit(report);
          return 4;
        }
        const adapter = runtime.adapter;
        if (adapter === null) {
          throw providerBlocked('approved Moxfield runtime is missing its adapter configuration');
        }
        try {
          const provider = new MoxfieldProvider(adapter, fetchTransport());
          const normalized = await provider.fetchDeck(opts.deckId);
          const report = buildReport({
            attempted: true,
            ok: true,
            outcome: 'deck-fetched',
            message: `validated deck "${normalized.name}" against the candidate schema (${normalized.slots.length} slots); response discarded, nothing stored`,
          });
          emit(report);
          return 0;
        } catch (cause) {
          const report = buildReport({
            attempted: true,
            ok: false,
            outcome: 'error',
            message: cause instanceof Error ? cause.message : String(cause),
          });
          emit(report);
          return 4;
        }
      }),
    );
}
