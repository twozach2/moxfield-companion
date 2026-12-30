# moxfield-companion

Local-first, **read-only** MTG Commander deck archive and analysis companion.
Implements [PLAN.md](./PLAN.md); current status: **M1 — local import/export
(shipped)**, **M2 — Scryfall catalog + reviewed ruleset audits (shipped, see
[ADR-0004](docs/adr/0004-catalog-rulesets-audit-engine.md))**, plus an
**M3-ready Moxfield sync skeleton behind fail-closed approval gates** (no
network unless written provider permission is recorded in configuration — see
[ADR-0003](docs/adr/0003-moxfield-sync-skeleton-behind-approval-gate.md)).

Moxfield remains the editing experience. This tool stores a local snapshot of
your deck library, keeps immutable revision history, computes deterministic
diffs, audits decks against dated Commander rulesets, and exports a portable
JSON snapshot. It never writes to Moxfield.

## Status

| Milestone                                               | State                                                  |
| ------------------------------------------------------- | ------------------------------------------------------ |
| M1 — workspace, importer, revisions, CLI, export        | **done**                                               |
| M2 — Scryfall catalog, rulesets, legality/bracket audit | **done** (current ruleset reviewed)                    |
| M3 — approved Moxfield sync                             | skeleton ready, live use blocked on written permission |
| M5 — MCP read tools                                     | after M3                                               |

See [docs/implementation-report-m1.md](docs/implementation-report-m1.md) for
what landed in M1 and [PLAN.md §17](./PLAN.md) for the full roadmap.

## Requirements

