# AGENTS.md — moxfield-companion

Constraints and commands for coding agents working in this repository.
The authoritative plan is [PLAN.md](./PLAN.md). Shipped: **M1 (local
import/export)**, **M2 (Scryfall catalog + reviewed dated rulesets + audit
engine**, [ADR-0004](docs/adr/0004-catalog-rulesets-audit-engine.md)**)** and
the **M3-ready Moxfield sync skeleton behind fail-closed approval gates**
([ADR-0003](docs/adr/0003-moxfield-sync-skeleton-behind-approval-gate.md));
live use still requires the access gates in PLAN.md §2. The ruleset files in
`rulesets/` are **drafts** until a human reviews them against the official
Wizards sources; audits against them need `--allow-draft`. Update rulesets
only via `scripts/generate-rulesets.mjs` (they carry a verified digest), never
by hand-editing the JSON.

The Commander Gauntlet extension (simulated games via a pinned Forge build)
is specified in [GAUNTLET-PLAN.md](./GAUNTLET-PLAN.md) with Phase 0 evidence
in [docs/gauntlet-phase0-findings.md](./docs/gauntlet-phase0-findings.md) and
architecture decisions in [ADR-0008](./docs/adr/0008-gauntlet-simulation-on-pinned-forge.md).
`gauntlet benchmark` fails closed unless `GAUNTLET_ENABLED=true` and
`FORGE_HOME` point at the pinned install; read-only `gauntlet doctor` /
`gauntlet packs list` need no gate. Never pass the engine's clock flag and
never treat an engine warning as a game outcome: adapter watchdog and
engine-database validation rules are in ADR-0008.

## Hard constraints

- **No network access in library code or tests.** Tests run fully offline on
  synthetic fixtures; network is injectable (transports, providers, clocks).
  Default configuration (`MOXFIELD_ENABLED=false`, `SCRYFALL_ENABLED=false`,
  `MCP_ENABLED=false`) must stay `false`; the config loader fails closed
  otherwise. `SPELLBOOK_ENABLED=true` is the shipped M7 gate: it permits the
  public bulk combo-dataset download (`companion combos sync`, one request)
  and per-query opt-in external analysis (`companion combos --deck <id>
--external`, minimal card list only; private decks additionally require
  `ALLOW_PRIVATE_EXTERNAL_ANALYSIS=true`). Local combo matching never
  touches the network.
  Live Moxfield sync
  additionally requires `MOXFIELD_ACCESS_APPROVED=true`,
  `MOXFIELD_APPROVED_USER_AGENT`, and `MOXFIELD_USERNAME` — see
  [docs/access-policy.md](docs/access-policy.md).
- **Never commit** `.env`, `data/`, `exports/`, raw provider payloads, or any
  real deck lists beyond `fixtures/synthetic`.
- **Layer purity:** `packages/domain` and `packages/analysis` are pure
  functions — no I/O, HTTP, or database code. Transport surfaces (CLI now;
  REST/MCP later) call services, never each other.
- **Determinism:** identical inputs produce identical hashes and outputs.
  Use `compareStrings` (code-unit order), never `localeCompare`, in anything
  hashed or sorted for storage. Timestamps and prices never enter content
  hashes.
- **Unresolved is unresolved:** cards without catalog resolution keep
  `oracleId = null` and are counted, not silently dropped and never treated
  as verified-legal.
- Changing canonicalization/hashing semantics requires bumping
  `NORMALIZATION_VERSION` in `packages/domain` plus an ADR, so historical
  revisions stay comparable.

## Commands

```bash
pnpm install
pnpm build          # tsc -b — project references; this is also the typecheck
pnpm typecheck      # build + tsconfig.tooling.json
pnpm test           # vitest run
pnpm test:coverage  # vitest run --coverage; global thresholds enforced (see vitest.config.ts)
pnpm lint           # eslint
pnpm format         # prettier --write .
pnpm format:check
pnpm knip           # unused dependencies, exports and files (config: knip.json)
pnpm pkgs:check     # manypkg: workspace dependency consistency
pnpm dup:check      # jscpd duplication budget (config: .jscpd.json)
pnpm complexity:check  # cyclomatic-complexity debt ratchet
pnpm check:todos    # TODO/FIXME markers must reference their tracker (see PLAN.md §13)
pnpm check:flags    # env gates: declared, consumed and documented, or the audit fails
pnpm check:agents-md  # this file's links and pnpm commands must match the repo
pnpm docs:generate  # regenerate docs/cli-reference.md from the commander tree
pnpm docs:check     # fail when docs/cli-reference.md is stale
pnpm db:migrate     # tsx apps/cli/src/index.ts db migrate
pnpm companion …    # run the CLI from source
```

A husky pre-commit hook runs lint-staged (eslint --fix + prettier) on staged
files; it uses pnpm when available and falls back to `npx --no-install`.

Generated migration SQL lives in `packages/storage/migrations/`; regenerate
with `pnpm --filter @moxfield-companion/storage generate:migrations` after
editing `src/schema.ts`. Commit the generated SQL; never hand-edit it; no
destructive migrations.

