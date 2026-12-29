import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { resetOutputWriters, setOutputWriters } from './io.js';
import { buildProgram } from './program.js';

/**
 * Hermetic gate defaults for CLI tests: the developer's real .env
 * (gitignored) must not leak in. dotenv only fills variables that are
 * still unset, so stubbing these defaults pins the offline posture for
 * every test; individual tests override afterwards with their own
 * vi.stubEnv calls.
 */
export function stubHermeticGateDefaults(): void {
  vi.stubEnv('MOXFIELD_ENABLED', 'false');
  vi.stubEnv('MOXFIELD_ACCESS_APPROVED', 'false');
  vi.stubEnv('MOXFIELD_APPROVED_USER_AGENT', '');
  vi.stubEnv('MOXFIELD_USERNAME', '');
  vi.stubEnv('MOXFIELD_REQUESTS_PER_MINUTE', '12');
  vi.stubEnv('MOXFIELD_BASE_URL', 'https://api2.moxfield.com');
}

export interface RunResult {
  out: string;
  err: string;
  exitCode: number;
}

/** Runs the in-process CLI program against one database path. */
export async function runCli(dbPath: string, args: string[]): Promise<RunResult> {
  let out = '';
  let err = '';
  setOutputWriters(
    (text) => {
      out += text;
    },
    (text) => {
      err += text;
    },
  );
  const program = buildProgram();
  try {
    await program.parseAsync(['--db', dbPath, ...args], { from: 'user' });
  } finally {
    resetOutputWriters();
  }
  const exitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
  process.exitCode = 0;
  return { out, err, exitCode };
}

const tempDirs: string[] = [];

/** Registers a hermetic temp dir removed by `cleanTempDirs`. */
export function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** afterEach cleanup for every temp dir made by `makeTempDir`. */
export function cleanTempDirs(): void {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
