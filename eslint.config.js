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
