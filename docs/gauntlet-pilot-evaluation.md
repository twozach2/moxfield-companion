# Gauntlet pilot evaluation

Working protocol, written before measuring any new pilot era. The goal is
to estimate a deck's performance against a specified reference field, not
to infer its win rate at a human table.

## Reference and competitive leagues

`league: "reference"` identifies existing benchmark evidence independently
of `qualified` or `exploratory` collection mode. Reference rows remain in the
original ledger; their experiment keys, pack digests, and comparisons do not
change. Older saved reference reports predate the league label. The current
reports carry it and bump their JSON versions where it was added.

`pnpm companion gauntlet competitive-identity <manifest> --json` only
fingerprints a proposed table. Its version 1 JSON manifest requires:

| Field                     | Required contents                                                                                                                                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`, `league` | `1`, `"competitive"`                                                                                                                                                                                        |
| `rules`                   | `rulesetId`, `rulesetDigest`                                                                                                                                                                                |
| `runtime`                 | `adapterVersion`, `engineJarSha256`, `launcherSha256`, `resourcesSha256`, `timeLimitPerGameMs`                                                                                                              |
| `seats`                   | Exactly one row for each numbered seat 1–4 with `deckId`, `revisionId`, `functionalHash`, and `pilot`                                                                                                       |
| `seats[].pilot`           | Explicit `arm` (`stock` or `custom`), `policyId`, `monteCarlo` (`off`, `on`, or `max`), `reviewSha256`; custom also requires `recipesSha256` (`null` for a reviewed built-in binding without a recipe file) |

Use lowercase 64-digit hex digests. The key binds the seat numbers, not JSON
array order. Exact mirrors can be listed explicitly; conflicting identities for
the same revision are refused. This isn't a trial ID or a claim that two games
have the same deal. The identity command doesn't verify the referenced bytes,
approve seats, or enqueue games.

To run one competitive game, use `runtime.adapterVersion: "forge-competitive-v1"`
and `monteCarlo: "off"` at every seat. Stock requires `policyId: "forge-default"`
and a scoped stock review; custom requires a combo review and the policy ID
actually selected by Forge. Copy each explicit review to
`GAUNTLET_REVIEWS_DIR/<reviewSha256>.json` and each external recipe to
`<recipes-dir>/<recipesSha256>.tsv`. A built-in custom binding must explicitly
pin `runtime.recipesSha256: null` in its review; omitting the pin is not approval.
Use fixture evidence covering the exact launcher and engine bytes in the manifest.

```sh
GAUNTLET_ENABLED=true pnpm companion --db "$archive" gauntlet competitive-match \
  "$manifest" --launcher "$launcher" --recipes-dir "$recipes" --json
