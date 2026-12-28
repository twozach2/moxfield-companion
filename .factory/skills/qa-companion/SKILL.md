---
name: qa-companion
description: >-
  Deterministic, offline QA workflow for the moxfield-companion monorepo:
  the exact validation gates to run before declaring work done, their
  calibrated thresholds, and the known Windows-only failure set.
---

# QA workflow — moxfield-companion

Run gates in this order from the repository root (Windows: use
`npx -y pnpm@12.29.0` if `pnpm` is not on PATH):

1. `pnpm lint` — ESLint, includes the dependency-graph and naming rules.
2. `pnpm format:check` — prettier; on Windows a CRLF checkout can
   produce phantom diffs from the lint-staged hook. Run
   `git restore .` only on files git reports as modified that you did
   not intend to change (autocrlf artifact), or commit from a clean tree.
3. `pnpm knip` — no unused dependencies/exports/files.
4. `pnpm pkgs:check` — manypkg workspace consistency.
5. `pnpm complexity:check` — over-25 cyclomatic inventory must not grow
   (budget 15); `pnpm dup:check` — jscpd ≤ 4%.
6. `pnpm check:todos` — TODO/FIXME markers (policy: PLAN.md §13) each
   carry their tracker on the same line (#123, PLAN.md, ADR-xxxx).
   Gate order matters: build before docs:check; stage before check:todos
   because the scanner reads `git ls-files` (tracked files only).
7. `pnpm check:agents-md` — AGENTS.md links and commands must match the repo.
8. `pnpm build` — `tsc -b`; this is also the typecheck.
9. `pnpm docs:check` — `docs/cli-reference.md` matches the commander tree.
10. `pnpm test:coverage` — thresholds in `vitest.config.ts` are
    calibrated ~5 points below the Linux CI baseline; never lower them
    to land a change.

Expected outcome: all green on Linux CI. On Windows the suite has ~24
pre-existing environment failures (symlink/rmSync EPERM in temp-dir
cleanup) — do not "fix" these by weakening cleanup; verify on CI
instead via `gh pr checks --watch`.

Hard invariants while testing: no network (fixtures/synthetic only),
temporary SQLite databases via `openDatabase` in `os.tmpdir()` with
cleanup, regression IDs (D01…A06) referenced in test names for PLAN.md
§16.2 cases.
