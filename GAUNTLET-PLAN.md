# Moxfield Companion — Commander Gauntlet

## Product specification and implementation plan

**Status:** Proposed extension to the existing Moxfield Companion PLAN.md  
**Date:** December 17, 2026  
**Primary objective:** Run thousands of actual simulated Commander games against a consistent set of archetype benchmarks for every imported deck, then expose measurable matchup strengths, weaknesses, and test history.

---

## 1. Product vision

A deck's mana curve, card ratios, price, and theoretical combo lines are useful, but none of them answers the question: **How does this deck actually perform against other decks?**

Add a **Gauntlet** feature to Moxfield Companion. A gauntlet takes an immutable deck revision and repeatedly plays it in simulated multiplayer Commander games using an existing game engine. Its opponents are real, curated Commander decklists representing recognizable archetypes.

Every game starts with a shuffled library and a new game state. Automated pilots draw cards, mulligan, develop mana, cast spells, make attacks, interact with other players, and attempt to win, to the extent supported by the engine. Other players are allowed to interact with one another. The result of each individual game is recorded.

The user can open any deck and see its test history, win/loss/draw counts, relative performance against specific archetypes, and how much evidence supports those observations. A collection-wide view shows which decks have been tested and makes comparisons possible.

This is a performance benchmark under a specific simulation model, not a prediction of an exact real-world win rate. The goal is repeatable evidence for deckbuilding decisions.

### 1.1 What this feature is not

- A statistical estimate of what would happen in games that were never played.
- A goldfish-only opening-hand simulator.
- A card-tag heuristic that assigns a fictional win percentage.
- An attempt to implement the complete Magic rules from scratch.
- An LLM making every gameplay decision.
- A replacement for human playtesting or personal match history.
- A deck editor or automated Moxfield write integration.
- A power-level classifier that automatically declares a deck to be Bracket 4 or cEDH.

Use one real game engine, a fixed opponent pack, a batch runner, a durable results store, and a clear report. Improve simulation fidelity and performance only where measured evidence justifies the work.

## 2. User experience

### 2.1 Deck page

Add a Gauntlet panel to each deck:

- Latest run status: Not tested / Queued / Running / Paused / Completed / Needs attention.
- Deck revision and last tested date.
- Games requested, played to a resolved outcome, timed out, and failed.
- Overall observed win rate and matchup breakdown.
- Best and worst measured matchups with sample sizes and uncertainty.
- Test configuration: benchmark pack, engine build, pilot and rules profile, games per archetype.
- Coverage notice if cards, game mechanics, or pilots are not adequately supported.
- Buttons: Run gauntlet, View report, and Retest current revision; pause/resume for runs that can be controlled by the user.

Do not present an untested deck as a 0% win-rate deck. Mark a result from an older functional revision as historical, not current.

### 2.2 Set up a run

Present a deliberately simple dialog.

| Preset             | Games per archetype | Total for six archetypes | Intended use                           |
| ------------------ | ------------------: | -----------------------: | -------------------------------------- |
| Smoke test         |                  20 |                      120 | Validate deck load and engine behavior |
| Quick              |                 100 |                      600 | Early feedback or rough screening      |
| Standard (default) |               1,000 |                    6,000 | Meaningful per-deck benchmark          |
| Deep               |               2,000 |                   12,000 | Investigate close matchups             |
| Extended           |               5,000 |                   30,000 | Narrower sampling uncertainty          |

Allow a custom games-per-archetype value. Select a versioned benchmark pack, normally the one matching the intended play environment. The default for Zach's tuned Commander decks should be a reviewed high-power / Bracket 4 pack, not cEDH unless selected separately.

The user does not need to choose JVM settings, thread counts, log modes, or shuffle seeds in the normal interface. Put those in an advanced execution configuration or CLI.

### 2.3 Collection page

A single **Run gauntlet for all decks** action queues valid current revisions, checks existing equivalent completed trials, and runs outstanding work in the background. Show the total work before confirmation and make the job pausable.

Example library view:

| Deck                | Coverage      | Overall     | Aggro  | Control | Combo   | Stax   | Midrange | Graveyard |
| ------------------- | ------------- | ----------- | ------ | ------- | ------- | ------ | -------- | --------- |
| Muad'Dib            | 6,000 / 6,000 | Available   | Result | Result  | Result  | Result | Result   | Result    |
| K'rrik              | 2,100 / 6,000 | Provisional | Result | Result  | Running | Queued | Queued   | Queued    |
| Thrasios / Silas    | Queued        | —           | —      | —       | —       | —      | —        | —         |
| Ingris Stingerquill | Needs review  | —           | —      | —       | —       | —      | —        | —         |

These rows are a UI illustration, not simulated results. No actual trials have been performed for this document.

Use a color-coded matchup matrix, with accessible text labels and sample counts on drill-down. Compare only compatible test configurations. Provide filters for benchmark version, deck bracket preference, recency, status, and tested revision.

The collection page should show **unique completed games** per deck, not the aggregate of multiple retries, repeated report views, or old results silently merged into a current revision.

## 3. Define the opponent gauntlet

### 3.1 Initial archetypes