```

This command audits the four pinned revisions and rechecks every review against
the actual pod before launch. The result names the physical winner seat or draw;
a watchdog reports no outcome. The command does not write to the reference
ledger or create competitive standings. One game is not a win-rate estimate.

## Lock the comparison

- Start with three combo subjects and three controls spanning the default-era
  standings. Freeze the deck revisions and their functional hashes, pack
  digest and opponent revisions, rules profile, Forge build, adapter version,
  watchdog settings, and seat schedule before starting. Use the same pack
  for both arms of each comparison; prefer the six-scenario core pack when
  it is compatible with the subject's baseline. Keep different packs separate.
- The first screen changes **every seat**: default/off versus Hardest/off
  and Hardest/max. That tests whether the stronger configuration changes the
  _table_, not whether it improves the focal pilot in isolation. Forge's
  Monte-Carlo diagnostics show that it considered some combo plans, not
  that it completed a particular line.
- Match the same planned trial-index range per scenario, starting at zero
  and ending on a full 24-permutation cycle. Match the design, not the
  randomness. The pinned engine did not reproduce games from the same seed,
  so a shared slot index does not create paired observations.

## Price the configurations, then measure

1. Complete and verify the default ledger. Use a fixed two-subject smoke
   set (one combo deck and one control, one scenario per subject) to check
   all three configurations. Use 48 slots per scenario and the same
   concurrency/batch cap for each, starting from a fresh worker. Measure
   elapsed time per natural completion, watchdogs, unsupported cards, and
   unresolved slots. Keep smoke games separate from the main allocation.
   Use them for feasibility, not to select an arm based on its win rate.
   Use a scratch archive and a separate one-scenario pack, so a smoke
   worker cannot drain the production queue. The budget is 96 slots per
   arm, 288 across all three arms.
2. Freeze the main arms and budget before opening their outcome reports.
   Use 48 slots per scenario per subject (288 with six scenarios; two
   complete rotations). Use Hardest/off as the first built-in contrast;
   retain Hardest/max as a separate arm if it passes the smoke check
   without executable or card support failures and with at least 95% of
   slots completing naturally. Do not pool them. Freeze or rerun a
   compatible default control if the existing one differs in a binding
   setting.
3. Run to the fixed allocation. If an arm misses the 95% natural
   completion gate in the main screen, report it as incomplete evidence
   rather than dropping its slow games and declaring a winner. Do not
   infer equivalence from a small or inconclusive difference. At 288
   independent games the worst-case single-arm 95% margin is roughly
   6 percentage points; a between-arm difference can have a wider margin,
   and games sharing an engine batch may not be independent.

## Import to qualified evidence

Use one local archive throughout. Set `archive` to its path, `manifest` to
an authorized import manifest, `deck` to the subject's manifest key, `pack`
to a reviewed reference pack ID, and `rules` to a reviewed ruleset ID. The
pack manifest in `GAUNTLET_PACKS_DIR` must pin opponent revisions already
in the archive; use `decks list` and `deck show` to obtain their exact IDs
and hashes. Start with a local catalog and combo dataset installed, a pinned
`FORGE_HOME`, `GAUNTLET_ENABLED=true`, and `RULESET_ID` set to `$rules`.
Set `GAUNTLET_REVIEWS_DIR` to the directory of human-reviewed JSON artifacts
and `GAUNTLET_READINESS_EVIDENCE` to the matching fixture-suite receipt
(`FORGE_PILOT_RESULTS=/absolute/path/to/receipt.json sh scripts/test-forge-pilot.sh`).
The review and receipt must match the subject, runtime and requested pilot.
Importing a deck does not review it.

```sh
pnpm typecheck
pnpm companion --db "$archive" import --manifest "$manifest"
pnpm companion --db "$archive" decks list
pnpm companion --db "$archive" deck show --id "$deck" --json
pnpm companion --db "$archive" audit --deck "$deck" --ruleset "$rules"
pnpm companion --db "$archive" combos --deck "$deck"
pnpm companion --db "$archive" gauntlet doctor
pnpm companion --db "$archive" gauntlet packs list
pnpm companion --db "$archive" gauntlet readiness --deck "$deck"
```

Import prints the resulting revision and whether its functional hash changed.
A successful import is neither a legality check nor pilot qualification.
Resolve any audit failures or missing review/fixture evidence before scheduling.

To prepare an explicit review, use
`pnpm companion --db "$archive" gauntlet readiness --deck "$deck" --review-packet --json`.
The packet pins the revision, dataset and taxonomy. Review and copy accepted
`proposedExclusions` into the actual review's `candidates` list; each suggestion
names the unsatisfied fixed card requirements. `needsReview` retains all other
candidates, including complete, template-dependent and unresolved lines. An
unresolved mainboard or commander slot prevents bulk suggestions because it
might hide a required card. Save the packet outside `GAUNTLET_REVIEWS_DIR`:
it is not an approval and is never accepted as a review artifact.

Run `deck diff --id "$deck" --functional-only` after importing an edit to
see the specific card changes. Use the same `--db "$archive"` for that diff.

For a reviewed default-arm run, preview and enqueue one full seat rotation
per scenario. A refused preview names the blockers; do not switch to
`exploratory` unless you explicitly want preliminary, non-qualification data.
For isolated focal stock/custom pilots, use the matching launcher flags on
all three commands as in [the focal-worker example](#run-a-focal-only-worker-experiment).

```sh
pnpm companion --db "$archive" gauntlet preview \
  --deck "$deck" --pack "$pack" --games 24 --mode qualified
