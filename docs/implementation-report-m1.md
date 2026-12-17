# M1 implementation report — moxfield-companion

Date: 2026-12-17 · Scope: first vertical slice per PLAN.md §19 (M1)

## What was built

| Backlog item                  | Delivered                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MF-001 Workspace bootstrap    | pnpm workspace, TS 5.9 strict with project references, ESLint (type-aware) + Prettier, Vitest, CI workflow, `AGENTS.md`                                                                                                                                                                                                                          |
| MF-002 Schema/migrations      | Drizzle + better-sqlite3 (WAL, FKs, busy timeout); generated SQL migration for 6 tables (`decks`, `deck_metadata`, `deck_revisions`, `deck_cards`, `deck_observations`, `library_settings`); auto-migrate on open + explicit `db migrate`                                                                                                        |
| MF-003 Manifest/text importer | Moxfield-style text parser (sections, `1x` form, `(SET) CN` annotations, `*F*`/`*E*` markers, `#` comments, split-card names preserved), CSV parser, strict manifest validation, placeholder decks, commander requirement (section / manifest field / `--commander` override), line-numbered warnings, path traversal + symlink-escape rejection |
| MF-004 Revision hashing/diffs | Functional vs printing SHA-256 over canonically sorted slots; idempotent revisions; observation log with deterministic ids (reversions keep chronology, S01–S03); functional/printing diff engine with paired cosmetic swaps                                                                                                                     |
| MF-005 CLI list/get/export    | `import` (manifest/file/library-export, `--dry-run`), `decks list`, `deck show`, `deck diff`, `export`, `doctor`, `db migrate`; `--json` on stdout, diagnostics on stderr, exit codes 0/2/3/4/5                                                                                                                                                  |

## Verification

- `pnpm test`: **58 tests / 11 files passing**, including:
  - D01 (100-card count), D02 (partners), D04 (basic quantities), D05
    (no double-count), D06 (sideboard not in main count)
  - S01 (idempotent re-import), S02 (printing-only change keeps functional
    hash), S03 (reversion reuses the revision, chronology preserved)
  - path traversal + symlink-escape rejection; malformed-line warnings with
    line numbers; CSV edge cases; config fail-closed on provider flags
  - full CLI e2e in-process (import → list → show → diff → export → restore
    into a fresh DB) and a service-level export round-trip comparing hashes,
    quantities, revision ids and chronology
- `pnpm build` (tsc -b, strict) and `pnpm typecheck`: clean
- `pnpm lint` (type-aware) and `pnpm format:check`: clean
- Demoed with the built binary against `fixtures/synthetic/manifest.json`
  (see README); re-import reported `3 unchanged`, export restored into a
  second database with identical revision ids.

## Deviations / decisions

Recorded in ADRs: [0001](adr/0001-hashing-revisions-settings.md) (hashing,
observation ids, no circular FK, `library_settings`) and
[0002](adr/0002-import-surface-and-roundtrip.md) (manifest `revisions`
array, single-file import, `--library-export` restore, status semantics,
provider flags false in M1).

## Known limitations (by design, M1)

- All card identities are unresolved (`oracleId = null`): there is no catalog
  yet, so decks report `[unresolved]` slots and audits are impossible.
- No bracket/legality engine, rulesets, prices, combos, sync, MCP, or UI.
- `completeness` is always `complete` for file imports; partial snapshots
  arrive with sync (M3).

## Proposed M2 tasks (based on what actually works)

1. MF-006 Scryfall catalog: bulk-data download → staged import → atomic
   catalog version; resolve slots in the documented order (printing id →
   set/collector → canonical name → unresolved); keep everything
   fixture-driven and offline in tests.
2. MF-007 Dated ruleset file (commander-2026-12-14) as reviewed versioned
   data, sourced from the official announcements (R6/R7), with schema
   validation and review metadata.
3. MF-008 Audit engine on top of the existing slot/read model: format
   legality, deck size, color identity, bans, Game Changer and fast-mana
   counts with the §10.2 result shape; regression cases R01–R06, D03, D07–D11.
4. Surface `unresolvedCount` as a blocking condition for verified audit
   output (`incomplete`), per PLAN.md §10.2.