| Archetype              | What it tests                                           | Expected opponent behavior                       |
| ---------------------- | ------------------------------------------------------- | ------------------------------------------------ |
| Aggro                  | Early pressure, defensive interaction, survival         | Deploy threats and attack aggressively           |
| Midrange / value       | Long-term resource generation and incremental advantage | Develop mana, establish engines, trade resources |
| Control                | Resilience to removal, counters and board resets        | Hold interaction and disrupt threats             |
| Combo                  | Speed, ability to disrupt wins, recovery                | Assemble and attempt executable winning lines    |
| Stax / tax             | Ability to function under resource restrictions         | Deploy restrictive permanents and leverage them  |
| Graveyard / reanimator | Recursion, graveyard disruption and resilience          | Develop graveyard value and reanimate threats    |

Later additions might include Voltron, tokens, infect, aristocrats, or a mixed-pod benchmark. Do not start with a dozen archetypes or several incompatible power bands. Six differentiated matchups are enough to validate the product.

Archetype labels are curated properties of specific benchmark decks, not assumptions inferred only from their commanders.

### 3.2 Benchmark pack

Use **three distinct, curated 100-card opponent decks per archetype** for the default four-player game. That is an 18-list pack, ideally assembled from approved, locally imported deck snapshots. A pack can reuse lists across scenarios only when this is deliberate and documented.

For each scenario:

1. Load the focal deck.
2. Load the same three benchmark opponents for the selected archetype.
3. Seat all four players in a balanced rotation.
4. Play a complete game under the selected rules profile.
5. Reset the game and repeat.

A matchup therefore means, for example, "Muad'Dib against three distinct control decks in the B4 benchmark pack." It does **not** mean a typical human mixed-archetype Commander table or that all control decks are represented.

This homogeneous-pod design isolates strategic pressure and keeps comparisons understandable. It will also create atypical dynamics (three stax decks may suppress one another, for instance). Report the exact scenario. Mixed pods can become an additional report later instead of silently changing the original workload.

If only one or two suitable benchmark decks are available for an archetype, a development run may reuse lists with independently shuffled libraries; mark the pack as provisional and identify duplicates. Do not market such a result as broad archetype coverage. A published standard pack requires reviewed distinct opponents.

