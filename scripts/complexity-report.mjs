/**
 * Complexity debt ratchet (AGENTS.md "Conventions").
 *
 * Prints the per-function cyclomatic complexity histogram for all package
 * and app sources, then enforces two ceilings:
 *
 *   1. MAX_ALLOWED - no function may be more complex than the worst
 *      function that exists today (audit.ts auditDeck, 108).
 *   2. DEBT_BUDGET - the inventory of functions over DEBT_LEVEL may not
 *      grow. Complexity debt can only be paid down, never added to: a new
 *      function over DEBT_LEVEL must come with a refactor that retires an
 *      existing one.
 *
 * Tighten both numbers as refactors land; never raise them to land a
 * change.
 */
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';

const MAX_ALLOWED = 110;
const DEBT_LEVEL = 25;
const DEBT_BUDGET = 15;

const PATTERNS = ['packages/**/src/**/*.ts', 'apps/**/src/**/*.ts'];

const eslint = new ESLint({
  overrideConfigFile: true,
  overrideConfig: {
    files: PATTERNS,
    languageOptions: { parser: tseslint.parser },
    rules: { complexity: ['error', 5] },
  },
});

const results = await eslint.lintFiles(PATTERNS);
if (results.length === 0) {
  console.error('complexity-report: no files linted - run from the repository root');
  process.exit(1);
}

const rows = [];
for (const result of results) {
  for (const message of result.messages) {
    const match = /complexity of (\d+)/.exec(message.message);
    if (match) {
      rows.push({
        complexity: Number(match[1]),
        file: result.filePath.replace(/^.*moxfield-companion[\\/]/, ''),
        line: message.line,
      });
    }
  }
}
rows.sort((a, b) => b.complexity - a.complexity);

console.log('Cyclomatic complexity histogram (functions):');
for (const level of [10, 15, 20, 25, 30, 40, 50, 100]) {
  console.log(
    `  over ${String(level).padStart(3)}: ${rows.filter((r) => r.complexity > level).length}`,
  );
}
console.log('Worst functions:');
for (const row of rows.slice(0, 10)) {
  console.log(`  ${String(row.complexity).padStart(4)}  ${row.file}:${row.line}`);
}

const failures = [];
const worst = rows[0]?.complexity ?? 0;
if (worst > MAX_ALLOWED) {
  failures.push(
    `max complexity ${worst} exceeds the ceiling ${MAX_ALLOWED} (${rows
      .filter((r) => r.complexity > MAX_ALLOWED)
      .map((r) => `${r.file}:${r.line}`)
      .join(', ')})`,
  );
}
const debt = rows.filter((r) => r.complexity > DEBT_LEVEL);
if (debt.length > DEBT_BUDGET) {
  failures.push(
    `${debt.length} functions over complexity ${DEBT_LEVEL} exceed the debt budget ${DEBT_BUDGET} (ratchet: refactor one before adding another)`,
  );
  for (const row of debt) {
    console.error(`  ${String(row.complexity).padStart(4)}  ${row.file}:${row.line}`);
  }
}

if (failures.length > 0) {
  console.error('complexity ratchet FAILED:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `complexity ratchet OK: max ${worst} (ceiling ${MAX_ALLOWED}), ${debt.length} functions over ${DEBT_LEVEL} (budget ${DEBT_BUDGET})`,
);
