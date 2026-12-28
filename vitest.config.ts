import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@moxfield-companion\/([a-z-]+)$/,
        replacement: path.resolve(rootDir, 'packages/$1/src/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
    // `default` prints per-file durations in human output; `junit` persists
    // the same timing data as a machine-readable report that CI uploads as
    // an artifact, so suite duration is tracked, not just pass/fail.
    reporters: ['default', 'junit'],
    outputFile: 'coverage/junit.xml',
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts', 'apps/*/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/dist/**', '**/*.config.ts', '**/*.d.ts'],
      // Global thresholds enforced in CI via `pnpm test:coverage`. Calibrated
      // ~5 points below the measured baseline on the full Linux suite
      // (71.2 lines / 72.4 functions / 57.5 branches / 71.0 statements) so
      // moderate reworks do not fail spuriously while real coverage
      // regressions do. Raise them as coverage grows; never lower them to
      // land a change.
      thresholds: {
        lines: 67,
        functions: 68,
        branches: 53,
        statements: 66,
      },
    },
  },
});
