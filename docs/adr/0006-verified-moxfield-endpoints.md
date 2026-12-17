# ADR-0006: Verified Moxfield endpoints and the discovery auth boundary

Date: 2026-12-17 · Status: accepted · Scope: M3 (MF-004, MF-005)

## Context

The approved User-Agent was issued on 2026-12-17 (ADR-0005, access policy).
With it, the candidate contracts from ADR-0003 could be checked against the
live service for the first time. The first real request returned a full deck
payload that failed the guessed schema (`mainBoard: Invalid input`) — the
quarantine path worked exactly as designed: nothing was stored. The real
shapes were then observed and the schemas aligned to them.

## Observed reality (2026-12-17)

- **Deck detail:** `GET /v3/decks/all/{publicId}` (HTTP 200, JSON). The
  publicId is the URL-facing deck id (the internal `id` is short and
  different). Payload: `name`, `format`, `visibility` (`public`/`unlisted`/
  `private`), `createdAtUtc`/`lastUpdatedAtUtc` (ISO-8601 Z), `version`
  (integer revision counter), `bracket` + `autoBracket` + `ignoreBrackets`,
  `colors`/`colorIdentity`, and `boards` — an object keyed by board name
  (`mainboard`, `commanders`, `sideboard`, `maybeboard`, `companions`,
  `signatureSpells`, `attractions`, `stickers`, `contraptions`, `planes`,
  `schemes`, `tokens`), each holding `{ count, cards }` where `cards` is a
  record keyed by the deck-instance card id. A board entry carries
  `quantity`, `finish` (`nonFoil` camelCase), `isFoil`/`isAlter`/`isProxy`
  and a `card` object whose fields are snake_case Scryfall data
  (`scryfall_id`, `set`, `cn`, `lang`, `type_line`, `colors`,
  `color_identity`, `legalities`, ...). There is no oracle id in the
  payload; the Scryfall printing id is the identity handle the catalog
  resolves. `mana_cost` is legitimately the empty string on lands.
- **Discovery:** the guessed `GET /v2/users/{name}/decks` is gone (404). The
  account-wide `decks.list()` equivalent requires session auth, which the
  access policy forbids automating (no session-token replay). The read-only
  equivalent is the public deck search:
  `GET /v2/decks/search?authorUserNames={user}&pageNumber=N&pageSize=M&sortType=updated&sortDirection=descending`,
  returning `{ pageNumber, pageSize, totalResults, totalPages,
data: [deckSummary] }` with summaries carrying `publicId`, `name`,
  `format`, `visibility`, `lastUpdatedAtUtc` and per-board counts.

## Decisions

1. **Schemas describe the observed payloads; validation stays strict on the
   core surface.** `deckDetailSchema` requires `name` and the `boards` map
   with valid card entries; everything else is tolerated (`looseObject`) so
   additive upstream fields never break the archive. Discovery requires
   `publicId` + `name` per entry.
2. **The adapter normalizes at the edge:** `nonFoil` → `nonfoil` (domain
   enum), ISO timestamps re-parsed and re-emitted as UTC, bracket values
   outside 1–5 become `null` rather than poisoning the analysis.
3. **Only deck-content boards are read:** mainboard, commanders, sideboard,
   maybeboard, companions. Tokens, signature spells, attractions, stickers,
   contraptions, planes and schemes are not deck content for this project.
4. **Discovery is author-scoped public search, not session auth.** It
   enumerates the public decks of the configured account. Private and
   unlisted decks keep entering the library through manual exports
   (PLAN.md §4), which the access policy already prescribes.
5. **Timestamps and the `version` counter are metadata, never identity:**
   deck revision identity stays the content hash (determinism rule).

## Consequences

- `doctor --live --deck-id {publicId}` passed against the live service:
  the deck validated (91 slots) and was discarded as designed.
- The sync engine can run for real once the operator triggers it; failures
  surface as schema mismatches with quarantined diagnostics, never as
  silently stored wrong data.
- If Moxfield changes shapes ("the API is subject to change at any time"),
  the mismatch is reported per deck with a diagnostic snippet, and the
  previous snapshots remain intact.
