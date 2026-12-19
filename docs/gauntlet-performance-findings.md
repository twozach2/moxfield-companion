# Gauntlet performance findings (remediation brief Phase C)

Status: **in progress** — before/after measured on real games; batch/worker
sweep pending an idle engine lane. This document reports what the database
supports; provisional numbers are marked.

## Methodology

- All rates come from recorded timestamps in `gauntlet_runs` /
  `gauntlet_experiment_slots`, never from wall-clock impressions.
- "Before" is the legacy-pilot era (`evidence_class='historical_pilot'`):
  one CLI invocation per deck×pack pair, 2-game batches, one JVM boot per
  batch.
- "After" is the durable worker (ADR-0009) draining a certified 600-slot
  experiment at the production defaults (`--parallel 6`, batch size 12,
  seat-grouped batches).
- The sweep matrix (`scripts/gauntlet-performance-sweep.mjs`) measures
  `{parallel, batchSize}` cells with process-level RSS/CPU sampling; each
  cell drains only its own freshly extended slots, pauses all other
  experiments, and refuses to start unless the engine lane is idle
  (no active leases, no running runs).

## Before: legacy-pilot era

- 310 complete runs, 3,722 trials, span 2026-12-18 01:00→13:32 UTC
  (12.5 h) → **298 trials/hour sustained**.
- Best full-clock hour buckets: 396, 384, 372, 372, 372, 348 trials.
- Consistent with the brief's observed "~335 slots/hour ceiling": the
  bottleneck was per-batch JVM boot cost (≈45 s) amortized over 2-game
  batches, plus concurrency capped by per-deck scenario counts
  (phase0 findings §5; ADR-0008 amendment decision 11).

## After: durable worker, production defaults (final)

Irulan drain (`50e91de3`, 600 slots, pack-bracket4-core-v2, target
100/archetype), complete:

- Resolving window 16:20:07→16:46:57 UTC: **600 slots in 26m50s →
  ~1,341 slots/hour steady-state** (4.5× the 298/h sustained legacy
  rate, 4.0× the ~335/h ceiling; brief target was ≥2×).
- The same worker invocation then drained a second experiment (Hinata,
  60 slots enqueued mid-run) with no idle gap and no manual
  intervention: 204 batches, 660 slots total, 0 requeued, 0 failed,
  exit 0 — the brief §7.7 "workers remain busy whenever eligible work
  exists" acceptance, observed live.
- The tail experiment resolved slower (60 slots in 5m40s ≈ 636/h) as
  expected: small final batches pay boot cost with little amortization.
- Game duration distribution: 307/376 sampled games under 20 s, 52 in
  20–40 s, 6 above 60 s — Irulan's matchups are fast, so this cell
  flatters throughput relative to slower metas; the sweep adds
  comparable workloads.
- Correctness under load: 3 engine-clock timeouts correctly classified
  (`timeout`/`engine_clock`), 597 natural wins, 0 failed slots, 0
  duplicates; the run's whole-report JSON landed intact (see the
  report-loss fix in ADR-0009).

## Batch-size / worker-count sweep

Matrix: parallel ∈ {2, 4, 6, 8} × batch ∈ {4, 12}, two machinery-deck
experiments (explicitly override-flagged; canceled at the end so their
trials never re-enter the active queue or inference-grade standings).

```
node scripts/gauntlet-performance-sweep.mjs --yes
```

Each row reports: slots, wall time, slots/hour, JVM boots,
boot-seconds-per-slot, peak engine RSS, peak concurrent JVMs, and
aggregate JVM CPU seconds.

Methodology note, reported per the brief's honesty requirement: the
first sweep attempt aborted with no data — its pause step matched
full-length experiment ids against the status list's 8-character
prefixes, so nothing was paused and the first cell began draining the
whole queue. The attempt was killed at a 2-hour cap; no sweep rows were
recorded, and the incident doubles as an unplanned interruption test
(worker killed mid-batch: no duplicated results, interrupted slots
requeued via lease expiry, ~490 slots of a bystander experiment
completed correctly before the kill). The script now matches by prefix,
aborts if any non-sweep experiment still holds pending slots after the
pause step, and the sweep re-runs bounded.

Sweep results (final run, 8 cells, exit 0):

