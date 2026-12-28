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
    reporters: 'default',
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts', 'apps/*/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/dist/**', '**/*.config.ts', '**/*.d.ts'],
      // Thresholds are enforced in CI via `pnpm test:coverage`; they are set
      // with headroom below the measured baseline so agent-authored changes
      // must maintain, not just preserve, coverage. Raise them as coverage
      // grows; never lower them to land a change.
      thresholds: {
        lines: 60,
        functions: 60,
        branches: 50,
        statements: 60,
      },
    },
  },
});
