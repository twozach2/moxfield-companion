# Access policy

Status: M1. This repository currently contains **no network code at all**.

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

## Current enforcement in code (M1)

- `apps/cli/src/config.ts` fails closed (exit 2) if any provider flag is
  truthy, with a message naming the milestone that implements it.
- `packages/providers` contains only local file parsers; the
  `DeckProvider` interface exists for M3 but has no network implementation.
- CI has no credentials and cannot reach the network through the test suite.

## Before M3 (library sync) can start

- Record the provider's written response in a local access decision record
  (no credentials in it).
- Validate one approved request with the approved identification string from
  your own environment; capture sanitized fixture shapes only.
- Enable `MOXFIELD_ENABLED` only afterward; keep quotas at or below
  configured conservative defaults and provider policy.