pnpm companion --db "$archive" gauntlet enqueue \
  --deck "$deck" --pack "$pack" --games 24 --mode qualified
pnpm companion --db "$archive" gauntlet worker --parallel 1
```

From another terminal while the worker runs, or after it exits:

```sh
pnpm companion --db "$archive" gauntlet status
pnpm companion --db "$archive" gauntlet status \
  --deck "$deck" --revision current --pack "$pack" --mode qualified
pnpm companion --db "$archive" gauntlet evidence "$deck"
pnpm companion --db "$archive" gauntlet standings --pack "$pack" --mode qualified
pnpm companion --db "$archive" gauntlet diagnostics \
  --deck "$deck" --revision current --pack "$pack" --mode qualified
```

Check the natural sample as well as the win count. A worker can drain the
claimable queue while failed, paused, canceled, or incompatible work remains.
Standings keep producing cohorts separate. Add `--pilot` with the exact
recorded profile or `--revision` with the exact producing focal revision ID
(not its prefix or the opponent's revision). Choose `--sort rate`, `sample`
or `name` within each cohort. Qualification describes admission; it is not
proof of a sufficient natural sample. Inspect diagnostics on each tested
revision alongside a revision comparison to distinguish changed pilot activity
from a raw change in the observed win rate.

### Manage queued work

Without a selector, `status` shows the entire archive's materialized queue,
per-deck totals, and individual experiments. The rate counts settled slots
in the trailing 60 minutes, including censored results and recorded errors;
failed retries are separate. ETA is remaining active pending plus leased
slots divided by measured throughput for active experiments with work.
If any contributing experiment has no recent settlements, the aggregate
ETA is unknown. A lease is not a completion, and neither an ETA nor an empty
queue proves planned coverage. Use detailed status or evidence for that check.

```sh
pnpm companion --db "$archive" gauntlet pause --deck "$deck" --pack "$pack" --mode qualified
pnpm companion --db "$archive" gauntlet extend --deck "$deck" --pack "$pack" --mode qualified --games 48
pnpm companion --db "$archive" gauntlet resume --deck "$deck" --pack "$pack" --mode qualified
```

`pause` stops new claims; already leased work may settle. `resume` continues
without resetting retries. `prioritize` changes the claim order, not active
leases. `extend` grows the same frozen allocation in full seat cycles (or
fills gaps in the current target), preserving results and attempts.
Use `cancel` to stop new claims permanently; pending slots remain visible but
inactive, and in-flight work may still settle. Neither resume nor re-enqueue
reopens a canceled experiment. Controls refuse ambiguous selectors before
changing the queue; add `--revision` or `--pilot`, or use the exact ID.

## Drain safely on a Mac

Host sleep can expire all active leases at once and spend retry attempts
without providing game evidence. For an approved unattended run, keep the
Mac plugged in and its lid open. A process-scoped idle-sleep assertion
ends when the worker exits:

```sh
GAUNTLET_ENABLED=true FORGE_AI_PROFILE= FORGE_AI_MC=off \
  caffeinate -i node apps/cli/dist/index.js gauntlet worker --parallel 8 --json
