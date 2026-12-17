# ADR-0003: Moxfield sync skeleton behind the approval gate

Date: 2026-12-17 · Status: accepted · Scope: M3 preparation (MF-004 groundwork)

## Context

PLAN.md §2 gates any live provider work on written permission from Moxfield
(requested via support@moxfield.com; pending). Waiting for permission before
writing any provider code would turn approval day into a multi-day coding
task. The standing constraints (AGENTS.md) remain: no network in library code
under test, provider flags fail closed, never commit real decks or secrets.

## Decisions

1. **The provider skeleton ships before permission.** The Moxfield adapter,
   HTTP transport, and sync engine are complete and tested, but reachable
   only through a config gate that fails closed. Approval day becomes a
   configuration change, not a coding task.
2. **Three-state runtime gate.** `resolveMoxfieldRuntime()` yields
   `disabled` (`MOXFIELD_ENABLED=false`, the default), `blocked`
   (enabled but missing any of `MOXFIELD_ACCESS_APPROVED=true`,
   `MOXFIELD_APPROVED_USER_AGENT`, `MOXFIELD_USERNAME`, or a valid
   `MOXFIELD_BASE_URL`), or `approved`. `loadConfig` throws (exit 2) in the
   blocked state for every command; live commands additionally refuse with
   exit 4 unless the state is `approved`.
3. **Transport hygiene is not optional.** The fetch transport enforces
   timeouts (AbortController), refuses cross-origin redirects (max 3 hops,
   same origin only), checks response content types, and parses `Retry-After`
   (seconds or HTTP-date). HTML challenge responses map to `policy_blocked`,
   never to a retry loop — no bot-protection evasion, per the access policy.
4. **Upstream shapes are candidate schemas.** Endpoint paths and payload
   shapes come from community documentation and may be wrong until Moxfield
   confirms them. Responses are validated with Zod before use; a mismatch is
   a `schema_mismatch` ProviderError that quarantines the deck and keeps the
   previous snapshot rather than storing unvalidated data.
5. **Sync engine follows PLAN.md §7.3:** a single-writer lease (30-minute
   TTL reclaim) prevents concurrent runs; discovery walks page cursors with
   a max-pages cap and repeated-cursor detection; per-deck failures retry
   `rate_limited` (honoring `Retry-After`) and `transient` (exponential
   backoff), stop the whole scope on `unauthorized`/`forbidden`/
   `policy_blocked` (remaining decks are recorded as skipped), and
   `not_found`/`schema_mismatch` fail only that item while retaining its
   last snapshot. `not_seen` status is assigned only after a complete,
   unblocked scan of the account. Every run and item is persisted in
   `sync_runs`/`sync_items` (migration 0001).
6. **`doctor --live` is the only other network path:** a single request with
   the approved identification; the response is validated and then
   discarded — it is a liveness probe, never a data path.
7. **Network is injectable everywhere.** The adapter takes a transport, the
   sync engine takes a provider and a clock; tests run fully offline against
   fixtures in `fixtures/synthetic/moxfield/`.

## Consequences

- Live use still requires the human steps: written permission recorded via
  `MOXFIELD_ACCESS_APPROVED`, the approved User-Agent string, and the
  account username. Nothing can make a network request by accident.
- Endpoint guesses that turn out wrong will surface as `schema_mismatch`
  quarantine warnings plus sanitized diagnostics, not crashes or corrupt
  data. Confirmed shapes replace the candidate schemas in
  `packages/providers/src/moxfield/schemas.ts`.
- Community reports (moxfield-public issue #143) suggest private-deck
  programmatic access may stay blocked by Cloudflare even for approved
  User-Agents; manual exports remain the supported path for private decks.
- Quota defaults (12 requests/minute, 100 decks per page, 10 pages) are
  conservative proposals, tunable via env; the stricter of configuration and
  provider policy always applies.
