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

- `apps/cli/src/config.ts` fails closed (exit 2) if `SCRYFALL_ENABLED`,
  `SPELLBOOK_ENABLED`, or `MCP_ENABLED` is truthy, or if the Moxfield
  runtime is enabled but not fully approved.
- `sync --source moxfield` (live) and `doctor --live` refuse with exit 4
  unless the runtime state is `approved`; `sync --dry-run` plans locally
  without any request.
- The HTTP transport enforces timeouts, refuses cross-origin redirects,
  validates content types, and maps 403/429/HTML challenges to stop-or-back-
  off errors (`policy_blocked`), never retries against a challenge.
- Every network call is injectable; the test suite runs fully offline on
  synthetic fixtures.
- CI has no credentials and cannot reach the network through the test suite.

## Before the first live sync

- Record Moxfield's written response in a local access decision record (no
  credentials in it); confirm permitted endpoints and identification.
- Confirm the approved User-Agent works from your own environment with
  `doctor --live` (one smoke request; the response is discarded).
- Then set `MOXFIELD_ENABLED=true` with the approval variables; keep quotas
  at or below configured conservative defaults and provider policy.
- If private decks remain inaccessible programmatically (Cloudflare, see
  moxfield-public issue #143), keep using manual exports for those decks.