```

Build first. This prevents idle sleep; it does not override a closed lid
or forced sleep. Stop with `SIGTERM` or `Ctrl-C` before putting the Mac to
sleep, and let in-flight batches settle. Verify both the unresolved and
failed counts after the worker exits. A drained queue with failed slots
is not a complete baseline; keep those slots visible and do not reset the
retry budget without a separate recovery decision.

## Select recorded experiments

Point `--db` at the archive where the run was recorded. Use a deck UUID,
`import:<localKey>`, or the local key. Revisions accept a UUID, unique prefix,
1-based ordinal, or explicit `current`. Omitting the revision searches all
recorded revisions, not just the current deck list.

```sh
pnpm companion --db "$archive" gauntlet status \
  --deck "$deck" --revision 1 --pack "$pack" --pilot stock
pnpm companion --db "$archive" gauntlet diagnostics \
  --deck "$deck" --revision 1 --pack "$pack" --pilot custom --json
pnpm companion --db "$archive" gauntlet compare \
  --deck "$deck" --revision 1 --pack "$pack" \
  --baseline-pilot stock --candidate-pilot custom --games 48 --json
pnpm companion --db "$archive" gauntlet compare-revisions \
  --deck "$deck" --baseline-revision 1 --candidate-revision 2 \
  --pack "$pack" --pilot stock --games 48 --json
