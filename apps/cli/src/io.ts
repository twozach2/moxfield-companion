import { promisify } from 'node:util';
import { AppError } from '@moxfield-companion/domain';

type Writer = (text: string) => void;

const stdout: Writer = (text) => {
  process.stdout.write(text);
};
const stderr: Writer = (text) => {
  process.stderr.write(text);
};
let writeOut = stdout;
let writeErr = stderr;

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
  writeOut = stdout;
  writeErr = stderr;
}

/** Let Node handle pipe backpressure and wait for queued writes before CLI exit. */
export async function flushOutput(): Promise<void> {
  await Promise.all(
    [process.stdout, process.stderr].map(async (stream) => {
      if (stream.writableLength === 0) return;
      await promisify((done: (error?: Error | null) => void) => {
        stream.write('', done);
      })();
    }),
  );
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
