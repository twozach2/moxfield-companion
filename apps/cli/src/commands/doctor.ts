import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import type { DoctorReport } from '@moxfield-companion/contracts';
import {
  getSetting,
  listDecks,
  closeDatabase,
  migrationsApplied,
  openDatabase,
} from '@moxfield-companion/storage';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';

export function registerDoctor(program: Command): void {
  program
    .command('doctor')
    .description('Validate local configuration, database and ruleset status; no network access')
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as { json: boolean };
        const config = loadConfig(program.opts<{ db?: string }>().db);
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
        const report: DoctorReport = {
          schemaVersion: 1,
          command: 'doctor',
          ok: exists && migrationsOk,
          databasePath,
          databaseReady: exists && migrationsOk,
          migrationsApplied: migrationsOk,
          deckCount,
          expectedDeckCount,
          rulesetStatus: 'not-loaded',
          providers: {
            moxfield: 'disabled',
            scryfall: 'disabled',
            spellbook: 'disabled',
            mcp: 'disabled',
          },
          warnings,
        };
        if (opts.json) {
          printJson(report);
        } else {
          const lines = [
            `Database: ${databasePath}`,
            `Migrations applied: ${migrationsOk ? 'yes' : 'no'}`,
            `Decks stored: ${deckCount}`,
            `Expected deck count (reconciliation target): ${expectedDeckCount ?? 'not recorded'}`,
            'Ruleset: not loaded (arrives in M2)',
            'Providers: moxfield/scryfall/spellbook/mcp all disabled (no network in M1)',
            ...warnings.map((warning) => `warning: ${warning}`),
          ];
          print(lines.join('\n'));
        }
        return report.ok ? 0 : 3;
      }),
    );
}
