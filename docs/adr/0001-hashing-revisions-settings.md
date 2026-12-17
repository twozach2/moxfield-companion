# ADR-0001: Content hashing, revision model, and small schema additions

Date: 2026-12-17 · Status: accepted · Scope: M1 (MF-002, MF-004)

## Context

PLAN.md §6.2/§6.3 specify immutable deck revisions deduplicated by content
hash, functional vs printing identity, an observation chronology, and
indexes. Some details were left open (exact canonicalization, how the
observation log keys deduplication, where a library-wide reconciliation
target lives).

## Decisions

1. **`content_hash` = printing-level hash.** The unique key
   `(deck_id, content_hash, normalization_version)` deduplicates on the full
   printing-identity hash; `functional_hash` is stored alongside for
   functional comparisons and diffs.
2. **Hash inputs.** Per slot: `{board, id, quantity}` where `id` is
   `oracleId` when resolved, else `unresolved:<nameKey>`. Printing level adds
   `{printing: {setCode, collectorNumber, finish, language, printingId,
sourceCardId}}`. Slots are canonically sorted (board order → functional id
   → printing fields); serialization is key-sorted JSON; digest is SHA-256.
   Raw names are preserved for display but only `nameKey` participates in
   hashing.
3. **`nameKey` folds unicode punctuation** (typographic apostrophes and
   dashes → ASCII) on top of NFKC + lowercase + whitespace collapse, so
   renamed printings of the same card unify while raw names stay verbatim.
4. **Observation log dedup by deterministic id:** `deck_observations.id` is
   `sha256(deckId|revisionId|"none"|observedAt|source)`, inserted with
   conflict-ignore. SQLite unique indexes treat NULLs as distinct, so a plain
   unique index would not deduplicate placeholder observations; the
   deterministic id does.
5. **No FK on `decks.current_revision_id`** (circular with
   `deck_revisions.deck_id`); the ingest service maintains the pointer inside
   the same transaction. All other relations have real foreign keys.
6. **`library_settings` key/value table added** beyond the §6.2 list, storing
   the user-declared `expectedDeckCount` reconciliation target so export
   coverage and `doctor` can report measured-vs-expected without a manifest
   at hand.

## Consequences

- Cosmetic swaps never create functional churn; quantity semantics stay
  authoritative.
- Changing canonicalization requires bumping `NORMALIZATION_VERSION`, which
  partitions old revisions cleanly instead of corrupting comparisons.
