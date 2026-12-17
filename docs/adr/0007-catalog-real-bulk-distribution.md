# ADR-0007: Catalog import against the real bulk distribution

Date: 2026-12-17 · Status: accepted · Scope: M2/M3 catalog (MF-006)

## Context

The catalog machinery was built against 60-card synthetic fixtures. Its
first run against the real Scryfall bulk distribution of 2026-12-17
surfaced four differences between the assumed and the actual formats and
semantics. Each was fixed with the smallest change that keeps the
fail-closed guarantees intact.

## Decisions

1. **Bulk files are read as data, not as text.** Scryfall now ships
   gzipped JSONL (one record per line) and the decompressed printings file
   exceeds V8's maximum string length. The importer hashes the exact
   downloaded bytes (compressed or not) and parses JSONL line-by-line over
   a Buffer; legacy JSON-array fixtures still work.
2. **Reversible-card printings take their oracle id from the card faces**
   (both faces of such a card share it). A printing with no oracle id at
   either level aborts the import.
3. **The catalog holds deck content only.** Token-family layouts (token,
   double_faced_token, emblem, art_series, scheme, planar, vanguard,
   augment, host) never appear in a deck's card boards, their names
   collide with real cards, and their legality is null: their oracle
   records are excluded, and printings whose resolved oracle card was
   excluded are excluded with them (both counts appear in the import
   report). Printings-only imports keep the strict unknown-oracle-id
   refusal.
4. **Ambiguous display names keep a deterministic winner.** About 37 names
   in the real distribution belong to several distinct oracle cards
   (Mystery Booster playtest cards such as Everythingamajig). Name
   resolution keeps the earliest release (ties: lower oracle id in
   code-unit order) and the count is reported as `ambiguousNameCount`;
   printing-id resolution is unaffected and reaches every card.
5. **Face-name entries point at the card's oracle id.** In the oracle
   bulk, multi-face cards carry one top-level oracle id and faces carry
   none; the card — not the face — is the unit of oracle identity, and
   printing-level data distinguishes faces when it matters.

## Consequences

- The real import (35314 oracle cards, 113340 printings) promotes in
  seconds on a 48 GB machine; the previous whole-file-string approach was
  the bottleneck and is gone.
- Every stored deck (40 at the time of writing) audits with real
  resolution; the audit's unresolved machinery correctly flags cards that
  post-date the snapshot instead of guessing.
- Future bulk-format changes surface as file-level diagnostics
  (line-numbered JSONL errors, record-level zod paths) rather than
  crashes.