## Conventions

- ESM only (`"type": "module"`); relative imports need explicit `.js`
  extensions (NodeNext).
- Naming (enforced by `@typescript-eslint/naming-convention` in
  `eslint.config.js`): types/classes are `PascalCase`, functions, methods,
  parameters and locals are `camelCase`, module-level constants are
  `UPPER_CASE` (schema/registry objects may be `PascalCase`). Boundary
  shapes that mirror external schemas may keep their source casing: raw SQL
  row generics and Zod wire payloads use snake_case (SQLite columns,
  `oracle_id`, `scryfall_id`) and are mapped into camelCase domain types at
  the repository/provider boundary. Quoted non-identifier keys (HTTP header
  names, display-key maps) are exempt.
- Zod schemas for every external boundary live in `@moxfield-companion/contracts`.
- Layer boundaries are enforced by `no-restricted-imports` in
  `eslint.config.js`; dependencies point strictly downward and each package
  may import only what its `package.json` declares: domain imports nothing;
  contracts/analysis/providers/storage may use domain (+ contracts);
  simulation adds storage; sync adds providers and storage; `apps/cli` may
  use everything. Nothing may import `@moxfield-companion/cli`.
- Size and complexity gates: `max-lines` caps files at 1500 code lines
  (blank lines/comments excluded) and `complexity` caps functions at the
  current worst (110). `pnpm complexity:check` additionally ratchets
  complexity debt in CI: it prints the full histogram and fails if any
  function exceeds the ceiling or if the inventory of functions over
  complexity 25 grows (budget 15). Tighten the numbers as refactors land;
  never raise them to land a change.
- Duplication: `pnpm dup:check` (jscpd, config in `.jscpd.json`) fails when
  duplicated lines exceed 4% (baseline 2.72% at min 50 tokens, TS/JS
  sources). Extract shared helpers instead of pasting; do not raise the
  threshold to admit new clones.
- TODO/FIXME markers must reference their tracker (PLAN.md or an issue),
  enforced by `pnpm check:todos`: write `TODO(#123): ...` or
  `FIXME: see PLAN.md §7.3`. The scanner checks tracked files and fails CI
  on orphan markers; track debt as issues, not comments.
- **Dependency freshness:** Renovate (`renovate.json`) is the single
  dependency-update manager for npm and GitHub Actions: weekly, minor/patch
  grouped into one PR, `minimumReleaseAge: 14 days` so freshly published
  releases are held before they can be merged (the supply-chain gate;
  major bumps stay separate PRs). Dependabot security updates remain
  enabled as a repository setting for vulnerability alerts; do not
  re-add a `.github/dependabot.yml` while Renovate manages versions, and
  do not bump dependencies past Renovate's policy by hand.
- **Feature gates:** the repository's flags are its environment gates. Every
  gate must be declared in `apps/cli/src/config.ts` or a provider adapter,
  documented in `.env.example`, and consumed downstream; `pnpm check:flags`
  fails CI on gates that are read-but-undeclared, declared-but-unconsumed,
  documented-but-unimplemented, or stale audit bookkeeping. Retire a gate by
  removing it from code, `.env.example` and any audit allowlist in the same
  change.
- **Labels:** `type:*` (bug, feature, chore, docs, tech-debt),
  `area:*` (packages + cli/docs/ci — auto-applied by the labeler workflow),
  `priority:P0…P3` (P0 = broken shipped behavior, P3 = nice to have),
  `status:*` (triaged, blocked), `dependencies`. Every open issue and PR
  carries exactly one `type:` and one `priority:`.
- **Observability:** none, by policy — no telemetry, tracing, metrics,
  analytics or error reporting. Local stderr diagnostics and `doctor`
  are the only diagnostic surfaces; CI static analysis (CodeQL) is the
  security-review surface. See
  [docs/adr/0012-no-observability-policy.md](docs/adr/0012-no-observability-policy.md).
- **CLI reference:** `docs/cli-reference.md` is generated by
  `pnpm docs:generate` from `apps/cli/src/program.ts` — regenerate and
  commit it whenever the commander tree changes (`pnpm docs:check` fails
  CI otherwise).
- CLI: `--json` prints machine-readable reports on stdout; diagnostics and
  human summaries distinguish stdout/stderr per PLAN.md §13.1; exit codes
  come from `@moxfield-companion/domain` `AppError.exitCode`
  (0/2/3/4/5).
- Error taxonomy: throw `AppError` subclasses/helpers
  (`invalidInput`, `notFound`, `incompleteData`, …) instead of bare `Error`
  in service code.
- Import manifest deck identity is the `localKey`; deck names are mutable
  display data.

## Testing expectations

- All tests run on `fixtures/synthetic` or inline temp files/databases; CI
  has no network and no secrets. Integration tests open temporary SQLite
  databases via `openDatabase` in `os.tmpdir()` and clean up.
- When implementing a case from PLAN.md §16.2, reference its regression ID
  (D01…A06) in the test name.
- New behavior needs a test that fails without it; keep the suite
  deterministic (no sleeps, no ordering assumptions beyond documented ones).