```

Each selection must match exactly one experiment. Add `--mode qualified` or
`--mode exploratory` to distinguish collections, or replace `custom` with the
exact recorded pilot profile. If ambiguity remains, the error lists matching
IDs with their revision, pack, pilot, and mode. Use both explicit IDs for a
comparison when no common filter can distinguish the desired arms. These are
read-only reports; selection never qualifies a run or relaxes compatibility.

## Reporting contract for `gauntlet compare`

```sh
pnpm companion gauntlet compare <baseline-experiment-id> <candidate-experiment-id> --games 48
```

Use `--json` for per-seat outcome counts and provenance. This is a ledger
read; it does not run Forge or enqueue games.

Accept explicit experiment IDs and a common per-scenario allocation. Reject
comparisons that differ in a non-pilot binding setting. Render pilot
settings, pack and revision provenance, coverage by scenario and seat,
and wins, losses, draws, timeouts, failures, and unfinished slots for each
arm. Use focal outcomes only; games where the deck was merely an opponent
are not observations of the tested treatment.

Report the observed win rate as wins divided by natural completions
(wins + losses + draws), with the denominator shown. Also report the
range implied by missing outcomes: from wins divided by planned slots to
(wins + non-natural or missing slots) divided by planned slots. Those
are sensitivity bounds, not confidence intervals. Weight the full
allocation equally across scenarios and complete seat cycles. If
completion gaps change those weights, flag the observed rate as conditional
on completion rather than interpreting its raw difference as a pilot gain.

For inference, use independent arms and account for groups of games played
in the same Forge invocation. Verify that resolved slots can be attributed
to the actual completing batch before producing batch-based intervals.
Otherwise report descriptive differences and coverage, or run
independently started one-game batches for the inference set. Never use a
paired interval based on slot index alone.

## Compare two edits of the same deck

Enqueue the baseline while its revision is current. Import the edit as a new
revision, then enqueue the candidate with the same frozen reference pack,
launcher, rules and watchdog. Use a focal stock pilot for both, or use the
same custom pilot binding with both revisions qualified. Choose the common
allocation before looking at outcomes. Select the revisions as above, or use
the two IDs for an exact comparison.

```sh
pnpm companion gauntlet compare-revisions <baseline-experiment-id> <candidate-experiment-id> --games 48 --json
```

This read-only report uses the exact archived snapshots, not the current
revision. It refuses mirrors, different pilot/recipe bindings, incompatible
runtimes or rules, and revisions with only printing changes. Use fingerprinted
focal experiments; a stock desktop jar version alone cannot identify the exact
runtime. An exploratory comparison remains exploratory. The report shows the
functional edits, coverage by scenario and seat, missing-outcome bounds, and
whether each arm clears the 95% natural-completion screen. The observed delta
is descriptive, especially below that screen. Slot indices set the allocation;
they do not pair the shuffles. Use `gauntlet compare` to compare pilots instead.

## Inspect recorded pilot activity

```bash
pnpm companion gauntlet diagnostics --experiment <experiment-id> --deck <deck-id> --json
```

This read-only report uses the experiment's verified planned allocation and
recorded revision. Omit `--deck` if no deck identity check is needed and omit
`--json` for a human summary. No Forge install or enabling flag is required.

Natural terminal traces establish plan eligibility only for recorded plans.
Watchdog snapshots show observed activity, not eligibility, wins, or evidence
that an unobserved action never happened. Other timeouts and unknown telemetry
are counted separately. Milestones, setup checks (including funding), and
recast rejections count games with each observation; these bounded, latest-only
traces cannot give first-occurrence turn distributions. Associations with
natural wins do not establish causes.

The `actions` section uses observed funding, access and restriction codes to
suggest what to replay and which kind of revision to test if the replay
confirms the problem. It separates natural and watchdog counts, flags
unsupported costs for pilot review instead of recommending more lands, and
never treats missing telemetry as a reason to change a card. Multiple checks
can come from the same game; do not add their counts as if they were distinct
games. Test one supported hypothesis at a time with `gauntlet compare-revisions`.

## Gate for a custom pilot

The [Forge pilot prototype](../tools/forge-pilot/README.md) supports
fixed positions and isolated, shuffled Commander games. It has reviewed
lines, recipe-driven mana cycles and payoffs, bounded free library
recasts, and shared persist-to-mill and sacrifice-and-drain executors.
Its standalone launcher does not write ledger evidence. The opt-in
worker below does.

Treat the all-seat screen as evidence about whether the built-ins merit
more time, not as a reason to recalibrate the collection automatically.
Check actual combo execution on fixed positions with known legal lines
and on negative fixtures where key pieces, mana, timing, or zone
requirements are missing. Test against the stock pilot under the same
conditions. A Spellbook match is a candidate plan, not an executable
sequence of legal actions.

If shuffled games do not show more verified executions, freeze the launcher
and replay missed decisions before changing the policy again. Save the
position, seat, phase, visible resources, and recipe binding before the
choice. Check that the frozen pilot reproduces the miss; run the candidate
from the same position, with Forge resolving the action. Record whether it
acquires a piece, completes a cycle, eliminates an opponent, or wins. Keep
full-deck snapshots private. Note transient state the snapshot could not
restore and reproduce it separately in a synthetic regression. These
replays test decisions conditional on a position, not how often it occurs.

For a custom-pilot win-rate claim, replace only the focal pilot while
keeping the three opponent pilots fixed. Bind both assignments and the
custom implementation/data version to a new evidence era. Use the
scheduled focal seat, not a hard-coded seat, to assign the policy.
Run the line-execution checks first and use a held-out set of subjects
and pods for win-rate validation. A material pilot improvement should
show up both in executed lines and in outcomes without a material increase
in failed or censored games.

Before a collection retest, audit the current focal revisions against the
frozen recipes. Report separately which decks have a supported terminal
line, a resource payoff only, a reviewed non-combo strategy, or an
unsupported main line. Do not treat a deck without a local Spellbook
match as a non-combo control. A gate on one real deck does not establish
coverage for the others.

For a full-deck validation, keep a readiness inventory for each exact
focal revision. Every local candidate, including template-dependent
ones, starts unresolved. Mark candidates either required for the
reviewed game plan or excluded with a reason (for example, an exact
duplicate, an infeasible prerequisite, or a line not part of that
revision's strategy). For each required line, record the matched
recipe, fixture evidence from assembly through the intended payoff,
and relevant checks for disruption. A partial resource payoff does
not cover a required terminal line. A deck with no local candidates
needs a separate strategy review. Do not enqueue a full-deck run while
any candidate is unreviewed or required behavior is missing. A recipe
loader match alone does not clear this gate.

Check each proposed scenario for an opponent that is the focal deck,
including an older revision of it. Keep intentional mirrors explicit,
or choose a common non-mirror reference field before scheduling. Never
silently replace one opponent or skip one deck's scenario in a pooled
ranking. Stage deck files by exact revision, including in intentional
mirrors. Revalidate the chosen watchdog under both arms on a complete
seat rotation rather than replaying only the slow slots.

### Run a focal-only worker experiment

Use an already migrated scratch archive and a reviewed one-scenario
`trial-balanced-24-v2` pack. Set `GAUNTLET_ENABLED=true`, `FORGE_HOME` to
the pinned install, and leave `FORGE_AI_PROFILE` unset (or use `Default`)
and `FORGE_AI_MC=off`. Set the same `GAUNTLET_TIME_LIMIT_PER_GAME_MS`
for both enqueue commands. Build the launcher once and keep that jar and
the reviewed TSV. Use only a trusted jar built from this tree: it is
executable code, not a deck data file.

```sh
sh scripts/test-forge-pilot.sh --build-launcher /absolute/path/pilot.jar
pnpm companion --db "$scratch_db" gauntlet preview \
  --deck "$deck" --pack "$pack" --games 48 --mode qualified \
  --focal-arm stock --focal-launcher /absolute/path/pilot.jar
