/**
 * Tech-debt marker policy (AGENTS.md "Conventions"; see PLAN.md §13).
 *
 * TODO/FIXME comments must reference a tracker (PLAN.md or issue #N) on
 * the same line: orphan markers fail this check, so technical debt is
 * tracked where it can be prioritized instead of lost in code comments.
 *
 * Examples that pass:
 *   // TODO(#123): cache invalidation on catalog promotion
 *   // FIXME: see PLAN.md §7.3 for the retry policy gap
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const TRACKED_EXTENSIONS = /\.(ts|js|mjs|cjs|tsx|jsx|md|yml|yaml)$/;
const MARKER = /\b(TODO|FIXME)\b/; // marker words; policy: see PLAN.md §13
const REFERENCE = /#[0-9]+|\bADR-[0-9]+|\b[A-Z][A-Z0-9_-]*\.md\b/;

const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
  .split('\n')
  .map((file) => file.trim())
  .filter((file) => TRACKED_EXTENSIONS.test(file));

const violations = [];
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (MARKER.test(line) && !REFERENCE.test(line)) {
      violations.push(`${file}:${index + 1}: ${line.trim()}`);
    }
  });
}

if (violations.length > 0) {
  console.error(
    'Untracked TODO/FIXME markers found. Reference an issue or repository document, e.g. TODO(#123): ... or FIXME: see PLAN.md §7.3:',
  );
  for (const violation of violations) {
    console.error(`  ${violation}`);
  }
  process.exit(1);
}
console.log(
  `Marker policy OK (see PLAN.md §13): ${files.length} files scanned, 0 untracked TODO/FIXME markers.`,
);
