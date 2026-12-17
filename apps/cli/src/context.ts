import type { Command } from 'commander';
import { loadConfig, type CompanionConfig } from './config.js';
import { closeDatabase, openDatabase, type DatabaseHandle } from '@moxfield-companion/storage';

/** Open (and auto-migrate) the configured database, guaranteeing closure. */
export function withDatabase<T>(
  program: Command,
  fn: (handle: DatabaseHandle, config: CompanionConfig) => T,
): T {
  const override = program.opts<{ db?: string }>().db;
  const config = loadConfig(override);
  const handle = openDatabase(config.databasePath);
  try {
    return fn(handle, config);
  } finally {
    closeDatabase(handle);
  }
}
