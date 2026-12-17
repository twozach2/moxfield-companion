# Architecture

Status: current for M1 + the gated Moxfield sync skeleton (ADR-0003). See
PLAN.md §3 for the full target architecture.

## Module map

```
apps/cli            Commander.js CLI — thin transport; exit codes + JSON/human output
packages/domain     Board/card types, name normalization, SHA-256 content hashing,
                    quantity aggregation, error taxonomy. Pure functions only.
packages/contracts  Zod schemas: import manifest, library export envelope,
                    CLI reports (import/list/show/diff/receipt/doctor)
packages/providers  Source adapters. Local: text/CSV/manifest/export-file
                    parsers. Moxfield adapter (fetch transport + candidate
                    schemas) is complete but reachable only through the
                    fail-closed approval gate — see ADR-0003.
packages/storage    Drizzle schema + SQL migrations + repositories on
                    better-sqlite3 (WAL, foreign keys ON, busy timeout)
packages/sync       Ingest service (revision dedup + observation log),
                    import runners (manifest / file / export re-import),
                    library read model, export builder, gated upstream
                    sync engine (rate limiter, lease, run/item records)
packages/analysis   Deterministic revision diff (functional vs printing)
```

Dependencies point strictly downward: cli → sync/analysis/providers →
storage/contracts → domain.

## M1 data flow

```
deck .txt/.csv ──parse──▶ NormalizedDeck ──ingest──▶ SQLite
import manifest ─┘                          (revision dedup by
library export ──re-import path──────┘       content hash +
                                             observation log)
SQLite ◀── read model ── CLI (list/show/diff) ── export builder ── JSON envelope
```

## Key mechanics

- **Revision identity:** slots are aggregated per printing identity, then
  hashed twice (functional = oracle-level; printing = edition-level). A
  revision row is created only when `(deck, contentHash=printingHash,
normalizationVersion)` has never been seen; re-importing known content
  records an observation instead. Reverting to older content re-points to the
  existing revision while the chronology (observation log) preserves the
  sequence — PLAN.md §6.3, cases S01–S03.
- **Observation log:** `deck_observations` rows are idempotent by
  deterministic id (deck, revision, observedAt, source); this is what makes
  export round-trips chronology-preserving and repeated imports non-duplicating.
- **Local metadata:** `deck_metadata` (family, target bracket, build status,
  budget, notes) is written only by local manifest imports, never by sync
  (M3), per PLAN.md §6.2.
- **Coverage:** `expectedDeckCount` from a manifest is stored as a
  reconciliation target in `library_settings` and surfaces in `doctor` and
  export coverage blocks — measured, never assumed (PLAN.md §2.4).
- **Safety:** manifest file paths are resolved and containment-checked
  (lexical + realpath) against the manifest directory; traversal and symlink
  escapes are rejected. Placeholder decks (manifest entry without files) are
  recorded with status `placeholder` and no contents — never an empty
  "successful" deck (PLAN.md §2.4/§5.1).

## Upstream sync (gated, ADR-0003)

```
MoxfieldProvider (fetch transport, candidate Zod schemas)
        │  discover pages → deck refs      ── only when runtime.state = approved
        ▼
runSync (packages/sync): lease → discovery cursor loop → per-deck ingest
        │                                   with §7.3 error policy
        ▼
ingestDeck (same path as local import; observationSource = sync:moxfield)
        ▼
sync_runs / sync_items audit rows; deck status gains not_seen only after
a complete unblocked scan
```

- The gate lives in `apps/cli/src/config.ts` (`resolveMoxfieldRuntime`):
  `disabled` / `blocked` / `approved`; blocked fails closed with exit 2,
  live commands refuse with exit 4.
- The adapter never stores unvalidated payloads: schema mismatches
  quarantine the deck and keep its previous snapshot.
- `sync --dry-run` and `doctor` (without `--live`) are fully offline.

## Deliberate constraints

- All reads operate on committed local snapshots; nothing triggers upstream
  access implicitly.
- The service layer owns identity/visibility semantics; transports stay thin.
- Analysis is code, not prose: diffs/counts are computed deterministically;
  assistant-facing interpretation is layered on top later (MCP, M5).
