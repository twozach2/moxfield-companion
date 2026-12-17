# moxfield-companion

Local-first, **read-only** MTG Commander deck archive and analysis companion.
Implements [PLAN.md](./PLAN.md); current status: **M1 — local import/export
(shipped)** plus an **M3-ready Moxfield sync skeleton behind fail-closed
approval gates** (no network unless written provider permission is recorded
in configuration — see [ADR-0003](docs/adr/0003-moxfield-sync-skeleton-behind-approval-gate.md)).

Moxfield remains the editing experience. This tool stores a local snapshot of
your deck library, keeps immutable revision history, computes deterministic
diffs, and exports a portable JSON snapshot. It never writes to Moxfield.

## Status

| Milestone                                               | State                                                  |
| ------------------------------------------------------- | ------------------------------------------------------ |
| M1 — workspace, importer, revisions, CLI, export        | **done**                                               |
| M3 — approved Moxfield sync                             | skeleton ready, live use blocked on written permission |
| M2 — Scryfall catalog, rulesets, legality/bracket audit | next                                                   |
| M5 — MCP read tools                                     | after M2                                               |

See [docs/implementation-report-m1.md](docs/implementation-report-m1.md) for
what landed and [PLAN.md §17](./PLAN.md) for the full roadmap.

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
```

Importing the same manifest twice is idempotent: revisions are deduplicated
by content hash and only the observation chronology grows.

## Command reference

| Command                               | Behavior                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| `import --manifest <path>`            | Validate, preview (`--dry-run`), then import deck files referenced by a manifest |
| `import --file <path>`                | Import one text/CSV deck; requires `--name`; `--commander` repeatable            |
| `import --library-export <path>`      | Re-import a companion export (round-trip / restore)                              |
| `decks list [--format <fmt>]`         | Library table; freshness and coverage columns                                    |
| `deck show --id <id>`                 | Full normalized list with board sections and revision info                       |
| `deck diff --id <id> [--from] [--to]` | Quantity and printing diffs between revisions                                    |
| `export --format json [--out <path>]` | Portable authorized snapshot (PLAN.md §13.3 envelope)                            |
| `sync --source moxfield`              | Upstream read sync; refused (exit 4) without approval; `--dry-run` plans offline |
| `doctor`                              | Config/database/ruleset status; never touches the network                        |
| `doctor --live`                       | One approved smoke request; response validated then discarded; exit 4 if blocked |
| `db migrate`                          | Apply pending SQL migrations (also automatic on other commands)                  |

`--id` accepts a deck UUID, `import:<localKey>`, or the local key directly.
Revision refs accept an id, a unique id prefix, or a 1-based ordinal.

### Exit codes

`0` success · `2` invalid input / not found · `3` incomplete data
(e.g. an import where some decks failed) · `4` provider blocked ·
`5` internal failure.

## Project layout

```
apps/cli            Commander.js CLI (thin; calls services)
packages/domain     Pure entities, hashing, normalization (no I/O)
packages/contracts  Zod schemas for manifests, exports, reports
packages/providers  Source adapters: local import parsers + Moxfield adapter
                    (transport, candidate schemas) behind approval gates
packages/storage    Drizzle schema, migrations, repositories (SQLite/WAL)
packages/sync       Ingest service + read model + export builder + gated
                    upstream sync engine (lease, retries, run records)
packages/analysis   Deterministic comparison engine (audit engine = M2)
fixtures/synthetic  Safe synthetic decks/manifests used by tests and demos
```

Imported deck data lives in `data/` (gitignored). Exports land in `exports/`
(gitignored). Never commit real deck lists, inventory, or secrets.

## Development

```bash
pnpm lint           # eslint (type-aware on sources)
pnpm format:check   # prettier
pnpm build          # tsc -b (project references; also the typecheck)
pnpm test           # vitest, fixture-driven, no network
```

Agent constraints: [AGENTS.md](AGENTS.md). Architecture notes:
[docs/architecture.md](docs/architecture.md). Access policy:
[docs/access-policy.md](docs/access-policy.md).
