# Gauntlet Phase 0 — Forge Feasibility Findings

Status: **COMPLETE — engine path viable.** All Phase 0 questions from
`GAUNTLET-PLAN.md` §10 answered with direct experiments on this machine.
No repository code was written; all work used scratch files outside the repo.

## Pinned engine

| Item           | Value                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Engine         | Forge (Card-Forge) desktop build                                                                                                                                                                                                                                                                                                                                                                                               |
| Pinned release | `2.0.17-SNAPSHOT-12.17` (dated daily snapshot, build.txt `2026-12-17 18:13:41`; sha-256 below). Initially pinned to stable `forge-2.0.16`, moved to this snapshot on 2026-12-17 because 2.0.16 implements none of the Dune Universes-Beyond commanders needed by the curated pack; the snapshot implements them with real scripted abilities (verified: Baron's trigger + activated ability complete). See ADR-0008 amendment. |
| Installed at   | `~/tools/forge/2.0.17-SNAPSHOT-12.17/` (outside the repo; never bundled)                                                                                                                                                                                                                                                                                                                                                       |
| Artifact       | `forge-installer-2.0.17-SNAPSHOT-12.17.tar.bz2` (308,854,915 bytes)                                                                                                                                                                                                                                                                                                                                                            |
| SHA-256        | `614a69230bd8ebae89e464e7e14ebf217c364e813628a2d851753d642e149ae4`                                                                                                                                                                                                                                                                                                                                                             |
| Runtime        | Java 21 (Corretto 21.0.9), works unmodified; build targets Java 17                                                                                                                                                                                                                                                                                                                                                             |
| Invocation     | `java -Xmx4g -jar forge-gui-desktop-<version>-jar-with-dependencies.jar sim -f Commander -D <dir> -d <deck.dck ...> -n <N> -q`                                                                                                                                                                                                                                                                                                 |
| Card database  | `res/cardsfolder/cardsfolder.zip` ships in the bundle; ~34,486 card files load locally, no network                                                                                                                                                                                                                                                                                                                             |

### Pin-update verification battery (snapshot build, 2026-12-17)

- Empty-sim deep probe: exit 0, banner `Forge v.2.0.17-SNAPSHOT-12.17` ✓
- Fresh-process game with the original pilot pod: the Dune commander
  resolved with no warning; the only warnings left were two MDFCs passed by
  full `A // B` name in the pre-fix scratch decks (the production converter
  emits left-face names).
- Deck-support sweep: **36/37 synced decks fully valid** (only Big Butts
  remains out: Baldin, Century Herdmaster is still unimplemented).
- First full-pack run on the snapshot (12 games, 6 archetypes, 2/scenario):
  complete, 12/12 resolved, 0 timeouts, 0 errors, ~7 min wall.

## Verified simulation behavior (empirical)

- **Four-player Commander works headlessly.** First real game: 4 real synced
  decks (Muad'Dib, Big Butts, Tameshi, Bumble Hug), 11.9s of play, turn 19,
  per-seat outcome lines, exit 0.
- **Per-game recordable facts** (from `-q` console + full log): winner and win
  reason per seat (`has lost because life total reached 0`, `has won because
all opponents have lost`), turn count, duration in ms, per-seat match counts.
  These are exactly the trial-record fields the plan requires.
- **Outcome classes observed**: win and loss by life total. Natural draws and
  errors were not observed in 12 games; the adapter watchdog (below) owns the
  timeout class entirely.
- **`-c <seconds>` (engine clock) is BANNED for benchmark use.** Empirically it
  does not produce a draw as `docs/AI.md` claims: a `-c 5` run ended at turn 13
  after 5s by declaring all three opponents "lost" and fabricating a winner.
  Timeouts must be enforced by the adapter with its own wall-clock watchdog
  that kills the worker and records a genuine timeout.
- **Seeds exist but do not reproduce games.** The binary's usage (obtained by
  running `sim` with no decks — itself a useful 4.7s probe that prints the
  build banner and full flag reference) reveals undocumented flags beyond
  `docs/AI.md`: `-S` (RNG seed), `-a` (AI profile per player), `mc` (Monte
  Carlo refinement, off by default in sim). Empirically `-S` does NOT make
  runs reproducible: the same seed twice produced different winners, turn
  counts and durations (AI decisions and threading remain nondeterministic).
  Consequence: no reproducibility via seeds in this build. The adapter still
  passes derived per-trial seeds (harmless; meaningful if a future build
  fixes determinism), and seat balance comes from the adapter's seat-policy
  rotation; start player is not observable in sim logs.
- **AI profile and Monte Carlo knobs are out of scope for the benchmark:**
  `-a` changes AI strength (changing the thing measured), `mc` deepens search
  and slows games. Both stay off/default; recorded in the config digest via
  the engine build string.
- **Forge silently drops unknown cards.** A deck containing a bogus card
  produced only `An unsupported card was requested: ...` on stderr, then ran a
  degenerate "game" to completion with exit 0. Consequences:
  1. `validateDeck()` must be a conversion-side gate — every card must resolve
     against Forge's own card database before any deck reaches the engine.
  2. The adapter must also scan worker console output for
     `An unsupported card was requested` and fail the trial batch if seen.
- **Follow-up engine-database findings (Phase 1 integration):**
  1. Multi-face cards are stored as the LEFT face only (`fire_ice.txt` is
     `Name:Fire`; MDFC `icetill_explorer.txt` is `Name:Icetill Explorer`).
     Deck lines with full `A // B` names are unsupported cards for the
     engine; the converter emits the left face.
  2. The card database ships as `res/cardsfolder/cardsfolder.zip`, which the
     engine reads directly; validation reads the same archive (plus loose
     files when present). Set codes come from `res/editions/*.txt` files
     (named by set NAME, declaring `Code=`/`ScryfallCode=` inside).
  3. Unknown SET codes are tolerated by the engine (it falls back to any
     printing, no warning); unknown CARD names are dropped silently. Only
     unknown card names block a deck.
  4. Correction to an earlier draft of this document: the first game's log
     DID contain unsupported-card warnings (3 cards across the 4 pilot
     decks: the Muad'Dib commander and two MDFCs referenced by full name).
     A later same-day batch appeared clean only because of load timing; a
     fresh-process re-test confirmed all three cards warn every time.
     Cross-check claims against fresh processes.
  5. The default engine clock (120s) applies even without `-c`: one Phase 0
     game ended with `Stopping slow match as draw` at 120s while the engine
     still printed winner/loser lines. The adapter watchdog remains the only
     trustworthy timeout mechanism, and outcome lines must always be read
     together with the completion line.

     **Remediation addendum (2026-12-18):** disassembling
     `forge/view/SimulateMatch` in the pinned build pinpoints the mechanism.
     The game Runnable executes under
     `TimeLimitedCodeBlock.runWithTimeout(runnable, GameRules.getSimTimeout(), SECONDS)`
     — a wall-clock limit of 120s by default. On expiry the catch block
     prints `Stopping slow match as draw` to STDOUT, stops the stopwatch,
     and calls `Game.setGameOver(GameEndReason.Draw)`; the subsequent
     game-over report still prints per-seat outcome lines and a completion
     line, whose winner is fabricated. Our archived trials confirm the
     signature: rows with durations pinned at 120,073-120,154 ms recorded as
     `outcome='win'` with `Ai(n)-... has won!` completion tails. 93 such
     rows are now flagged `suspect_engine_clock` (see ADR-0008 remediation
     amendment); the parser classifies any block containing the marker as
     `end_reason='engine_clock'` → timeout, never a resolved win.

  6. Deck support sweep with the fixed validator: 33 of 37 synced decks have
     every card name implemented in Forge 2.0.16; the gaps are three Dune
     Universes-Beyond cards (Muad'Dib, Baron Vladimir Harkonnen, Princess
     Irulan Corrino) and Baldin, Century Herdmaster. Decks whose commanders
     the engine does not implement cannot be benchmarked yet.

## Deck conversion (verified)

Moxfield snapshot → Forge `.dck` (format confirmed from the bundle's own decks):

```
[metadata]
Name=Muad'Dib
[Commander]
1 Muad'Dib, Prophet Foretold|SLD
[Main]
5 Island|DDS
```

- Set codes uppercase (archive stores lowercase); collector numbers optional
  and omitted in the Phase 0 prototype (Forge picks the printing).
- Commander board → `[Commander]`, mainboard → `[Main]`; sideboard/maybeboard
  excluded from run decks (correct for Commander).
- Four 100-card decks converted (Bumble Hug's 28 maybeboard slots correctly
  excluded).

## Measured throughput and memory (4-player Commander, one pod, one JVM)

| Measurement           | Value                                                   |
| --------------------- | ------------------------------------------------------- |
| First game (cold JVM) | 11.9s                                                   |
| 10-game batch wall    | 409s (40.9s/game avg)                                   |
| Per-game range        | 6.2s – 120s (high variance; game 1 includes JIT warmup) |
| Peak RSS              | 1.24 GB per JVM worker at `-Xmx4g`                      |
| CPU                   | user 572s over 409s wall (some internal parallelism)    |

Extrapolation for the plan's standard run (6,000 games/deck, homogeneous pods,
one fixed focal deck): ~2.4 hours of aggregate game time per deck at the
observed average. With ~14 parallel workers on 16 CPUs (~17 GB resident),
a full 6,000-game pack completes in roughly **3–4 hours wall** — comfortably
inside the plan's throughput assumptions and the 48 GB machine.

## Known limitations to carry into Phase 1

1. No seed control: results are statistically sound only via volume (the
   plan's coverage/Wilson-interval approach already assumes this).
2. Seat/start-player assignment is adapter-owned (rotate deck order per trial
   via `seatPolicy`).
3. `validateDeck()` gates on Forge's card database (`res/cardsfolder` card
   names + set codes), not on Forge itself.
4. The engine clock flag must never be passed; timeouts are adapter-enforced.
5. Deck filenames must be sanitized (Forge resolves `-d` names inside `-D`).

## Phase 0 exit decision

Forge 2.0.16 meets the plan's Phase 0 exit gate: four-player Commander
simulation is real, outcomes are machine-readable, validation can be made
sound at the adapter boundary, and measured throughput supports the benchmark
scale. Proceed to Phase 1 (minimal real gauntlet) upon user approval.
