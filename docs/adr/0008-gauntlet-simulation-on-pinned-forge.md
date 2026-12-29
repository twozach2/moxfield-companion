# ADR-0008: Commander Gauntlet simulation on a pinned Forge build

Date: 2026-12-17 · Status: accepted (Phase 1) · Plan: [GAUNTLET-PLAN.md](../../GAUNTLET-PLAN.md)

> **Remediation amendment (2026-12-18):** the overnight archive review
> (gauntlet-throughput-and-correctness-remediation brief) confirmed the
> batch-granularity seat rotation below produced unbalanced evidence — with
> the two-game allocations actually used, every run restarted at permutation
> #0, pinning the focal deck to seat 1 — and that near-cap game durations
> (119-120.2 s, 93 rows) carried engine-clock-fabricated winners recorded as
> resolved wins. Decisions superseded/extended:
>
> 5. (superseded for new runs) **Seat schedule `trial-balanced-24-v2`:** the
>    24-permutation cycle now indexes unique trial SLOTS, not batch
>    ordinals. Slot i runs permutation `TRIAL_SEAT_ARRANGEMENT[i mod 24]`,
>    a deterministic arrangement rotating the focal seat 1→2→3→4 every four
>    slots: every 24-slot window covers all permutations exactly once, and
>    1,000 slots assign exactly 250 per focal seat. Batches group
>    same-permutation slots (one fixed deck order per engine process), so
>    batch size stays an execution choice. `balanced-24-v1` packs remain
>    runnable but their runs are recorded as historical pilot evidence.
> 6. (extended) **Outcome semantics v2:** the parser now captures the
>    engine's internal sim-clock termination (`Stopping slow match as draw`,
>    verified by disassembling `forge/view/SimulateMatch` in the pinned
>    build: the game Runnable runs under a wall-clock `TimeLimitedCodeBlock`
>    at `GameRules.getSimTimeout()` seconds; on expiry the engine prints the
>    marker to stdout, force-ends the game as `GameEndReason.Draw`, and the
>    game-over report still prints outcome lines — any winner they carry is
>    fabricated). Clock-terminated games are recorded with
>    `outcome = focal_outcome = 'timeout'` and `end_reason = 'engine_clock'`,
>    never as a resolved win/loss or genuine draw. The parser also scans
>    stderr for unsupported-card warnings (Phase 0: they print on stderr).
> 7. (added) **Evidence classes and experiment identity:** runs record an
>    allocation-independent `experiment_key` (compatibility dimensions:
>    pack identity, focal functional hash, engine build, seat policy,
>    time limit, rules profile, adapter version) and an `evidence_class`
>    (`certified` for v2 runs, `historical_pilot` for legacy). Legacy rows
>    are flagged `legacy_pilot` (plus `suspect_engine_clock` for near-cap
>    wins) by an idempotent, non-destructive backfill that runs on database
>    open; raw outcomes are never rewritten. Standings aggregate from the
>    run's recorded focal outcome/seat, not first-match deck lookup, so
>    mirror pods classify by role.
> 8. (added) **Throughput note:** the observed ~335 slots/hour ceiling came
>    from scenario-count-capped concurrency plus two-game batches paying
>    the full JVM boot cost per game. Phase B replaces per-deck scenario
>    tasks with a global bounded worker pool over durable slot leases;
>    certified runs use allocations large enough (≥100 games/archetype)
>    that seat-grouped batches amortize boot cost.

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

> **Amendment (2026-12-28, qualification milestone):** the pinned engine
> moved from `2.0.17-SNAPSHOT-12.17` (sha-256 `614a6923…149ae4`, build.txt
> `2026-12-17 18:13:41`) to the verified dated snapshot
> `2.0.17-SNAPSHOT-12.27` (sha-256
> `f7f9ad60e89ede2d8ec2edf1866fbed418dae2297c6173ba4b10021d8f69ac3a`,
> build.txt `2026-12-27 18:13:59`, jar name unchanged). The 12.17 pin and
> its Phase 0 evidence above remain the historical record for that build;
> nothing in them is reinterpreted. The migration was explicit: the
> launcher/adapter build-stamp checks, the qualification runner
> (`scripts/test-forge-pilot.sh`), and the documented `FORGE_HOME` paths all
> pin `2026-12-27 18:13:59` and fail closed on any other engine. All three
> real fixture groups (default 281/281, stock-first 16/16, recast 64/64)
> passed on the new candidate with a freshly frozen launcher, and the
> initialized-headless startup inspection re-confirmed offline/no-telemetry
> behavior (0 TCP connections across 27 samples, empty isolated home,
> no engine-clock flag). Until a future amendment says otherwise, the
> 12.27 candidate is the only engine the gauntlet may run.

> **Amendment (2026-12-28, replacement pin):** the 12.27 installer was
> removed from the rotating upstream release. Its historical evidence is
> retained above and does not qualify the replacement. Use
> `2.0.17-SNAPSHOT-12.28` (build stamp `2026-12-28 18:15:08`). The
> upstream installer archive SHA-256 is
> `b7600131944791a612ef79146739b25554ca40da2542060232e501ba4d271f0a`;
> the desktop jar SHA-256 is
> `c449390080e4a276df312f21f1a76a58a7c98391ee893f80977aba29d84cbd5f`.
> Retain the installer separately from Git. All three real fixture groups
> passed with network access denied (default 281/281, stock-first 16/16,
> recast 64/64). Deck reviews must bind to the new engine, resources, launcher
> and recipe identities; do not pool results with either older pin.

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