- Node.js 26 (LTS), [pnpm](https://pnpm.io) 12 (`npm install -g pnpm`)

## Setup

```bash
pnpm install
pnpm db:migrate      # creates ./data/companion.sqlite (gitignored)
pnpm build
pnpm test
```

Configuration is read from the environment / a local `.env` (see
[.env.example](.env.example)). The provider flags (`SCRYFALL_ENABLED`,
`SPELLBOOK_ENABLED`, `MCP_ENABLED`) must stay `false`; the loader fails
closed with exit code 2 otherwise.

### Moxfield sync (gated)

`MOXFIELD_ENABLED` defaults to `false` and nothing touches the network. Live
sync additionally requires all three of:

```bash
MOXFIELD_ACCESS_APPROVED=true        # only after Moxfield confirms permission in writing
MOXFIELD_APPROVED_USER_AGENT=...     # the User-Agent Moxfield approved
MOXFIELD_USERNAME=...                # the account to sync
```

Enabling `MOXFIELD_ENABLED=true` without those fails closed (exit 2). While
unapproved you can still plan locally:

```bash
node apps/cli/dist/index.js sync --source moxfield --dry-run
```

Quota knobs (conservative defaults, never overrides of provider policy):
`MOXFIELD_REQUESTS_PER_MINUTE=12`, `MOXFIELD_MAX_PAGES=10`,
`MOXFIELD_TIMEOUT_MS=15000`.

## Try it with the synthetic fixtures

```bash
# 1. Import a manifest with two revisions of one deck, a partner deck,
#    and a brew whose file contains malformed lines.
node apps/cli/dist/index.js import --manifest fixtures/synthetic/manifest.json

# 2. List the library.
node apps/cli/dist/index.js decks list
node apps/cli/dist/index.js decks list --format commander --json

# 3. Show a deck (boards, quantities, printings, revision info).
node apps/cli/dist/index.js deck show --id sunfall-vanguard
node apps/cli/dist/index.js deck show --id sunfall-vanguard --json

# 4. Diff two revisions: functional vs printing-only changes.
node apps/cli/dist/index.js deck diff --id sunfall-vanguard --from 1 --to 2
node apps/cli/dist/index.js deck diff --id sunfall-vanguard --functional-only

# 5. Export the portable snapshot (round-trippable, private notes excluded).
node apps/cli/dist/index.js export --format json --out exports/library.json

# 6. Restore that snapshot into a fresh database.
node apps/cli/dist/index.js --db ./data/restore-check.sqlite import --library-export exports/library.json

# 7. Health check (no network).
node apps/cli/dist/index.js doctor

# 8. Build the card catalog from downloaded Scryfall bulk files (no network
#    in the command itself; grab them from https://api.scryfall.com/bulk-data).
node apps/cli/dist/index.js catalog import \
  --oracle ~/Downloads/oracle-cards-20261217220159.json \
  --printings ~/Downloads/default-cards-20261217220159.json
node apps/cli/dist/index.js catalog status

# 9. Audit decks against the reviewed dated ruleset. The historical February
#    ruleset remains a draft and requires --allow-draft.
node apps/cli/dist/index.js audit --all --ruleset commander-2026-12-14
node apps/cli/dist/index.js audit --deck sunfall-vanguard --ruleset commander-2026-12-14 \
  --bracket 4 --json
```

Importing the same manifest twice is idempotent: revisions are deduplicated
by content hash and only the observation chronology grows.

## Command reference

| Command                               | Behavior                                                                                                                                              |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `import --manifest <path>`            | Validate, preview (`--dry-run`), then import deck files referenced by a manifest                                                                      |
| `import --file <path>`                | Import one text/CSV deck; requires `--name`; `--commander` repeatable                                                                                 |
| `import --library-export <path>`      | Re-import a companion export (round-trip / restore)                                                                                                   |
| `decks list [--format <fmt>]`         | Library table; freshness and coverage columns                                                                                                         |
| `deck show --id <id>`                 | Full normalized list with board sections and revision info                                                                                            |
| `deck diff --id <id> [--from] [--to]` | Quantity and printing diffs between revisions                                                                                                         |
| `export --format json [--out <path>]` | Portable authorized snapshot (PLAN.md §13.3 envelope)                                                                                                 |
| `catalog import`                      | Validate + atomically promote a catalog version from Scryfall bulk JSON files                                                                         |
| `catalog status`                      | Active catalog version and import history                                                                                                             |
| `audit --all --ruleset <id>`          | Format/size/singleton/color/ban + Game Changer & bracket fit audit; `--bracket` overrides the numeric bracket; draft rulesets require `--allow-draft` |
| `sync --source moxfield`              | Upstream read sync; refused (exit 4) without approval; `--dry-run` plans offline                                                                      |
| `doctor`                              | Config/database/ruleset status; never touches the network                                                                                             |
| `doctor --live`                       | One approved smoke request; response validated then discarded; exit 4 if blocked                                                                      |
| `db migrate`                          | Apply pending SQL migrations (also automatic on other commands)                                                                                       |

`--id` accepts a deck UUID, `import:<localKey>`, or the local key directly.
Revision refs accept an id, a unique id prefix, or a 1-based ordinal.

For an existing gauntlet archive, inspect a recorded run without looking up
its experiment ID:

```sh
pnpm companion --db "$archive" gauntlet status --deck "$deck" --revision current --pack "$pack"
```

Use the archive that contains the run and its frozen pack. If more than one
experiment matches, the CLI lists choices rather than assuming the newest run.
See the [import-to-evidence walkthrough](docs/gauntlet-pilot-evaluation.md#import-to-qualified-evidence)
for setup, admission, queue controls, standings, diagnostics, and comparisons.

### Exit codes

`0` success · `2` invalid input / not found · `3` incomplete data
(e.g. an import where some decks failed) · `4` provider blocked ·
`5` internal failure.

Documented separately (PLAN.md §13.1): the `audit` command exits `0` only
when every audited deck passed all deterministic checks; exit `3` means the
audit produced verdicts containing failures or incomplete audits; exit `2`
covers invalid invocations (unknown ruleset, draft ruleset without
`--allow-draft`). A deck with `playPatternReview: required` still exits `0`
when the numeric checks pass — review flags are advisory, never verdicts.

## Project layout

```
apps/cli            Commander.js CLI (thin; calls services)
packages/domain     Pure entities, hashing, normalization (no I/O)
packages/contracts  Zod schemas for manifests, exports, reports
packages/providers  Source adapters: local import parsers + Moxfield adapter
                    (transport, candidate schemas) behind approval gates
packages/storage    Drizzle schema, migrations, repositories (SQLite/WAL),
                    card catalog import + resolution services
packages/sync       Ingest service + read model + export builder + gated
                    upstream sync engine (lease, retries, run records)
packages/analysis   Deterministic comparison engine + ruleset validation and
                    the pure audit engine
rulesets/           Reviewed dated Commander ruleset files (generated by
                    scripts/generate-rulesets.mjs; drafts until human-reviewed)
fixtures/synthetic  Safe synthetic decks/manifests used by tests and demos
```

Imported deck data lives in `data/` (gitignored). Exports land in `exports/`
(gitignored). Never commit real deck lists, inventory, or secrets.

## Development

```bash
pnpm lint           # eslint (type-aware on sources; layer + naming rules)
pnpm format:check   # prettier
pnpm build          # tsc -b (project references; also the typecheck)
pnpm test           # vitest, fixture-driven, no network
pnpm test:coverage  # vitest with coverage; global thresholds enforced in CI
pnpm knip           # unused dependencies, exports and files
pnpm pkgs:check     # workspace dependency consistency (manypkg)
pnpm dup:check      # jscpd duplication budget
pnpm complexity:check  # cyclomatic-complexity debt ratchet
pnpm check:todos    # TODO/FIXME markers must reference their tracker (see PLAN.md §13)
pnpm check:flags    # feature-gate audit: declared, consumed and documented
pnpm check:agents-md  # AGENTS.md links and commands must match the repo
pnpm docs:generate  # regenerate docs/cli-reference.md from the commander tree
pnpm docs:check     # fail when docs/cli-reference.md is stale
```

A pre-commit hook (husky + lint-staged) lints and formats staged files;
branch protection on `main` requires the CI `check` job to pass. Release
notes and versions come from [release-please](https://github.com/googleapis/release-please):
merged conventional commits accumulate on a release PR, and merging it
tags the release. Dependency updates are managed by Renovate (weekly,
minor/patch grouped, new releases held for 14 days before they can be
merged); Dependabot security alerts stay enabled.

Agent constraints: [AGENTS.md](AGENTS.md). Architecture notes:
[docs/architecture.md](docs/architecture.md). Access policy:
[docs/access-policy.md](docs/access-policy.md). Observability policy
(no telemetry, by design): [docs/adr/0012-no-observability-policy.md](docs/adr/0012-no-observability-policy.md).