pnpm companion --db "$scratch_db" gauntlet enqueue \
  --deck "$deck" --pack "$pack" --games 48 --mode qualified \
  --focal-arm stock --focal-launcher /absolute/path/pilot.jar
pnpm companion --db "$scratch_db" gauntlet enqueue \
  --deck "$deck" --pack "$pack" --games 48 --mode qualified \
  --focal-arm custom --focal-launcher /absolute/path/pilot.jar \
  --focal-recipes /absolute/path/recipes.tsv
pnpm companion --db "$scratch_db" gauntlet worker \
  --focal-arm custom --focal-launcher /absolute/path/pilot.jar \
  --focal-recipes /absolute/path/recipes.tsv --parallel 2
```

`--mode` is required at enqueue: `qualified` runs the full admission
preflight (readiness, reviewed runtime/binding identities, actual-pod
conditions, mirrors) on a read-only archive open and refuses before any
pack, experiment or slot is written; `exploratory` enqueues visibly
preliminary work that is never qualification evidence. `gauntlet preview`
is a read-only report of the exact planned work and its blockers; it
never enqueues, reviews or starts the engine.
Repeat the worker command with `--focal-arm stock` and no recipe file
for the control. `--focal-recipes` is optional for built-in reviewed
lines. The launcher refuses custom games without a matching plan.
Focal enqueue requires one explicit deck and does not allow `--all`.
The worker always uses one slot per JVM, in the planned seat order, and
keeps the other three seats on stock `Default` with Monte Carlo off.

Focal experiment keys pin the exact focal revision. The existing
`adapterVersion` field records the fingerprint of the launcher jar,
Forge jar, and resource tree; the `pilotProfile` field records
`focal:stock` or `focal:custom:<recipe SHA-256>` (`reviewed` for built-in
plans alone). A worker claims only its own combination. The stock
`sim` worker cannot claim either focal arm. Use the focal stock arm,
not historical stock `sim` evidence, for `gauntlet compare`.

The worker copies the frozen runtime before claiming and uses an isolated
home for each JVM. It stores the validated terminal launcher record,
including decisions, in the slot's `message`. Progress output does not
count. A wall-clock expiry (including JVM startup) is recorded once as
a timeout with no winner. If Forge emitted progress, the slot records the
last known turn and a JSON `message` with `reason` and `progress` (phase,
priority, last stack action, last custom decision, and last reason to skip
a recast, when available). New launchers also include a bounded list of
recently verified actions. Report observed progress on timed-out games
separately from natural results; no observation is not proof of no action.
A crash, invalid result, or bad binding records no result and consumes
the ordinary retry budget. The launcher does not replay engine randomness
from the ledger seed.
