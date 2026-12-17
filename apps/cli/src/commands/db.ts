import type { Command } from 'commander';
import { print, printJson, runCommand } from '../io.js';
import { withDatabase } from '../context.js';

export function registerDb(program: Command): void {
  const db = program.command('db').description('Database operations');
  db.command('migrate')
    .description(
      'Apply pending SQL migrations (also runs automatically when other commands open the database)',
    )
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as { json: boolean };
        return withDatabase(program, (handle, config) => {
          if (opts.json) {
            printJson({
              schemaVersion: 1,
              command: 'db-migrate',
              ok: true,
              databasePath: config.databasePath,
              migrationsApplied: true,
            });
          } else {
            print(`Database ready at ${config.databasePath} (migrations applied)`);
          }
          return 0;
        });
      }),
    );
}
