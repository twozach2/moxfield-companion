# ADR-0008: Commander Gauntlet simulation on a pinned Forge build

Date: 2026-12-17 · Status: accepted (Phase 1) · Plan: [GAUNTLET-PLAN.md](../../GAUNTLET-PLAN.md)

> **Amendment (2026-12-17, same day):** the pinned engine moved from stable
> `forge-2.0.16` to the dated daily snapshot `2.0.17-SNAPSHOT-12.17`
> (sha-256 `614a6923…149ae4`, build.txt `2026-12-17 18:13:41`). Reason: the
> user's curated benchmark pack requires the Dune Universes-Beyond commanders
> (Baron Vladimir Harkonnen in Graveyard; Muad'Dib and Princess Irulan as
> future candidates), and 2.0.16 implements none of them. The snapshot
> implements all three with real scripted abilities, verified by content
> inspection and a fresh-process game. A dated snapshot is still a pin (the
> build timestamp + sha-256 + jar name identify it exactly), and the engine
> build remains part of every run's config digest, so trials from the two
> builds never mix. The full Phase 0 battery was re-run against the snapshot
> (see docs/gauntlet-phase0-findings.md); 36/37 synced decks are now fully
> supported (only Big Butts/Baldin remains unimplemented).

## Context

The companion records deck snapshots and audits them, but says nothing about
how a deck actually plays. The Commander Gauntlet extension simulates
four-player Commander games between a focal deck and curated archetype
opponents, and reports win/loss/draw/timeout/error coverage with Wilson
intervals from recorded trials only. Phase 0 (feasibility) was completed
first and is recorded in [docs/gauntlet-phase0-findings.md](../gauntlet-phase0-findings.md).

## Decisions

1. **Engine: Forge, pinned release `forge-2.0.16`** ("Star Trek Release",
   sha-256 recorded in the findings doc), installed outside the repository
   and located via `FORGE_HOME`/`FORGE_JAR`. The engine is never bundled and
   never fetched by the tool; validation gates on the engine's own local
   card database (`res/cardsfolder`, `res/editions`). XMage remains the
   fallback only if a future pinned build breaks the simulation contract.
2. **The adapter owns the watchdog; the engine clock flag is banned.** The
   engine's `-c` clock claims to call timeouts "a draw" but empirically
   fabricates a winner (Phase 0). Batches run under an adapter wall-clock
   cap (`games × timeLimitPerGameMs + boot budget`); unfinished games are
   recorded as `timeout`, never as a draw or loss.
3. **Deck validation never trusts the engine.** Forge silently drops
   unknown cards and still "completes" the game (Phase 0), so
   `validateDeck()` resolves every card name and set code against the
   engine's card database before any spawn, and the adapter aborts a batch
   if the engine ever reports `An unsupported card was requested`.
4. **No reproducibility via seeds in this build.** The undocumented `-S`
   flag exists but the same seed produced different games (Phase 0). The
   adapter still derives and passes per-batch seeds
   (`deriveGauntletSeed(runId, scenarioId, batchIndex)`), recorded as intent;
   if a future build honors seeds, recorded schedules replay exactly.
5. **Seat balance comes from the schedule, not the engine.** `balanced-24-v1`
   cycles all 24 seat permutations of the pod (domain: `balanced24SeatOrder`,
   factoradic k-th permutation). Rotation granularity is the BATCH (an
   engine process runs one fixed deck order for its whole `-n` count), so a
   full ordering cycle spans 24 batches of a scenario; within-batch trials
   share that ordering. The engine's start player is not observable in sim
   logs and is treated as engine-internal noise averaged over the schedule.
6. **Trial taxonomy (GAUNTLET-PLAN.md §5.6):** `gauntlet_trials.outcome`
   stores the raw game shape (`win` when some seat won, `draw`, `timeout`,
   `error`); `focal_outcome` stores the focal deck's perspective
   (`win`/`loss`/`draw`/`timeout`/`error`). Analytics aggregate focal
   outcomes; W/L/D, timeouts, and errors are never merged.
7. **One JVM per batch, sequential scenarios in Phase 1.** Batches default
   to 50 games (`GAUNTLET_GAMES_PER_BATCH`) to amortize the ~2s card-database
   load and JIT warmup. Parallel workers, leases/heartbeats, and resume are
   Phase 2; the trial table's `(run, scenario, trialIndex)` uniqueness is
   already in place for that.
8. **Pack manifests are immutable and digest-bound.** A pack id
   (`pack-<slug>-<digest8>`) plus sha-256 over the manifest file bytes
   identify content; `registerBenchmarkPack` is idempotent and never
   overwrites. Scenarios pin opponents by deck id + revision id +
   functional hash; a drifted deck invalidates the pack (recreate it).
9. **Focal decks must pass their ruleset audit before simulation.** The
   `gauntlet benchmark` CLI gates on the same audit engine the `audit`
   command uses (draft rulesets require `--allow-draft`).
10. **Safety:** engine processes spawn via argument arrays with an empty
    environment (no secrets, no Moxfield credentials, no network use), never
    through a shell; deck file names are sanitized; deck boards other than
    commanders/mainboard are rejected rather than silently dropped.

## Consequences

- Measured throughput on the pinned build (4-player Commander, one JVM):
  ~41s/game average, 1.24 GB peak RSS; a full 6,000-game pack fits in ~3-4h
  wall once Phase 2 parallelizes workers across cores.
- Every recorded number traces to an engine process invocation (batches
  table) and parsed engine output (trials table); nothing is invented.
- The parser fails closed: completion lines it cannot classify abort the
  run instead of inventing outcomes.
