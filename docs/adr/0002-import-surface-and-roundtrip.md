# ADR-0002: Import surface and export round-trip extensions

Date: 2026-12-17 · Status: accepted · Scope: M1 (MF-003, MF-005)

## Context

PLAN.md §5.3 defines the manifest/text/CSV import surface and §13.3 the
export envelope. The acceptance scenario (§18) requires importing two
revisions of a deck, idempotent re-imports, and re-importing an export into a
fresh database; the CLI contract (§13.1) lists `import --manifest` but no
explicit restore command.

## Decisions

1. **Manifest entries accept an optional `revisions: [{file,
sourceUpdatedAt?, observedAt?}]` array** in addition to the single `file`
   field (mutually exclusive). This lets one manifest import a deck's
   revision history in order, as the acceptance scenario requires.
2. **Single-file import** (`import --file --name [--local-key] [--commander
…] [--visibility …]`) is added for ad-hoc imports and tests; `--commander`
   is the explicit override PLAN.md §5.3 requires for files without a
   commander section. The local key defaults to the sanitized file basename.
3. **Library exports are re-importable:** the export envelope carries decks,
   metadata, full revision history with slots and hashes, and the observation
   log; `import --library-export <path>` restores it (used for the §18
   round-trip and disaster recovery). Exported revision ids are preserved on
   restore; hashes are always recomputed and a mismatch is surfaced as a
   warning rather than trusted.
4. **Outcome status semantics:** `imported` = this run created a revision;
   `unchanged` = content was already known (an observation may still be
   recorded); `placeholder` = manifest entry without contents;
   `failed` = this deck errored (other decks still import; CLI exits 3).
5. **`.env.example` provider defaults are `false` in M1** (PLAN.md §4.1
   showed `SCRYFALL_ENABLED=true` as an eventual default). M1 ships no
   catalog code, so enabling any provider flag is a hard configuration error
   until its milestone lands.
6. **Manifest metadata replace semantics:** local manifest imports overwrite
   the user-declared fields in `deck_metadata` (the manifest is the source of
   truth for them). Upstream sync (M3) must not; PLAN.md §6.2 is honored
   there by construction.

## Consequences

- The round-trip property "import → export → import equals original hashes
  and quantities" is testable end-to-end and covered by tests.
- A repeated manifest import is fully idempotent except for new chronology
  entries, which PLAN.md §6.3 explicitly wants ("record a new observation").
