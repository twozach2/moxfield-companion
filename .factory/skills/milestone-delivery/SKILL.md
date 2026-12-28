---
name: milestone-delivery
description: >-
  How to ship changes in the moxfield-companion repo: branch/commit/PR
  conventions, the lint-staged hook interplay on Windows, squash-merge
  via gh, and the release-please changelog contract.
---

# Milestone delivery — moxfield-companion

Conventions (enforced by branch protection on `main`; CI check "check"
is required and strict):

- Branch: `feat/<topic>` or `chore/<topic>` from a fresh `main`.
- Commits: Conventional Commits (`feat:`, `chore:`, `fix:`), each with
  `Co-authored-by: factory-droid[bot] <138933559+factory-droid[bot]@users.noreply.github.com>`
  when an agent authored it. Release-please derives CHANGELOG.md,
  versions and GitHub Release notes from these messages — a malformed
  subject silently drops from release notes.
- The husky pre-commit hook runs lint-staged (prettier+eslint on
  staged files). On Windows with `core.autocrlf=true` the hook's
  prettier pass can leave phantom line-ending modifications: re-`git
status` before merging and `git restore` only files you did not
  touch. CI checkout is LF, so `pnpm format:check` passes there even
  when it spuriously fails locally.
- TODO/FIXME markers need a same-line tracker reference (see PLAN.md §13;
  `scripts/check-todo.mjs` enforces this, including on its own source).

Ship loop:

1. Push the branch; open the PR with `gh pr create` and fill the
   AGENTS.md-constraints checklist in the template.
2. `gh pr checks --watch` until the "check" run is green (typically
   30-60 s; a CodeQL run also appears on PRs against `main`).
3. `gh pr merge --squash --delete-branch`.
4. Verify `main` CI is green after the merge.

Milestones become releases through release-please: merged conventional
commits accumulate on a release PR; merging it tags the release and
publishes generated notes. Never hand-edit CHANGELOG.md.
