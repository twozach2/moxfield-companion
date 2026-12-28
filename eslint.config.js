import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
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
  {
    files: ['*.js', '**/*.js'],
    extends: [...tseslint.configs.recommended],
  },
);
