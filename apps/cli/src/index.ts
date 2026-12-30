#!/usr/bin/env node
import { AppError } from '@moxfield-companion/domain';
import { CommanderError } from 'commander';
import { diagnostic, flushOutput } from './io.js';
import { buildProgram } from './program.js';

const program = buildProgram();

await program.parseAsync(process.argv).catch((error: unknown) => {
  if (error instanceof AppError) {
    diagnostic(`error [${error.code}]: ${error.message}`);
    process.exitCode = error.exitCode;
  } else if (error instanceof CommanderError) {
    // Parse-time failures are invalid input; help/version keep exit 0.
    if (error.exitCode !== 0) {
      diagnostic(`error: ${error.message}`);
    }
    process.exitCode = error.exitCode === 0 ? 0 : 2;
  } else {
    diagnostic(
      `internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    process.exitCode = 5;
  }
});
await flushOutput();