| parallel | batch | slots | wall_s | slots/h | jvm_boots | boot_s/slot | peak_rss_mb | peak_java | java_cpu_s | requeued | failed |
| -------- | ----- | ----- | ------ | ------- | --------- | ----------- | ----------- | --------- | ---------- | -------- | ------ |
| 2        | 4     | 24    | 249    | 347     | 25        | 10.4        | 2690        | 2         | 26         | 1        | 0      |
| 2        | 12    | 24    | 250    | 346     | 24        | 10.4        | 2326        | 2         | 18         | 0        | 0      |
| 4        | 4     | 24    | 127    | 680     | 24        | 5.3         | 3929        | 4         | 12         | 0        | 0      |
| 4        | 12    | 24    | 179    | 483     | 24        | 7.5         | 4173        | 4         | 35         | 0        | 0      |
| 6        | 4     | 24    | 146    | 592     | 24        | 6.1         | 5617        | 6         | 60         | 0        | 0      |
| 6        | 12    | 24    | 183    | 472     | 24        | 7.6         | 5653        | 6         | 162        | 0        | 0      |
| 8        | 4     | 24    | 168    | 514     | 24        | 7           | 7802        | 8         | 166        | 0        | 0      |
| 8        | 12    | 24    | 149    | 580     | 24        | 6.2         | 7390        | 8         | 181        | 0        | 0      |

Reading the matrix honestly:

- **The batch dimension is ineffective at 24-slot cells.** With only
  2 slots per scenario, same-seat-order groups max out at 1–2 slots,
  so every cell ran ~24 JVM boots regardless of `--batch-size`
  (visible in the identical `jvm_boots` column). These cells measure
  the boot-dominated regime; the production drain's 1,341 slots/hour
  came from 12-slot seat-grouped batches that amortize boot cost —
  the two numbers measure different regimes and must not be compared
  directly.
- **Parallel scaling:** 2 → 4 JVMs doubles resolved throughput
  (347 → 680/h); beyond 4 the cells are too small to separate signal
  from noise (472–680/h across 4/6/8). At production scale the
  parallel-6 profile held ~1,341/h.
- **Memory scales linearly at ~0.9–1.0 GB RSS per engine JVM**
  (2.3 GB at 2 JVMs → 7.4–7.8 GB at 8), matching the live drain
  observation. Committed heap stays far below the 4 GB `-Xmx`.
- Correctness held in every cell: zero failed slots; the single
  requeued slot (cell 2×4) was a transient engine exit, requeued and
  completed within the same cell.

## Resource profile (chosen from evidence)

**Default: parallel 6 × batch 12** (the current production defaults,
4 GB heap per JVM). Evidence: at production scale this profile
delivered ~1,341 slots/hour with 5.6–6.0 GB total engine RSS and
roughly half the machine idle (778 % of 1600 % CPU), leaving headroom
for the OS and interactive work. Parallel 8 adds ~2 GB RSS for no
measured throughput gain at sweep scale. For smaller machines,
parallel 4 peaks at ~4.2 GB engine RSS while still more than doubling
the legacy sustained rate.

## Warm workers

Deferred per the brief: warm/reused JVMs are only worth evaluating if the
sweep shows boot cost still dominating after batching. Current evidence
says the opposite — with 12-game batches, boot cost is ≈1–2 % of batch
wall time.

## Standard-scale and interruption tests

- Interruption, graceful (planned, verified): SIGINT to the worker
  mid-drain on a fresh extension — the worker finished its 3 in-flight
  batches (12 slots), claimed nothing new, exited 0 with
  `stoppedBecause: "aborted"`, and the ledger ended at 168/168
  resolved with every slot recorded exactly once.
- Interruption, hard kill (unplanned, verified by the sweep incident):
  a worker killed mid-batch leaves leased slots that requeue via lease
  TTL; the retry run completed them with zero duplicated recordings
  and zero data loss.
- Standard scale: the Irulan 600-slot drain is the first certified
  standard-scale run (~44 min wall including ramp). The full
  6,000-slot standard deck run remains scheduled (roughly 4–5 hours
  at observed rates).

## 2026-12-18 evening: two failure modes above parallel 6

Two independent saturation modes were found while pushing past the chosen
profile, and both are now understood and mitigated.

### Mode 1: memory — parallel 12 at 4 GB heap swapped the machine dead

