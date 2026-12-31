import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      'apps/web/.desktop-prep-*/**',
      'apps/web/.desktop-stage/**',
      'apps/web/src-tauri/target/**',
      'coverage/**',
      'data/**',
      'exports/**',
      'fixtures/**',
    ],
  },
  {
    // Application sources get the full type-aware rule set.
    files: ['packages/**/src/**/*.ts', 'apps/**/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/naming-convention': [
        'error',
        {
          // Quoted names that are not identifier-like at all (HTTP header
          // names such as 'User-Agent', display-key maps such as 'maybe
          // board') carry no convention and are exempt.
          selector: ['objectLiteralProperty', 'typeProperty'],
          modifiers: ['requiresQuotes'],
          format: null,
        },
        {
          // Imported bindings may follow the exporting library's own name
          // (e.g. { Database } from better-sqlite3).
          selector: 'import',
          format: ['camelCase', 'PascalCase'],
        },
        {
          selector: 'default',
          format: ['camelCase'],
          leadingUnderscore: 'allow',
          trailingUnderscore: 'allow',
        },
        {
          // Module-level constants use UPPER_CASE (e.g. LEASE_TTL_MS);
          // exported schema/registry objects may use PascalCase.
          selector: 'variable',
          format: ['camelCase', 'UPPER_CASE', 'PascalCase'],
          leadingUnderscore: 'allow',
        },
        {
          selector: 'parameter',
          format: ['camelCase'],
          leadingUnderscore: 'allow',
        },
        {
          selector: 'function',
          format: ['camelCase'],
        },
        {
          selector: 'method',
          format: ['camelCase'],
        },
        {
          selector: 'typeLike',
          format: ['PascalCase'],
        },
        {
          selector: 'enumMember',
          format: ['PascalCase'],
        },
        {
          // Boundary shapes mirror external schemas: object-literal keys may
          // keep Scryfall/Moxfield wire casing (oracle_id, scryfall_id).
          selector: 'objectLiteralProperty',
          format: ['camelCase', 'PascalCase', 'UPPER_CASE', 'snake_case'],
          leadingUnderscore: 'allow',
        },
        {
          // Raw SQL row shapes (db.all<{...}> generics, raw prepare().all()
          // row types) mirror SQLite column names in snake_case and are
          // mapped into camelCase domain types at the repository boundary.
          selector: 'typeProperty',
          format: ['camelCase', 'PascalCase', 'snake_case'],
          leadingUnderscore: 'allow',
        },
      ],
      // Per-function cyclomatic ceiling. Calibrated at the current worst
      // (audit.ts auditDeck, 108): no function may become more complex than
      // the worst that exists today. `pnpm complexity:check` adds the CI
      // debt ratchet (functions over 25 may not grow) and prints the full
      // histogram every run; tighten both as refactors land.
      complexity: ['error', 110],
      // File-size ceiling, measured in code lines (blank lines and comments
      // excluded). Calibrated at the current worst source file; prevents new
      // files from growing past the point where they stop being reviewable.
      'max-lines': ['error', { max: 1500, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    // Fakes in tests implement async interfaces (transports, providers,
    // clocks) without awaiting anything.
    files: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    // Build/tooling configs are typechecked via tsconfig.tooling.json but are
    // outside every composite project, so lint them without type information.
    files: ['**/*.config.ts'],
    extends: [...tseslint.configs.recommended],
  },
  // Layer boundaries (AGENTS.md): dependencies point strictly downward
  // (cli -> sync/analysis/providers/simulation -> storage/contracts -> domain)
  // and nothing depends on the CLI transport. These rules enforce the
  // declared dependency graph of each workspace package; without them the
  // vitest path alias would silently resolve undeclared cross-imports in
  // tests, and packages could reach sideways or upward.
  {
    files: ['packages/domain/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@moxfield-companion/analysis',
                '@moxfield-companion/cli',
                '@moxfield-companion/contracts',
                '@moxfield-companion/providers',
                '@moxfield-companion/simulation',
                '@moxfield-companion/storage',
                '@moxfield-companion/sync',
              ],
              message:
                'packages/domain is a pure leaf package: it depends on nothing in this workspace (AGENTS.md).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/contracts/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@moxfield-companion/analysis',
                '@moxfield-companion/cli',
                '@moxfield-companion/providers',
                '@moxfield-companion/simulation',
                '@moxfield-companion/storage',
                '@moxfield-companion/sync',
              ],
              message: 'packages/contracts may depend only on domain (AGENTS.md layer rules).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/analysis/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@moxfield-companion/cli',
                '@moxfield-companion/providers',
                '@moxfield-companion/simulation',
                '@moxfield-companion/storage',
                '@moxfield-companion/sync',
              ],
              message:
                'packages/analysis is pure: it may depend only on contracts and domain (AGENTS.md layer rules).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/providers/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@moxfield-companion/analysis',
                '@moxfield-companion/cli',
                '@moxfield-companion/simulation',
                '@moxfield-companion/storage',
                '@moxfield-companion/sync',
              ],
              message:
                'packages/providers may depend only on contracts and domain (AGENTS.md layer rules).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/storage/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@moxfield-companion/analysis',
                '@moxfield-companion/cli',
                '@moxfield-companion/providers',
                '@moxfield-companion/simulation',
                '@moxfield-companion/sync',
              ],
              message:
                'packages/storage may depend only on contracts and domain (AGENTS.md layer rules).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/simulation/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@moxfield-companion/analysis',
                '@moxfield-companion/cli',
                '@moxfield-companion/providers',
                '@moxfield-companion/sync',
              ],
              message:
                'packages/simulation may depend only on contracts, domain and storage (AGENTS.md layer rules).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/sync/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@moxfield-companion/analysis',
                '@moxfield-companion/cli',
                '@moxfield-companion/simulation',
              ],
              message:
                'packages/sync may depend only on contracts, domain, providers and storage (AGENTS.md layer rules).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['*.js', '**/*.js'],
    extends: [...tseslint.configs.recommended],
  },
);
