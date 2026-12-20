# Access policy

Status: M1 shipped; M3-ready sync skeleton exists **behind fail-closed
approval gates** (see [ADR-0003](adr/0003-moxfield-sync-skeleton-behind-approval-gate.md)).
No network code runs unless `MOXFIELD_ENABLED=true` **and** written provider
permission is recorded via `MOXFIELD_ACCESS_APPROVED=true` plus an approved
User-Agent and account username.

## Principles (from PLAN.md §2 and §15)

1. **Two independent gates** must pass before any live provider code exists:
   - _Moxfield upstream:_ written confirmation from Moxfield (support channel)
     of permitted endpoints, identification requirements (e.g. approved
     User-Agent), rate/storage/redistribution constraints. A User-Agent
     allowance is not identity or authorization for private decks.
   - _Assistant client:_ confirmed entitlement for the intended MCP client
     before any remote hosting work.
2. **Read-only upstream.** No writes, edits, purchases, or account changes —
   ever, in any milestone, without a separate explicit contract.
3. **No evasion.** No spoofing other clients' User-Agents, no replaying
   session tokens, no automating login, no bypassing bot protection or
   challenges. On 403/429/HTML challenge: stop or back off per PLAN.md §7.3.
4. **No private material without authorization:** public profile enumeration
   is not a personal-library inventory; private decks enter only through
   user-owned exports until a provider-approved mechanism exists.
5. **Secrets hygiene:** credentials live in the OS keychain/secret manager;
   never in code, logs, exports, fixtures, or git. Diagnostics and reports
   are redacted.

## Current enforcement in code

- `apps/cli/src/config.ts` fails closed (exit 2) if `SCRYFALL_ENABLED` or
  `MCP_ENABLED` is truthy, or if the Moxfield runtime is enabled but not
  fully approved. `SPELLBOOK_ENABLED=true` is now a supported M7 gate:
  it allows the public bulk dataset download and (per query, with an explicit
  `--external` flag) external combo analysis; private decks additionally
  require `ALLOW_PRIVATE_EXTERNAL_ANALYSIS=true`.
- `sync --source moxfield` (live) and `doctor --live` refuse with exit 4
  unless the runtime state is `approved`; `sync --dry-run` plans locally
  without any request.
- The HTTP transport enforces timeouts, refuses cross-origin redirects,
  validates content types, and maps 403/429/HTML challenges to stop-or-back-
  off errors (`policy_blocked`), never retries against a challenge.
- Every network call is injectable; the test suite runs fully offline on
  synthetic fixtures.
- CI has no credentials and cannot reach the network through the test suite.

## Recorded provider terms (Moxfield support, 2026-12-17)

Rob (Director of Community) granted conditional API access under an approved
User-Agent, with binding terms recorded here (the User-Agent string itself
is a secret and lives nowhere in this repository):

1. **Undocumented and unsupported.** No help with the API; endpoints are
   discovered independently (e.g. from browser network traffic). Every
   response stays subject to ADR-0003 schema validation; anything
   unrecognized is quarantined, never stored raw.
2. **No profit.** Access to the data must remain 100% free for all users.
   No monetization may ever touch Moxfield-derived data, in any milestone.
3. **Rate limit: 1 request/second, strictly.** Failure to respect it means
   IP ban by the firewall and revocation of the User-Agent. Enforced in two
   layers: config load refuses any `MOXFIELD_REQUESTS_PER_MINUTE` above 60,
   and the sync engine floors request spacing at the ceiling regardless of
   configuration (`MOXFIELD_MAX_REQUESTS_PER_MINUTE`, ADR-0005). The target
   is zero 429 responses; if one ever arrives, the sync scope stops
   immediately (no retry), keeps the last good snapshot, and treats it as a
   policy incident.
4. **The approved User-Agent is a secret.** It lives only in the gitignored
   `.env`, never in code, docs, logs, exports, fixtures, or git, and is
   never shared. It must never be distributed to consumers of any tool built
   on this project: it travels only to Moxfield's own API. If it leaks,
   treat it as revoked.
5. **No deck builder.** This project must never provide one, and the
   disclosure to Moxfield must stay accurate: it is a read-only archive and
   analysis companion — no create/edit/publish capability, no write access
   of any kind.

## Commander Spellbook terms (M7, recorded 2026-12-20 from the live OpenAPI schema)

Commander Spellbook publishes its API terms openly
(backend.commanderspellbook.com/schema): unauthenticated access, the service
named in the User-Agent header, a guideline ceiling of 80 requests/minute
with mandatory 429 handling, and a preference for the **bulk variant
document** (json.commanderspellbook.com/variants.json.gz, one request,
self-versioned with timestamp + build version) over paginated exports.
Consumers are asked to credit and link to commanderspellbook.com. This
project's enforcement, stricter than the published terms:

1. `companion combos sync` makes exactly one request per sync (the bulk
   document), validates every variant against the recorded schema, and
   promotes atomically like the card catalog. Deck data is never sent.
2. Local combo matching (`companion combos --deck <id>`) is offline-only.
3. External analysis (`--external`) sends a minimal card list — resolved
   card names and quantities only, never usernames, deck URLs, comments or
   collection identity — and requires the per-query `--external` flag plus
   `SPELLBOOK_ENABLED=true`; private decks additionally require
   `ALLOW_PRIVATE_EXTERNAL_ANALYSIS=true`. Results are cached locally by
   functional hash, catalog version and provider version (PLAN.md §11).
4. Provider drift (schema mismatches) quarantines as `schema_mismatch`
   errors; nothing is guessed around.

## Before the first live sync

- Permission is no longer pending: Moxfield's terms are recorded above and
  the approved User-Agent was issued on 2026-12-17. It is stored only in
  the local gitignored `.env` and must never enter this repository.
- Confirm the approved User-Agent works from your own environment with
  `doctor --live` (one smoke request; the response is discarded).
- Then set `MOXFIELD_ENABLED=true` with the approval variables; keep quotas
  at or below configured conservative defaults and provider policy.
- If private decks remain inaccessible programmatically (Cloudflare, see
  moxfield-public issue #143), keep using manual exports for those decks.