Twelve JVMs (4 GB heap each) loading the 34k-card database simultaneously
pushed the system to 18.4 GB of 19.4 GB swap in use: ~54 minutes with zero
games completed (watchdog kill + lease requeue churn), then JVMs died and
were replaced into the same thrash. Parallel 8 sweep cells never showed
this, so the safe process ceiling on this 16-core/48 GB host is 8. Actual
per-JVM RSS is ~0.8-1.0 GB; the heap cap only matters for spikes, but the
simultaneous DB load across many JVMs is what evicts everything else.

### Mode 2: scheduler — small batches spawned a thread storm

The first parallel-8 re-measure ran on a ragged allocation (60 slots per
scenario: only 2-3 slots per seat permutation), so every batch held 2-3
games and each worker loop rebooted a JVM every few minutes. With 8
concurrent JVMs each sizing GC and boot thread pools from all 16 cores,
load average reached 440 on a 16-core machine; individual JVMs starved to
17-50 % CPU and per-game wall time inflated ~4x (measured 60 core slots
in 9.3 min = 387/h against a 1,341/h baseline on the same experiment).

Mitigations, both verified by tests:

- **Seat-cycle-aligned allocations.** `nextSeatCycleCount` (domain) rounds
  requested `--games` up to a multiple of the 24-permutation cycle in
  `gauntlet enqueue` and `gauntlet extend`, with a stderr note when it
  adjusts. Full permutation groups keep engine batches at full size, so
  boot cost amortizes the way it did in the 12-game batches.
- **Per-JVM CPU view cap.** `FORGE_ACTIVE_PROCESSORS` (default 0 = JVM
  default) adds `-XX:ActiveProcessorCount=N`; two is the working value at
  parallel 8 on this host. Concurrent processes otherwise each believe
  they own all 16 cores and spawn a hundred-plus threads between them.
  Game semantics are untouched: this only changes JVM scheduling views.

### Game-length variance dominates real throughput

Per-scenario average game duration for the same focal deck (resolved
slots): stax 15s, control 25s, graveyard 26s, aggro 28s, midrange 29s,
combo 64s — with 120s clock-capped maxima in every scenario. Mixed-table
pods (focal + stax + graveyard + midrange opponents together) average
~127s per game, so the table pack drains at ~300/h where same-archetype
fast pods deliver ~1,300/h at the same parallelism. Throughput claims
must therefore be per pack mix, not a single blended number: a fast-mix
standard-scale run at parallel 8 projects ~1,700-1,800/h, while
mixed-table evidence costs 4-6x more wall time per slot.

## 2026-12-19: overnight standard-scale drain (closing numbers)

The parallel-8 profile with FORGE_ACTIVE_PROCESSORS=2 and seat-cycle-aligned
allocations ran one continuous 7.5-hour session (worker PID 84296,
22:27-06:00 UTC) and drained 12,162 slots with zero failures (8 lease-TTL
requeues re-ran exactly once; stoppedBecause: drained, exit 0). Certified
at completion: Irulan old build 6,048/6,048, Irulan new build 6,048/6,048,
Muad'Dib core-v2 1,152/1,152, Muad'Dib table-v3 288/288.

Sustained rate over the session was ~1,450-1,600/h on the fast core-v2 mix
at parallel 8 (vs 1,341/h at parallel 6 in the Phase C baseline), with
load average staying in the 20s and no swap growth. Per-scenario game
duration again dominated the slow stretches (table pods ~127s/game).

First full-deck A/B across two builds (Princess Irulan Corrino, 6,048
games per build, same pack/engine/seat schedule, differing only in
functional hash): aggro 41.0->47.8 (+6.8), graveyard 69.8->75.8 (+6.0),
midrange 61.7->63.8 (+2.1), stax 38.8->40.9 (+2.1), control 58.9->56.5
(-2.4), combo 80.3->78.6 (-1.7). Overall ~58.4%->~60.6% (+2.2). The
pillow-fort edit (Ghostly Prison, Propaganda, Gleaming Splendor, Sting,
Krang, Tataru in for the signets, Swiftfoot, Generous Gift, Fate
Unraveler) is a net improvement whose cost shows only in the two
slowest-matchup scenarios. Stax remains the deck's weak point (40.9%).
