# ADR-0005: Moxfield rate policy — hard 1 rps floor, terminal 429

Date: 2026-12-17 · Status: accepted · Scope: M3 prep (provider terms)

## Context

Moxfield support granted API access under an approved User-Agent with binding
terms (recorded in [docs/access-policy.md](../access-policy.md)): at most
1 request/second, with IP ban and permanent User-Agent revocation as the
stated penalty for violations. PLAN.md §7.3's general provider policy treats
`rate_limited` as retryable (honor `Retry-After`, back off, continue). Under
these terms a 429 is not a routine signal to wait out — it is evidence the
limit was already crossed, and the penalty is loss of the credential. The
terms also allow a misconfiguration (`MOXFIELD_REQUESTS_PER_MINUTE` set very
high) to violate the limit without any code noticing.

## Decisions

1. **The ceiling is enforced at the point of use, not only in config.**
   `RateLimiter` accepts an optional `minIntervalFloorMs`; effective spacing
   is the larger of the configured interval and the floor. The Moxfield
   ceiling lives in the provider package as
   `MOXFIELD_MAX_REQUESTS_PER_MINUTE = 60` and the CLI sync command passes it
   to `runSync` as `maxRequestsPerMinute` for every live run, so no
   configuration can schedule faster than 1 request/second against Moxfield.
2. **`rate_limited` is terminal for the scope.** `runSync` no longer retries
   after a 429 and no longer waits out `Retry-After` mid-run: the attempt
   fails immediately and the scope stops (discovery aborts; remaining decks
   are skipped and the run reports `blocked`). The last good snapshots are
   retained. The limiter keeps its generic `pauseFor` capability for future
   providers whose terms permit retry-after-wait.
3. **A single 429 is treated as a policy incident.** The run warnings state
   that the provider rate limit was exceeded and that the sync stopped
   instead of retrying, so the operator investigates before the next run.

## Consequences

- The rate limit can no longer be violated through configuration error; the
  worst case is a slow sync, never a fast one.
- A run that hits a 429 makes no further requests of any kind, matching the
  "do not get banned" priority over PLAN.md §7.3's general retry semantics.
  The deviation is Moxfield-specific and driven by the recorded terms; other
  providers keep §7.3 behavior.
- If Moxfield later documents different rate semantics, only the ceiling
  constant and the terminal-429 rule change.
