/**
 * lint-staged configuration (used by the husky pre-commit hook and detected
 * by knip's lint-staged plugin).
 * @type {import('lint-staged').Configuration}
 */
const config = {
  ignore: ['data/**', 'exports/**', 'fixtures/**'],
  '*.{ts,js,mjs,cjs}': ['eslint --fix', 'prettier --write'],
  '*.{json,md,yml,yaml}': ['prettier --write'],
};

export default config;
