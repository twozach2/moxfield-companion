import { AppError } from '@moxfield-companion/domain';

type Writer = (text: string) => void;

let writeOut: Writer = (text) => process.stdout.write(text);
let writeErr: Writer = (text) => process.stderr.write(text);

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
  writeOut = (text) => process.stdout.write(text);
  writeErr = (text) => process.stderr.write(text);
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
