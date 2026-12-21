# ADR-0009: Durable Gauntlet Experiment Queue and Worker Pool

Date: 2026-12-18

## Status

Accepted (implements the Gauntlet remediation brief, Phase B; extends
[ADR-0008](./0008-gauntlet-simulation-on-pinned-forge.md)).

## Context

Phase A (ADR-0008 remediation amendment) made evidence trustworthy: engine
clock terminations are classified instead of being recorded as fabricated
wins, seats follow the trial-balanced-24-v2 schedule, and every run carries
an experiment key and an evidence class. But the execution model remained
"one CLI invocation = one benchmark run": a laptop sleep, a crash, or an
interrupted drain lost allocation state, and throughput was bounded by how
long one foreground process could stay awake.

The remediation brief (§5) calls for a durable slot ledger with a worker
pool: experiments live in the database, work is claimed in lease-protected
batches, and any number of short-lived worker invocations can finish a
long-lived experiment.

## Decision

### Slot ledger (migration 0005, additive)

- `gauntlet_experiments`: one row per experiment key (see ADR-0008
  amendment §4.2), with `status` (`active`/`paused`/`canceled`),
  `priority`, and `target_games_per_archetype`. The experiment key is the
  allocation-independent identity; growing `--games` extends the same
  experiment rather than forking a new one.
- `gauntlet_experiment_slots`: the unit of work is one **slot** — one
  trial at one seat arrangement in one scenario. Slots are created
  per-scenario in contiguous index order by `ensureExperimentSlots`
  (idempotent delta insert: extending only adds missing slots).
  State machine: `pending → leased → resolved | failed`, with
  `attempts` enforcing a retry budget (5) before `failed` is terminal.
  Outcomes, end reasons, focal seat, and schedule version are recorded
  per slot, mirroring `gauntlet_trials`.
- `gauntlet_batch_leases`: one lease covers the slots of one engine batch
  with a heartbeat and TTL. `reapExpiredLeases` requeues expired slots or
  parks them as `failed` once the retry budget is spent.

### Claim semantics

`claimNextBatch` runs in a single transaction: it picks the
highest-priority `active` experiment with the fewest resolved slots, takes
the largest pending group of **same seat-order** slots (batching
same-permutation slots keeps one JVM process per permutation, which is
what the engine needs), flips them to `leased`, bumps `attempts`, and
inserts the lease. Only an active, unexpired lease may record results for
its slots. If a replacement worker reclaims a slot, the original batch
may still finish computing, but its delivery is discarded. Duplicate
delivery from a completed lease is a no-op.

### Worker

`runExperimentWorker` (packages/simulation) runs N parallel loops of
reap → claim → stage decks (once per process) → run batch → classify
slots with the Phase A clock semantics → complete. Interruptions
(crash mid-batch, watchdog breach, zero-game engine exit) requeue
unresolved slots with their `interruptionReason` on the slot row; the
retry budget bounds the damage a systematically broken deck can do.
`drain` mode exits when nothing is claimable **and** no other worker
holds an active lease.

A busy SQLite heartbeat logs and tries again at the next tick. The worker
backs off on transient scheduling contention and retries result writes
without replaying games. `SIGINT` and `SIGTERM` stop new claims while
allowing current batches to settle.

Two implementation notes that bit during validation:

- The staged deck directory must be `path.resolve`d to an absolute path:
  the engine resolves a relative `-D` inside its own install directory
  and silently plays zero games (Phase 0 finding, rediscovered the hard
  way).
- Poll sleeps must keep their timer ref'd. An unref'd poll timer let the
  event loop drain while loops waited for peers' leases, so the process
  exited silently before the final report was written.

### CLI surface

`gauntlet enqueue` (registers the pack, computes the experiment key,
find-or-creates the experiment, ensures slots; eligibility gates: active
status, not labeled `benchmark-reference`, ruleset audit fail-closed,
bracket label must match the pack), `gauntlet worker`
(`--parallel/--batch-size/--poll/--no-drain/--json`), `gauntlet status`
(list or per-experiment with seat coverage, throughput, ETA), and
`pause`/`resume`/`cancel`/`prioritize`/`extend`. The six stock reference
decks are labeled `benchmark-reference` and are excluded as subjects
(they remain available as opponents).

## Consequences

- Long experiments survive crashes, restarts, and parallel workers; the
  slot ledger is the authoritative allocation state.
- Sampling can move from the tick-driven benchmark loop to
  `gauntlet worker` invocations (crontab/driver decision pending), with
  the tick loop retained as a fallback.
- Small allocations cost proportionally more engine boots (one JVM per
  permutation group); batches should be left at 12+ when throughput
  matters.
- `evidence_class` semantics carry over: worker-recorded trials are
  `certified` when produced by a v2 seat policy and a current engine
  build.