Reference results and competitive matches are different leagues. The benchmark
and experiment ledgers store reference evidence only. A competitive match
would pin the exact revision and reviewed policy for each of the four seats;
its results must use a separate ledger and standings, never a reference pack.
The [competitive identity command](docs/gauntlet-pilot-evaluation.md#reference-and-competitive-leagues)
validates the proposed identity, not qualification or admission to play.

### 3.3 Benchmark quality and versioning

A meaningful benchmark must be a credible decklist, not intentionally weak or artificially perfect. Review the actual lists for legal card identities, commander and color identity, intended rules profile, mana base, executable win conditions, interaction, and appropriate power.

Maintain immutable manifests:

    packId: commander-high-power-v1
    rulesProfile: reviewed-commander-profile-v1
    scenarios:
      - id: aggro
        opponents: [snapshot-a, snapshot-b, snapshot-c]
      - id: control
        opponents: [snapshot-d, snapshot-e, snapshot-f]
      # Four additional scenarios
    seatPolicy: balanced-24-v1
    pilotProfile: forge-native-v1

The identifiers above are illustrative. Store actual functional deck hashes and a digest of the manifest. Record when and why pack lists change; changes produce a new pack version. Do not automatically change the benchmark whenever someone edits a personal Moxfield list.

Freeze and validate rulesets for each run. Use the app's reviewed rules profile rather than assuming the latest upstream bans or bracket rules are already implemented. Commander brackets and legality are distinct from results. Never infer a bracket from observed win rate alone.

### 3.4 Fair comparison

Rotate the focal player's seat/start position equally, and rotate opponent placements. A full cycle can cover the 24 permutations of four seats. For 1,000 trials, choose the remainder schedule so the focal deck occupies each seat exactly 250 times; opponent permutations should be as balanced as possible. Record actual starting player separately from seat index and verify how the selected engine chooses that player. If the engine cannot enforce starting player directly, document and measure observed balance.

Use deterministic trial scheduling. If the pinned engine exposes reproducible random seeds, derive separate trial seeds from a run seed and trial index. Record the seeds and guarantee different games do not accidentally reuse the same random stream. If no supported seed interface exists, document this limitation and do not advertise exact replayability.

All focal decks compared in one matrix should use the same pack version, engine build, rules profile, pilot version, seat policy, game limits, and requested allocation. Each deck gets its own actual game trials. Do not count one game repeatedly as independent new evidence for multiple focal decks.

## 4. Game simulation engine

### 4.1 Recommendation: evaluate Forge first

Use Forge as the first candidate rather than writing a game engine. Forge is a Magic rules engine with automated play and a documented command-line simulation mode.

Its documentation describes a Commander format option, multiple deck inputs, running multiple games, a deck directory, winner-only output, and a per-game time limit. For example, subject to confirming the exact launcher and syntax in the pinned version:

    <forge-launcher> sim -f Commander -D /path/to/cached-decks \
      -d focal.dck aggro1.dck aggro2.dck aggro3.dck \
      -n 50

Treat this as a capability hypothesis, not a tested command. The published example demonstrates multiplayer simulation; prove the four-player path, multiplayer game rules, deck loading, and outcomes using the intended Forge release before committing to it.

The engine can handle supported rules and interactions. The native AI is not equivalent to an expert Commander pilot. Forge's own AI documentation acknowledges limitations, particularly around complex combinations and strategic play. That matters for decks such as K'rrik, Muad'Dib, Thrasios/Silas, Tayam, and other synergy/combo lists.

### 4.2 Required engine adapter contract

Define a thin adapter interface inside the application boundary:

    interface SimulationAdapter {
      probe(): Promise<EngineCapabilities>;
      validateDeck(snapshot: DeckSnapshot): Promise<DeckSupportReport>;
      runBatch(request: BatchRequest): AsyncIterable<EngineEvent>;
      stop(batchId: string): Promise<void>;
    }

Inputs:

- Pinned engine executable/build and versioned pilot profile.
- Validated local deck snapshots and canonical engine card identifiers.
- Four player slots and their trial permutations.
- Requested unique trial identifiers and optional seed information.
- Game time limits and output mode.

Outputs:

- Batch and game start events.
- A terminal event per actually started and completed game, with outcome and reason.
- Where supported: turn count, winner, duration, end condition, player eliminations and relevant compact telemetry.
- Errors with enough context for diagnosis.
- Adapter capability metadata.

Do not treat the standard CLI as already exposing every field. Probe first. Winner-only output may reduce logging overhead, but it is insufficient if timeouts and genuine draws cannot be distinguished. Start with a parser for supported CLI output; if necessary, implement a small headless JVM runner or minimal instrumentation that writes structured per-game results. The runner should reuse Forge's rules rather than recreate them.

### 4.3 Game fidelity gates

Before permitting standard-scale tests, demonstrate a genuine four-player Commander game with:

- Valid commander zones and deck size, life totals, mulligan and draw behavior.
- Player turns, mana payments, permanents, combat, spells and the stack.
- Interaction such as a removal spell or counterspell resolving correctly.
- Supported victory conditions and player elimination.
- Rules enforcement for commander damage, poison, and alternate wins where applicable.
- Partner commanders and recently released cards verified for the lists being tested.

Unsupported cards must be explicitly identified. Do not silently replace them, ignore their rules text, or pretend that a deck's primary combo worked. A valid imported list can still be untestable in the current engine.

Validate several representative lines with targeted scenario fixtures. For example, check that a landfall deck can create and resolve repeated landfall triggers, a poison deck can eliminate opponents via its intended rules, and a combo deck's pilot can actually execute a known winning sequence if it becomes available. This is engine/pilot validation, not a claim that any particular user deck wins.

Use two distinct quality flags:

- **Rules support:** whether the engine implements the deck's required mechanics and cards.
- **Pilot confidence:** whether the automated strategy has demonstrated its key gameplay lines.

Block runs for unsupported mechanics that would invalidate the deck. Mark pilot-limited results clearly; suppress definitive rankings where a crucial win condition is not executed by the pilot. Archetype-wide bias applies equally to opponents: a control or combo benchmark may not behave like a human pilot.

If Forge fails these gates, investigate XMage as a secondary option. Do not integrate both engines simultaneously. Do not make thousands of low-fidelity games look credible simply because the sample is large.

## 5. Scale and performance design

### 5.1 Workload is a first-class requirement

The standard gauntlet is not a toy. A single deck produces 6,000 trials. The existing reviewed collection had 37 public deck records (plus synthetic/manual records); if all 37 current revisions qualify, a complete standard collection run represents:

    37 decks × 6 archetypes × 1,000 trials = 222,000 games

Each game contains four independently managed decks, not just one opening hand. This workload must be handled asynchronously and resumably without the app appearing frozen.

Do not promise an elapsed time before an actual benchmark. The limiting factor is how costly a full game is, including long games, complex boards, and AI decisions.

### 5.2 Model throughput rather than guessing

Illustrative ideal times with eight continuously utilized workers:

| Mean wall seconds per game per worker | Aggregate games/hour | 6,000 games |        222,000 games |
| ------------------------------------: | -------------------: | ----------: | -------------------: |
|                                     1 |               28,800 |    12.5 min |               7.7 hr |
|                                     5 |                5,760 |    62.5 min |              38.5 hr |
|                                    30 |                  960 |     6.25 hr | 231.3 hr (~9.6 days) |

These are arithmetic scenarios, **not measured Forge performance**. They assume no startup, contention, retry, scheduling or persistence overhead, and the same average duration across matches. Actual throughput may be significantly lower.

Use actual completed games per wall-clock hour for ETA:

    remainingSeconds = remainingUnfinishedTrials / observedGamesPerSecond

Display useful provisional ETAs per deck and across the collection, with a rolling window and a "collecting timing data" status until enough real trials have run. Do not imply that the eight-worker scenario is a guaranteed target.

### 5.3 Priority order for optimization

| Priority | Optimization                                         | Rationale                                                               |
| -------- | ---------------------------------------------------- | ----------------------------------------------------------------------- |
| P0       | Multi-game batches in one JVM invocation             | Avoid thousands of JVM launches                                         |
| P0       | Independent parallel engine processes                | Exploit CPU cores without sharing mutable game state                    |
| P0       | Local immutable deck/card resources                  | No network or repeated Moxfield data retrieval in the hot path          |
| P0       | Compact output and buffered writes                   | Keep logs and SQLite from dominating game execution                     |
| P0       | Resume by unique trial identity                      | Never waste a completed test after an interruption                      |
| P1       | Persistent warm workers                              | Reduce repeated startup and resource initialization if measured to help |
| P1       | Group compatible jobs by pack and scenario           | Reuse initialized static resources, not mutable game state              |
| P1       | Tune worker and batch sizes from measured throughput | Avoid CPU contention, memory exhaustion or poor load balance            |
| P2       | Optimize proven engine bottlenecks                   | Only after profiling shows material value                               |

No GPU requirement, cloud cluster, or Kubernetes system is necessary to validate this design. Start on one machine. Java game-state search and rules execution should be measured as CPU/memory workloads; GPU acceleration is not an assumed solution.

### 5.4 Parallel architecture

    Existing cached deck revisions
                 |
          Gauntlet scheduler
                 |
         durable trial/batch queue
            /      |       \
         JVM 1   JVM 2    JVM N
          batch   batch    batch
            \      |       /
           structured result stream
                 |
         single storage writer
                 |
       SQLite + incremental reports

**Worker isolation:** Start with one process per worker, processing multi-game batches. Do not spawn a fresh JVM for each game. Do not assume Forge supports parallel games safely inside one JVM. Process isolation avoids sharing engine globals between concurrent simulations.

**Batch size:** Start with 50 games per compatible group, then compare 25, 50, 100, and 200. Different seat permutations may need separate CLI invocations unless the adapter can change the ordering within one process. In that case, group trials by seat schedule compatible with the adapter. Persist results as games finish rather than waiting until a batch is entirely complete.

**Persistent workers:** If process startup or card loading is a substantial measured cost, evaluate a long-lived headless worker that accepts sequential batch requests. Require a verified clean reset between games, including all per-player zones, static rules state, random streams, and caches containing mutable game data. Static card definitions may be shared when safe. Recycle workers periodically or when memory exceeds a measured limit. If persistent execution is unsafe, keep batch process isolation.

**Worker count:** Benchmark 1, 2, 4, and 8 processes or fewer when hardware is limited. Use measured peak/p95 resident memory and effective CPU capacity to choose a safe ceiling. Reserve memory for the existing app, database, operating system and JVM growth; leave one or two CPU cores available for interactive use when feasible. Do not set worker count solely from logical core count.

    safeWorkers = min(
      configuredMaximum,
      measuredCpuConcurrencyLimit,
      memoryBudgetBasedConcurrencyLimit
    )

Expose a low-impact background mode and an optional performance mode. A collection run should remain useful over hours or days while the user does other things, and should be safe to interrupt.

### 5.5 Scheduling across many decks

Use a durable queue organized by deck revision, archetype and trial index. Interleave batches so several decks receive results early rather than blocking the entire collection behind a slow first deck. Prefer a round-robin or least-progress policy across a bounded number of active decks. Group compatible batches where useful to reduce initialization cost.

A user can prioritize one deck; the overall queue continues afterward. Do not overschedule in-memory batches or precompute full game states. Generate trial descriptors in bounded chunks. Backpressure prevents engine output from overwhelming storage.

After enough data are collected, show provisional reports without changing the requested sample size because of a lucky or unlucky early result. A 1,000-game allocation remains 1,000 slots unless explicitly edited before the run starts. Changing allocation in an existing run can be supported only as a documented extension to a compatible trial set.

### 5.6 Run lifecycle and fault tolerance

Each scheduled trial has a unique ID and stable configuration. Each execution has an attempt ID.

1. Lease pending slots to a worker and create attempt records.
2. Record game-start events and heartbeat/worker activity.
3. Read terminal output for each actual game.
4. Transactionally persist outcomes and update aggregate progress.
5. Release completed leases; return only unfinished slots after a crash or interruption.

Use an idempotent unique constraint on (run_id, scenario_id, trial_index). Never count two attempts as two completed trials. If a worker dies, mark ambiguous started attempts as interrupted, then retry only outstanding trial slots. Attempt history remains available for diagnosis.

Distinguish:

- True game win (focal player or another player).
- Genuine rules-defined draw.
- Game timed out under benchmark cap.
- Simulation engine error or worker interruption.
- Unsupported engine/pilot condition.
- User cancellation.

A valid benchmark time cap is a terminal **timeout** for that scheduled slot; it is not a loss or genuine game draw. Do not reroll slow games to manufacture better results. Infrastructure failures can be retried; never silently swap the deck list, rules or pilot.

Use explicit game/batch watchdogs and safe process-tree termination, with graceful shutdown first. Some engines may represent their timeout internally as a draw; the adapter must distinguish them using verified output or instrumentation. If it cannot, report the outcome as ambiguous/unresolved and fail the reliability gate when appropriate.

Pause stops assigning new work and allows currently running batches to finish or checkpoint terminal results. Resume leases unprocessed slots. Cancel stops new work, safely ends or drains active work and retains only actual recorded games. A cancelled run does not masquerade as complete.

### 5.7 Storage and I/O optimization

Avoid storing complete game state every turn. Default result records should contain terminal outcomes, timing, trial identity and available compact counters. Store full logs on demand for a small deterministic sample (e.g. 1% if overhead is acceptable), failed games, and validation runs. Do not promise replays unless complete required game events or deterministic seeds exist.

Use a single SQLite writer with buffered transactions, tuned after testing. Consider WAL mode and reader isolation compatible with the existing storage configuration. Flush on batch checkpoints and orderly shutdown. Keep writes small enough for UI responsiveness. Index run/scenario identifiers, deck revision lookup and trial status.

A planning estimate: 222,000 terminal records averaging 0.5–2 KB of payload amount to roughly 111–444 MB before SQLite page/index overhead, retries, and optional telemetry. Full combat/stack logs for every game could be much larger. Measure actual rows and disk usage before setting retention defaults. Retain outcome provenance even when sampled debug logs expire.

## 6. Data model and project integration

The existing TypeScript/pnpm monorepo uses separated domain, contracts, storage, sync, provider and analysis packages; local SQLite/Drizzle storage; immutable revisions; and pure analysis functions. Extend those boundaries rather than starting a second application.

| Existing/new boundary               | Responsibilities                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------ |
| packages/domain                     | Trial/run identity, status transitions, outcome semantics, pack configuration        |
| packages/contracts                  | Zod-validated run requests, capability reports, events, report contracts             |
| packages/storage                    | Migrations, durable queue, leases, immutable results, batch aggregation checkpoints  |
| packages/analysis                   | Pure matchup calculations, uncertainty, compatible comparisons                       |
| packages/simulation (new)           | Engine adapter, deck conversion, subprocess lifecycle, scheduling, telemetry parsing |
| apps/cli                            | Local operational commands, enqueue, worker controls, reporting                      |
| App's user interface when available | Deck Gauntlet panel, collection matrix, job progress                                 |

Adjust exact package names and dependency graph to repository conventions during implementation. The simulation package is an I/O boundary; keep subprocesses and database calls out of pure analysis logic. The scheduler may depend on abstract storage interfaces and concrete adapters at composition boundaries.

### 6.1 Suggested tables

| Table                    | Important fields                                                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| benchmark_packs          | id, version, immutable manifest digest, rules profile, createdAt                                                                                          |
| benchmark_scenarios      | packId, scenarioId, archetype, opponent snapshot IDs and hashes                                                                                           |
| gauntlet_runs            | id, deckId, revisionId, functionalHash, configurationDigest, requestedGames, engineBuild, pilotProfile, state, timestamps                                 |
| gauntlet_trials          | runId, scenarioId, trialIndex, seatOrder, actualStartingPlayer, seed (nullable), slotState, terminalOutcome, winnerSlot, turnCount, durationMs, endReason |
| gauntlet_attempts        | trial identity, attemptId, workerId, start/end times, outcome or failure reason                                                                           |
| gauntlet_batches         | batchId, runId, scenarioId, leaseOwner, leaseExpiry, heartbeatAt, state                                                                                   |
| gauntlet_support_reports | configurationDigest, rules support, pilot validation, warnings                                                                                            |
| gauntlet_summaries       | per-scenario and overall derived counts, covered sample size, computation version (optional cache)                                                        |

Use the database's existing ID/timestamp conventions. Summaries are derived; raw trial outcomes are authoritative. Prefer normalized rows where needed for recovery and indexes; do not create an event-sourced game engine or an elaborate distributed database.

### 6.2 Identity and reuse

A configuration digest includes at minimum:

    focal functional hash
    + benchmark manifest digest
    + engine build
    + engine/pilot profile
    + rules profile
    + seat/seed scheduling version
    + time limits

Distinguish configuration identity from individual run identity. Requested trial allocation belongs to the run plan; extending a compatible run appends uniquely indexed slots with the same scheduling rules. Report algorithm versions separately; recomputing a report does not replay or add games.

The existing functional-versus-printing hash separation is valuable. If a user changes card artwork or printing without altering game behavior, an equivalent result can remain valid after verifying the canonical engine identity. Changing a card, commander or game-relevant configuration creates a new current result requirement.

When a completed equivalent run already exists, display/reuse those stored outcomes rather than schedule another 6,000 by default. Label any intentional independent replicate separately, and combine compatible samples only under explicit aggregation rules. Never rebrand cached outcomes as newly played games.

### 6.3 Integration restrictions

- Work entirely from cached immutable imports and locally available card definitions during simulation.
- Resolve incomplete lists and ambiguous functional identities before enqueuing them.
- Keep upstream Moxfield reads governed by the existing approved access policy; simulation workers make zero Moxfield requests.
- Do not expose credentials or approved User-Agent values to subprocesses, logs or reports.
- No Moxfield deck creation, editing, or upstream writes.
- Do not silently expand the scope into an unapproved deck builder.
- Treat card and deck filenames as untrusted input: spawn with explicit argument arrays, avoid a shell, validate paths and isolate scratch directories.
- Verify the selected engine's license and redistribution obligations before shipping it bundled. Initially allow a locally installed pinned engine.

## 7. Analytics: calculate from recorded trials only

### 7.1 Required metrics

For each scenario count:

- Requested slots (N)
- Started attempts (including retries; separate diagnostic count)
- Completed terminal slots
- Focal wins (W)
- Focal losses (L; a different player won)
- Genuine draws (D)
- Game timeouts (T)
- Errors/interrupted slots and cancellations, including unstarted slots
- Actual resolved games (R = W + L + D)
- Coverage (R / N)
- Observed win rate (W / R, if R > 0)
- Loss and draw rates with identical resolved denominator
- Duration and turn distributions when available

Always show the numerator and denominator. With a fixed allocation of 1,000, 240 wins, 690 losses, 20 genuine draws and 50 timeouts means 950 resolved games, 95% coverage, and a resolved-game win rate of 25.3%. It does **not** mean the other 50 were losses. As a sensitivity bound on wins across 1,000 assigned slots, the unresolved outcomes could place the observed proportion between 24% and 29% if none or all were wins. The uncertainty from unresolved games is distinct from statistical sampling uncertainty.

Also display completed slots / requested slots to separate queue progress from outcome coverage.

### 7.2 Win-rate precision

Use a 95% Wilson score interval for the observed proportion W/R. Under an independent, approximately identically distributed trial model, at an observed rate around 25% and 1,000 resolved games, the nominal half-width is around 2.7 percentage points. The interval describes sampling variability under the simulation assumptions, not errors in rules implementation, AI quality, deck selection, or real-world play.

Balanced seat allocation may make observations stratified rather than identically distributed; treat the simple interval as approximate and document this. Upgrade to stratified uncertainty estimation if the seat/opponent distributions warrant it. If seeds accidentally repeat or games are otherwise dependent, nominal intervals could be misleading.

A proposed reliable-results gate is at least 95% resolved coverage, adequate per-scenario sample count, and acceptable rules/pilot checks. Display uncertainty regardless. Label results provisional while running or if diagnostics fail. A larger number of simulations reduces sampling noise, but cannot fix model bias.

### 7.3 Compare matchups without invented scores

Example hypothetical report, assuming all 1,000 assigned slots per archetype resolved. These numbers are deliberately illustrative; they are NOT observed results for any deck.

| Matchup   |      Wins |    Losses |   Draws |  Win rate | Interpretation              |
| --------- | --------: | --------: | ------: | --------: | --------------------------- |
| Aggro     |       168 |       820 |      12 |     16.8% | Lower observed performance  |
| Midrange  |       310 |       671 |      19 |     31.0% | Higher observed performance |
| Control   |       352 |       625 |      23 |     35.2% | Higher observed performance |
| Combo     |       202 |       791 |       7 |     20.2% | Lower observed performance  |
| Stax      |       147 |       813 |      40 |     14.7% | Lower observed performance  |
| Graveyard |       275 |       709 |      16 |     27.5% | Near overall result         |
| **Total** | **1,454** | **4,429** | **117** | **24.2%** | Six fixed scenarios         |

Use the arithmetic mean of scenario win rates for the standard overall score when all six archetypes are eligible. With equal resolved samples this equals the pooled win rate; when coverage differs they can diverge. Display pooled counts and distinguish pooled from equal-weight rates. Do not rank decks with materially incomplete scenario coverage as if they had performed a full gauntlet.

For a four-player game with exactly one winner and symmetric players, 25% is a simple equal-share reference, not a universal definition of a strong deck or a promised bracket baseline. The benchmark opponents and pilots are not necessarily symmetric. Favor direct comparisons under one identical benchmark pack and show confidence intervals, absolute differences and uncertainty.

Avoid arbitrary "B4 score = 87" or declaring a tiny difference significant solely because two nominal estimates differ. A matchup report supports exploratory comparisons rather than formal tournament inference. Close results should be described as close.

### 7.4 Additional diagnostics (only if instrumented)

Useful counts derived from events:

- Commander cast, removed, or recast.
- Turn of first meaningful engine or threat.
- Turn of focal victory/defeat and elimination type.
- Wins via combat, poison, commander damage, alternate win, or a recorded combo.
- Board wipes and counterspells affecting the focal deck.
- Mulligan count, mana development, spells cast, and supported combo attempts/failures.

Implement only event fields verified against the engine; missing fields must be null/unavailable, not zero. Do not infer the reason for a loss from a deck's card composition or the opponent's archetype. Distinguish "a board wipe occurred before defeat" from "the board wipe caused defeat." Start with W/L/D/timeouts and durations; diagnostics should never block basic throughput work if credible terminal outcomes are available.

### 7.5 Retesting a deck

For example, compare Muad'Dib revision A against revision B after adding or removing cards. Use the same benchmark configuration. Display observed changes per archetype and sample counts. Do not silently mix old/new card revisions or compare changes across pilot versions.

Keep the first report as historical evidence. The user can inspect what changed and which revision performed better under the benchmark. The purpose is guiding actual playtesting and deck tuning, not automatically recommending swaps that are guaranteed to improve win rate.

## 8. Proposed CLI and API surface

Begin with local CLI commands using the existing app's command style. These are proposed, not existing commands.

    companion gauntlet doctor
    companion gauntlet packs list
    companion gauntlet benchmark --pack commander-high-power-v1
    companion gauntlet run --deck <deck-id> --games-per-archetype 1000
    companion gauntlet run --all --games-per-archetype 1000
    companion gauntlet status [run-id]
    companion gauntlet pause <run-id>
    companion gauntlet resume <run-id>
    companion gauntlet cancel <run-id>
    companion gauntlet report --deck <deck-id> --format json

Allow an explicit worker limit and pack selection. The all-decks command operates on eligible actual deck records, not synthetic fixtures or duplicates by accident. Have it preview the number of valid revisions, missing/unsupported decks, already-tested revisions and scheduled slots.

If/when exposing a local API, keep it a thin layer over the same services:

    POST /gauntlet/runs
    GET  /gauntlet/runs/:id
    POST /gauntlet/runs/:id/pause
    POST /gauntlet/runs/:id/resume
    POST /gauntlet/runs/:id/cancel
    GET  /decks/:id/gauntlet
    GET  /gauntlet/collection

The API is not a prerequisite for building the CLI engine. No cloud job service or MCP endpoint is necessary for the MVP; existing integration layers may consume the stable report JSON later.

## 9. Benchmark protocol and optimization checkpoints

Before implementing a large scheduler around uncertain engine behavior, run an actual experiment.

### Step A — Engine feasibility

Pin a specific Forge release/build and document the Java/runtime requirements. Install locally, verify supported simulation options, convert four supported real snapshots, and run one complete game. Capture enough evidence to demonstrate game actions and a valid terminal outcome. Confirm how to detect timeout, engine error, genuine draw, start player and optional game seed.

Then run a representative four-player scenario repeatedly with a small sample. Stop the project at this gate if the engine cannot accurately distinguish supported outcomes or load the lists; fix the adapter or assess the fallback rather than inventing data.

### Step B — Representative baseline

Select a mix of fast combat, value-heavy, control/stax and combo-heavy scenarios. Run 20–50 actual games per representative scenario at one worker, and store measured:

- Unique games per hour and resolved games per hour.
- Median and p95 per-game wall time, broken down by archetype.
- Startup/initialization time per batch.
- Peak and p95 worker RSS, CPU usage and GC behavior as available.
- Outcome coverage, timeout/error counts, and unsupported cards.
- Log bytes and storage time per trial.

Separate startup cost from gameplay cost. Test a deliberate timeout, a killed worker, and a valid successful game.

### Step C — Optimize experimentally

Run the same workload with increasing worker counts up to the hardware-safe maximum. Hold game rules and pilots constant; comparable workloads must not change gameplay shortcuts or time budgets just to improve throughput.

Sweep small/medium/large batch sizes. Measure total throughput and responsiveness, not just individual game duration. Retain the best stable configuration that fits the machine's memory and interactive needs. Long-running jobs must avoid steadily increasing memory.

If initialization remains a serious fraction of elapsed time, prototype persistent workers and benchmark again. If gameplay consumes most time, profile engine hotspots using the JVM tooling suitable for the pinned build. Do not introduce approximate combat, auto-win heuristics, or disabled interaction as performance optimizations unless explicitly building a separate incompatible simulation mode.

### Step D — Scale validation

Run one standard 6,000-trial gauntlet on a real supported deck. Record actual elapsed time, throughput and observed coverage. Interrupt and resume the run midway and verify that every final row maps to one scheduled slot and no terminal trial is replayed accidentally.

After that, run a small batch of multiple real decks; only then queue the entire eligible library. Compare actual throughput to the illustrative model in section 5. If the full-library estimate is days, expose that honestly and support overnight/background execution and prioritization.

### Step E — Regression benchmarks

Pin a small engine fixture group for manual integration testing and a larger optional benchmark suite. Compare rates of valid outcomes, game durations, memory and throughput after an engine build or pilot update. A change in game behavior should create a new comparison configuration rather than rewrite existing evidence.

## 10. Implementation sequence

### Phase 0 — Feasibility (no large code changes)

- [ ] Confirm Forge's locally installed, pinned multiplayer simulation behavior.
- [ ] Validate card conversion and current Commander rules for four actual supported decks.
- [ ] Capture an observed interaction and terminal game outcome.
- [ ] Distinguish genuine draws, timeouts and errors.
- [ ] Prove seed/seat capabilities or record limitations.
- [ ] Inspect the engine/card content support for critical user-deck win conditions.
- [ ] Establish an initial real throughput and memory benchmark.
- [ ] Decide whether unmodified CLI is sufficient or a small runner/instrumentation layer is necessary.

**Exit:** Choose a viable engine path and identify unsupported deck/pilot cases. No fictional benchmark numbers in the app.

### Phase 1 — A minimal real gauntlet

- [ ] Create immutable benchmark pack and scenario definitions.
- [ ] Extend contracts and domain identities.
- [ ] Implement local snapshot-to-engine deck conversion with explicit validation.
- [ ] Run multi-game batches through the adapter.
- [ ] Persist one terminal outcome per unique trial.
- [ ] Expose CLI run/status/report commands and basic matchup counts.
- [ ] Complete 100-game-per-archetype quick run against the reviewed initial pack.

**Exit:** At least 600 scheduled independent slots per supported deck are auditable, with actual resolved outcomes and non-resolved statuses accurately reported.

### Phase 2 — High-throughput durable execution

- [ ] Add persistent queue, leases, worker heartbeat and recovery.
- [ ] Implement bounded process pool, controlled batching and clean cancellation.
- [ ] Add result streaming, buffered single-writer persistence and incremental summaries.
- [ ] Validate balanced trial schedules and unique retries.
- [ ] Benchmark worker/batch tuning; evaluate warm workers only if advantageous.
- [ ] Add --all preview and collection scheduling.
- [ ] Complete a real 6,000-slot run for at least one deck, recording actual counts and measured performance.
- [ ] Resume an interrupted multi-deck run and reconcile results.

**Exit:** Thousands of independently executed games per deck are the supported normal use case, and a large collection can be processed in the background.

### Phase 3 — Product experience

- [ ] Add deck-level gauntlet summary and matchup report.
- [ ] Add collection heatmap, per-deck evidence counts and sortable progress.
- [ ] Show engine/pilot/rules coverage and current-vs-historical revision.
- [ ] Show ETA based on measured throughput.
- [ ] Provide priority, pause, resume, cancel and retest controls.
- [ ] Add compatible revision comparisons and exportable reports.

**Exit:** The user can navigate to any deck and inspect exactly how many games were played, against what, and with what outcomes.

### Phase 4 — Optional targeted improvements

- [ ] Add supported card and gameplay fixtures as needed for new sets.
- [ ] Improve specific native pilot deficiencies where evidence justifies the effort.
- [ ] Add mixed-pod benchmarks as distinct configurations.
- [ ] Add event-derived diagnostic summaries and sampled replays if supported.
- [ ] Investigate additional machines only if demand exceeds measured local capacity.
- [ ] Keep personal real-world match tracking separate, with explicit observed-human versus simulated labels.

Do not implement these optional items before delivery of a credible standard gauntlet.

## 11. Tests and acceptance criteria

### Automated tests (offline and deterministic)

- Import identity and card-resolution validation; no substitution of unsupported cards.
- Stable pack/config hashes and functional-revision reuse.
- Seat assignment for full permutations and partial cycles; 250 focal seats each over 1,000 scheduled trials.
- Correct accounting: wins + losses + genuine draws = resolved; timeouts and errors separate.
- Wilson interval edge cases, zero resolved games, and incomplete scenario handling.
- Parser fixtures for successful outcomes, timeout, ambiguous draw, crash, and unexpected output.
- Queue lease recovery, retry, pause/resume/cancel and uniqueness.
- Buffered transaction crash/restart tests.
- Incompatible configuration comparison rejection.
- Current vs historical results when functional identity changes.
- Existing offline/provider boundaries: no live Moxfield traffic or secrets in fixtures.

Mock engine output is acceptable only for testing software behavior. Mark fixture data as synthetic; it must never appear in the user's real gauntlet history.

### Real engine validation

- At least one successful supported four-player game with actual interaction.
- Four-player seat and starting-player behavior verified on the pinned build.
- Credible fixture tests for key mechanics and deck-specific strategies.
- Baseline and concurrency benchmark with actual game outcomes.
- One 600-slot quick run and one 6,000-slot standard run with persisted individual outcomes.
- Successful pause/resume or interruption/restart without duplicate terminal trial counts.
- Multi-deck collection run with progress, remaining ETA and correct filtering of test records.

### Product definition of done

A deck with a complete, supported 6,000-trial standard run has a visible report showing:

1. The immutable current deck revision and exact benchmark pack.
2. Each of the six opponent archetypes and their specific lists.
3. Requested, completed, resolved, win, loss, draw, timeout and error counts per matchup.
4. Directly calculated rates, uncertainty, and relevant quality warnings.
5. A timestamp, engine/pilot/rules configuration and reproducibility limitations.
6. Historical results for prior versions and explicit retest behavior.

A collection-scale run additionally supports durable queueing, safe concurrency, measured throughput, restart recovery and deck-by-deck evidence counts.

## 12. Risks and non-negotiable safeguards

| Risk                                           | Response                                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| A pilot cannot execute key combos              | Validate representative lines; mark pilot-limited reports, avoid confident conclusions |
| Newly released card not supported              | Fail explicit validation; add engine support or defer affected deck                    |
| Control/stax creates excessive long games      | Record timeouts separately; profile and review caps, never count them as losses        |
| Many simulated games falsely suggest certainty | Show coverage, intervals, engine limitations and benchmark specificity                 |
| Collection run overwhelms computer             | Resource-aware process limits, backpressure, background mode, pause/resume             |
| Crash inflates results or loses work           | Unique slots, immutable outcomes, atomic writes, leases and retry history              |
| Pack changes invalidate comparisons            | Immutable versions and configuration-based comparability                               |
| Data access escalates beyond permission        | Local cached decks only; preserve existing upstream access policy                      |
| Premature complexity slows development         | One engine, six scenarios, sequential games per isolated worker, tiny result contract  |

## 13. Implementation handoff

When handing this document to the coding agent:

> Extend the existing Moxfield Companion architecture; read PLAN.md and AGENTS.md before changes. Implement the Commander Gauntlet feature from this plan in phases, beginning with a real engine feasibility test and measured game throughput, not UI mock statistics. Use the approved local deck cache only. Do not write to Moxfield or create a new deck-building system. Make the first release a fixed six-archetype, four-player benchmark, running actual games with countable terminal outcomes. Standard runs target 1,000 scheduled games per archetype (6,000 per deck). Optimize batch execution and process-level concurrency; persist individual results and make whole-collection runs resumable. Stop and report if game rules, key pilot behavior, or result integrity cannot be verified. Preserve separation between synthetic test fixtures and actual simulation evidence. Report concrete engine limitations and measured performance instead of assuming them. Keep the implementation focused; no distributed infrastructure or novel AI system unless profiling and validation prove one is necessary.

## 14. References and assumptions

- Existing Moxfield Companion repository architecture and project PLAN.md, AGENTS.md, and docs/access-policy.md.
- Forge project: https://github.com/Card-Forge/forge
- Forge AI and command-line simulation documentation: https://github.com/Card-Forge/forge/blob/master/docs/AI.md
- XMage project (fallback candidate, not an implemented adapter): https://github.com/magefree/mage

The Forge documentation establishes a promising engine candidate, not a verified installation or its four-player behavior on Zach's lists. During Phase 0, cross-check the actual pinned engine documentation, executable capabilities, and results. The existing project review identified 37 public deck records; this is an illustrative workload input, not a fresh inventory or validation of all 37 as playable. Exact bracket rules, engine-supported cards, benchmark lists, hardware limits and native pilot performance require verification before a real standard run.

**Design recommendation:** Make the gauntlet a durable performance-testing subsystem rather than a one-off calculator. Test consistently, make every trial countable, make thousands of trials routine, and show the limitations of the game model alongside the results.
