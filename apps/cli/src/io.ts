import { writeSync } from 'node:fs';
import { AppError } from '@moxfield-companion/domain';

type Writer = (text: string) => void;

// process.stdout.write is asynchronous under libuv even for regular files,
// and tsx's wrapper force-exits as soon as the last spawned child exits —
// which silently discarded the worker's final --json report. Synchronous
// fd writes close that race (PLAN.md §13.1: --json must land on stdout).
let writeOut: Writer = (text) => {
  writeSync(1, text);
};
let writeErr: Writer = (text) => {
  writeSync(2, text);
};

/** Test seam: redirect output writers; call resetOutputWriters() afterwards. */
export function setOutputWriters(out?: Writer, err?: Writer): void {
  if (out !== undefined) {
    writeOut = out;
  }
  if (err !== undefined) {
    writeErr = err;
  }
}

export function resetOutputWriters(): void {
  writeOut = (text) => {
    writeSync(1, text);
  };
  writeErr = (text) => {
    writeSync(2, text);
  };
}

/** Machine-readable JSON goes to stdout (PLAN.md §13.1). */
export function printJson(value: unknown): void {
  writeOut(`${JSON.stringify(value, null, 2)}\n`);
}

/** Human-readable output goes to stdout. */
export function print(text: string): void {
  writeOut(`${text}\n`);
}

/** Diagnostics go to stderr. */
export function diagnostic(message: string): void {
  writeErr(`${message}\n`);
}

export async function runCommand(action: () => number | Promise<number>): Promise<void> {
  try {
    const exitCode = await action();
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
  } catch (error) {
    if (error instanceof AppError) {
      diagnostic(`error [${error.code}]: ${error.message}`);
      process.exitCode = error.exitCode;
    } else {
      diagnostic(
        `internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      process.exitCode = 5;
    }
  }
}

export function pad(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}
