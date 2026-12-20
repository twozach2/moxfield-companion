import { Command } from 'commander';
import { APP_VERSION } from '@moxfield-companion/contracts';
import { registerImport } from './commands/import.js';
import { registerDecks } from './commands/decks.js';
import { registerDeck } from './commands/deck.js';
import { registerExport } from './commands/export.js';
import { registerSync } from './commands/sync.js';
import { registerCatalog } from './commands/catalog.js';
import { registerAudit } from './commands/audit.js';
import { registerDb } from './commands/db.js';
import { registerDoctor } from './commands/doctor.js';
import { registerGauntlet } from './commands/gauntlet.js';
import { registerCombos } from './commands/combos.js';

/**
 * Build the CLI program. `exitOverride` makes parse-time failures throw
 * CommanderError instead of process.exit, which keeps automated callers
 * (tests, embedding tools) in control of the process.
 */
export function buildProgram(): Command {
  const program = new Command();
  program
    .name('companion')
    .description(
      'Local-first, read-only MTG Commander deck archive and analysis companion.\n' +
        'M2 scope: local import, revisions, diffs, card catalog, ruleset audits, portable export.',
    )
    .version(APP_VERSION)
    .exitOverride()
    .option(
      '--db <path>',
      'override the database path (defaults to DATABASE_PATH or ./data/companion.sqlite)',
    );

  registerImport(program);
  registerDecks(program);
  registerDeck(program);
  registerExport(program);
  registerSync(program);
  registerCatalog(program);
  registerAudit(program);
  registerDb(program);
  registerDoctor(program);
  registerGauntlet(program);
  registerCombos(program);
  return program;
}
