# Forge combo pilot prototype

This is an offline pilot with a standalone fixture runner and an opt-in
[Gauntlet worker mode](../../docs/gauntlet-pilot-evaluation.md#run-a-focal-only-worker-experiment).
The Java classes compile against the pinned Forge desktop jar; they do not
modify it or read the deck archive. `ComboPilot.focalSeat`
installs a custom controller only for the registered focal seat. All three
opponents keep their stock Forge controllers.

## Run the fixtures

From the repository root, using a JDK and the pinned
[Forge installation](../../docs/gauntlet-phase0-findings.md#pinned-engine):

```sh
FORGE_HOME="$HOME/tools/forge/2.0.17-SNAPSHOT-12.28" sh scripts/test-forge-pilot.sh
```

The runner requires the `2.0.17-SNAPSHOT-12.28` build (build stamp
`2026-12-28 18:15:08`) and fails closed on other builds. Retain the exact
installer: Forge rotates the daily snapshot assets. Earlier pins are
historical in [ADR-0008](../../docs/adr/0008-gauntlet-simulation-on-pinned-forge.md).
The runner also needs GNU `date` and `timeout`; on macOS, install
Homebrew `coreutils` and put `$(brew --prefix coreutils)/libexec/gnubin`
first on `PATH` when running the fixture suites.

The runner uses a temporary working directory and Forge profile. It sets up
four-player Commander positions from
[`fixtures/synthetic/forge-pilot`](../../fixtures/synthetic/forge-pilot) and
runs Forge's actual priority loop, without random openings or seed replay.
These fixtures are separate from `pnpm test` because they require the pinned
external engine.

## What it verifies

- In the positive position, the focal pilot casts Thassa's Oracle, then
  responds to its own enters-the-battlefield trigger with Demonic
  Consultation. The fixture supplies a valid card name absent from its
  library. Forge must exile all eight library cards and credit the Oracle
  win to the focal seat. This is checked in all four seats.
- Missing Consultation, missing black mana, and the wrong phase leave the
  choice to stock AI. Rule of Law and Torpor Orb can permit the Oracle cast,
  but the hook must not cast Consultation when the response is illegal or
  the trigger never appears.
- The prototype delegates an ordinary land drop to stock AI. A separate
  stock-only run of the positive position reports its result for reference,
  not as a statistical comparison.
- With exactly one piece in hand, the pilot can cast Demonic Tutor for the
  other. Fixtures verify both search-to-win sequences and a search that
  assembles the hand without enough mana to win that turn.
- The tutor policy does not intervene when both or neither piece is in
  hand, the tutor is unpayable or mistimed, or searching is prohibited. If
  Aven Mindcensor limits the legal choices and hides the missing piece,
  the pilot lets stock AI choose from the remaining legal cards.
- Painter's Servant plus Grindstone uses the same tutor policy. The
  fixtures start with Grindstone on the battlefield, find Painter, and
  mill one opponent's library. They also cover competing combo plans, a
  protected opponent, and Painter losing its color effect. An empty
  opponent library is not itself a four-player win.
- The optional mana planner uses the same Java for Basalt Monolith with
  Kinnan and for several Bloom Tender and Faeburrow Elder combinations
  with untap Auras. Forge resolves a draw or eliminates one opponent at
  one life. The fixtures cover two completed cycles before payoff, neutral
  loops, missing colors, a misplaced Aura, summoning sickness, a cost tax,
  the wrong phase, a protected opponent, and removal during a pending
  untap. A separate projection check verifies the cycle cap.
- Assembly fixtures start with pieces in hand, play a producer before its
  Aura, direct that Aura to the intended creature, and tutor for a single
  missing piece. They check shroud, insufficient mana, Rule of Law, and
  Aven Mindcensor. A damage-prevention fixture verifies that an offer does
  not count as a payoff.
- Counter payoffs exercise both `X X` cast funding and adding counters
  to a permanent already in play. Forge resolves the paid activations
  and lethal damage. The tests also cover removal during charging, a
  replacement effect that prevents a promised counter, and the payoff cap.
- Discount fixtures cover artifact activations and an artifact made into
  a land. They verify that the land discount does nothing without the
  type change, and that an investigate trigger on the payoff cast
  does not prevent the planned damage.
- Library recast fixtures exercise three different casting permissions,
  including reconfiguring an unattached permanent. Cost taxes, cast
  restrictions, missing permission, and a short library stop the hook.
- Persist fixtures exercise repeatable sacrifice, triggered and replacement
  counter placement, and casting a creature with a discard cost. They
  also cover graveyard exile, an illegal sacrifice, missing support, and
  removal during persist.

The hook checks Forge's timing, static casting restrictions, and payment
checks before offering a spell; it never resolves it directly. For the
opening cast, it conservatively requires separate basic Island and Swamp
sources. It commits to a tutor based on cards in hand, not on hidden
library contents. It selects the target only from Forge's allowed choices
when the planned tutor resolves, and rechecks which piece is missing at
that point. It does not support other tutors, plan around interaction,
steer mulligans, or reserve mana across turns. An offer in the decision
trace is not a completed play; the fixtures separately check Forge's
resolved game state.

## Run a full-deck game

Use four staged Forge `.dck` files in seat order. This exercises the same
controller factory with normal opening hands and mulligans. Set the focal
seat (1–4) from the trial schedule and choose `stock` or `custom`. The
other three seats always use Forge's `Default` profile, without Monte Carlo.

```sh
FORGE_HOME="$HOME/tools/forge/2.0.17-SNAPSHOT-12.28" \
  sh scripts/test-forge-pilot.sh --game custom 2 \
  /absolute/deck1.dck /absolute/deck2.dck /absolute/deck3.dck /absolute/deck4.dck
```

The launcher rejects partial decks. It enables all reviewed plans whose
pieces occur in the focal mainboard, and refuses a `custom` game with no
matching plan. When Oracle/Consultation is enabled, the launcher uses
Black Lotus as the Consultation name after checking that it is absent
from the submitted lists. It does not look at hidden card identities.
Use that plan only with pods that cannot introduce the named card into
the library during play.

Add an `@strategy` TSV row with `stock-first` in the second column to
let stock Forge choose combat and develop the board first. The pilot looks
for a projected table win:

- **Persist damage** (`stock-first-persist-native-v53`): execute the loop,
  make one payable deployment, or re-cast the support commander with the
  persist creature already in play and a damage outlet in hand. The two casts
  must share a payable budget, including commander tax, and the pilot rechecks
  the finish after the first cast. Guide an exact pre-draw tutor only when
  both other pieces are in play, both payments fit, and no competing stock
  action would be displaced. If stock already paid for an Inventors' Fair
  search, prefer the damage outlet when the persist creature is in play and
  the support is in play or affordable from the command zone. The outlet can
  wait in hand; ordinary casts and combat stay with stock until the finish
  is payable and legal. Delayed mill is left to stock.
- **Top recast** (`stock-first-recast-development-v58`): when the only matching
  plans are free recast with a damage finish, stock-first is the default even
  without an `@strategy` row. A reviewed tutor stock already paid for can
  find the library permission first, then the engine supports, then the
  damage outlet once both supports are available. The pilot can install or
  recover the next piece in the second main phase when stock passes. Ordinary
  casts, combat, and draw decisions stay with stock. The pilot starts the
  loop only for a payable table finish and rechecks it after each action.
  Guided Whir of Invention payments leave Top untapped.
- **Mana and Oracle** (`stock-first-mana-tutor-v49`): execute a funded
  table win, or steer one exact tutor when all other pieces are ready and
  the quote covers both search and finish. Use hand tutors in a main phase
  and top-deck tutors only before the normal draw. Recheck the target at
  resolution and deploy a tutored engine piece only while it still closes
  the line. Stock handles other plays, partial engines, and native recovery.

Each guided action still uses Forge's cost and legality checks. Takeover is
rechecked after resolution; interaction can still stop the combo.
Run these fixed positions with `scripts/test-forge-pilot.sh --fixtures stock-first`.

For seeded comparisons, opt into `stock-first-persist-return-swing-v55`
with `JAVA_TOOL_OPTIONS=-Dcompanion.forgepilot.returnSwing=true`. The combo
policy is unchanged. The pilot starts with Forge's attack declaration and may
hold back one or two creatures when the public board projects lethal damage
before the next untap. It preserves projected eliminations and Forge's attack
requirements. The forecast considers blockers and simple mana attack taxes;
it does not predict spells in hand or future board changes. The default
remains v53.

An independent option, `stock-first-persist-blocker-first-v56`
(`JAVA_TOOL_OPTIONS=-Dcompanion.forgepilot.blockerBeforeRemoval=true`),
checks the pilot's first spell under a one-spell-per-turn restriction. On
its own main phase with no ready blockers, it can cast a payable blocker
instead of instant removal when removing the target still leaves lethal
visible combat damage before untap and the blocker covers it. This keeps
combo finishes first and does not forecast spells, abilities, or future
board changes. v56 does not enable v55's attack changes.

Use `sh scripts/test-forge-pilot.sh --check-decks /absolute/deck.dck …`
with the same `FORGE_HOME` to batch-check submitted deck files with
Forge's real loader, without starting games. This captures printings
recognized by the engine through alternate names as well as script names.

Use an external process timeout for unattended play. A completed game
emits one `PILOT_RESULT` line with the policy version, active plan IDs,
focal outcome, actual winning seat (0 for a draw), and a decision trace
tagged by plan. `PILOT_PROGRESS` snapshots report the last turn, phase,
priority, public stack activity, and any custom pilot decision in both
natural and interrupted games. They never count as a result. Keep
`reviewed-combo-plans-v3` separate from `oracle-consultation-v2` and the
earlier execution-only results.
The script compiles its sources on each invocation: freeze a source copy
for a multi-game run. Treat a timeout or failed process as missing
evidence, not as a loss or draw. The launcher does not write to the
Gauntlet ledger.

## Supply pilot recipes

Append the absolute path of a recipe TSV to the `--game custom` command.
Mana-loop, library-recast, and persist recipes use `shared-observed-recast-v41`.
Without a TSV, `custom` still runs `reviewed-combo-plans-v3`. Reviewed executors
and mana-loop execution take priority over setup.

The three families share one active objective. At priority, competing plans
are ranked by what the pilot can do now: execute a line, recover its payoff
with the engine already in play, advance setup, or start with a seed tutor.
Recovery uses native targeting, zone permissions, and payment. Distinct
legal recovery steps can run in the same turn. Counter payoffs use a funded
lethal X from hand or graveyard; a known one-card mill on each untap limits
how many opponents can be targeted without emptying the library.
Forge checks legality before an action qualifies. A search target is still
unconfirmed until resolution. The pilot also selects combo targets from
native single-card searches that Forge's stock AI started, including
Urza's Saga's third chapter. It chooses only from Forge's legal choices
and does not steer a battlefield search toward an Aura or an X-cost card.
Instant-speed searches can run at the end of the turn before the focal
player untaps, or in its upkeep after other actions resolve. A guided
search to the top ends guided tutoring that turn and protects the selected
card across the turn boundary until it leaves the library or the library
is shuffled again.
For a line with a visible piece or available commander, a restricted tutor
can find The One Ring ahead of a partial search if the currently payable
tutors cannot reach every missing library piece. A search for the last
piece still takes priority. When a line is missing pieces, the pilot can
cast a payable draw engine already in hand, including the Ring and
permanents such as Esper Sentinel that draw off opponents' spells. During
native rearrange and scry effects it moves a revealed missing piece ahead
of ordinary cards, and declines an optional shuffle when it has a hit.
It neither reads unrevealed cards nor treats setup as a combo outcome.
`PLAN_DRAW_FOUND` confirms a missing piece entered hand through the Ring.
If neither plan can act, the pilot keeps its current viable objective.
It does not switch while an action is resolving. Other registered recipe
families retain their existing policy.

`PLAN_RETAIN_*` records when a stock action would spend a resource reserved
by the active plan. The pilot can decline a losing block if the resulting
blocks are legal and the player would still survive combat. A reserved
Walking Ballista waits for a funded cast rather than entering as a stock
creature, and the pilot avoids spending a counter that would kill it for
incidental damage. Mandatory choices still apply.

`PILOT_RESULT` and watchdog progress include the latest `setup` check per
plan and stage (`PLAN`, `DEPLOY`, `TUTOR`, `FUND`, or `EXECUTE`). `PLAN_READY`
means the pieces are available, not that Forge verified a legal payoff.
A missing piece, a blocked or unpayable move, and a selected target are
distinct. `TARGET_UNAVAILABLE` means the offered target could no longer
be selected at resolution; `*_TARGET_SELECTED` and `TARGET_SELECTED`
record the search choice, not its destination or a win. `SEED_*` marks a search for a first piece;
`PARTIAL_*` marks a search or cast while other pieces are still missing.
Mana recipes use the corresponding `ENGINE_*` markers. `NO_LEGAL_ACTION`
means the pilot couldn't legally offer the search or candidate cast.

`FUND` records why an assembled mana line declined a payoff or stopped
executing it. It names the blocking permanent for an unsupported cost
modifier and distinguishes a tapped producer, unpayable setup untap,
unavailable payoff or target, and insufficient projected mana. A
funding rejection is not a game outcome. Modifiers that cannot affect
the planned actions do not veto a line; potentially applicable,
unsupported modifiers still do.

`engineExits` records up to 16 distinct recent battlefield exits of
registered combo pieces, including deliberate moves. It records the
resolving spell or ability when known; that is context, not necessarily
the cause of a state-based move.
Watchdog progress also retains up to 24 distinct recently verified
milestones. They are evidence that an action resolved, not that the pilot
won or that the trace is complete.

`recastRejections` records up to 24 recent distinct plan/reason/card
combinations in completed games and watchdog progress. Entries explain
why a recast or setup route was declined or couldn't be quoted, such as a
missing piece, a cast restriction, unpayable access, or too little life
to finish the table. They aren't decisions or outcomes; another route
may still be available at the same position.

Each row has four tab-separated fields: **recipe ID**, **mana producer**,
**untapper**, and **payoff**. An optional fifth field lists up to four
supporting cards, separated by semicolons. Use exact Forge card names.
Write the producer twice if it untaps itself. Blank lines and lines
starting with `#` are ignored. The launcher accepts up to 16 rows with
unique IDs. Mana producers, untappers, and payoffs must occur in the
focal mainboard. Supporting cards can be in the mainboard or the
commander slot. A commander support still has to reach the battlefield
through stock play. Row order breaks ties.

```text
example:basalt	Basalt Monolith	Basalt Monolith	Staff of Domination	Kinnan, Bonder Prodigy
example:aura	Bloom Tender	Freed from the Real	Flamekin Spitfire
example:ballista	Basalt Monolith	Basalt Monolith	Walking Ballista	Kinnan, Bonder Prodigy
@recast	example:top	Sensei's Divining Top	Mystic Forge	Foundry Inspector
@recast-damage	example:top-win	Sensei's Divining Top	Mystic Forge	Foundry Inspector	Aetherflux Reservoir
@persist-mill	example:unicorn	Lesser Masticore	Good-Fortune Unicorn	Altar of Dementia
@persist-mill	example:giada	Twilight Shepherd	Giada, Font of Hope	Altar of Dementia
```

Use `pnpm companion combos --deck <id>` to shortlist candidate variants
offline. Review their requirements and put the card roles and a supported
payoff in the TSV. Use the variant ID or another unique ID to track where
the row came from. There is no automatic Spellbook-to-TSV export yet:
the planner does not execute Spellbook prose or assume a deck match is a
legal line. A new combination of supported actions needs only a row,
not a Java executor.

**Supported assembly.** On an empty stack in the focal player's main
phase, the pilot prioritizes casting pieces of a complete recipe. It can
also tutor for one of several missing pieces or deploy a useful piece
before the whole line is available. A search to finish a line takes
priority over finding a partner, then finding a first piece. The pilot
filters candidates by public card types and selects only a still-useful
piece from Forge's actual search choices. Deck membership is not proof
that a piece is searchable.

For mana recipes, Demonic Tutor finds any card, Fabricate puts an artifact
into hand, and Worldly Tutor puts a creature on top. With no visible engine
piece, search starts with the producer or a support, not the payoff or an
untap Aura. The producer and supports can also be cast early, including a
legal support commander at its normal cost plus tax. The untap Aura waits
for the full recipe and must target its producer. Walking Ballista waits
for the funded execution path. Lands and mulligans stay stock.

For an engine piece in the focal graveyard, the pilot can use Eternal
Witness to return it to hand, Academy Ruins to put an artifact on top, or
Emry's permission to cast an artifact at its normal cost. Academy Ruins
can act during the focal upkeep so the next draw can pick up the piece;
`LOOP_RECOVERY_UPKEEP_RESOLVED` confirms the move to the library, not the draw.
The pilot can also use Silas Renn's natural combat-damage trigger; it does
not steer attacks to trigger it. These choices do not bypass targeting,
timing or payment. A known graveyard piece is skipped as a library tutor target.

**Supported mana execution.** The mana engine must be on the focal
player's battlefield. In their main phase on an empty stack, the planner recognizes
a tap for fixed colorless mana or one mana of each permanent color, paired
with a simple mana-only self-untap or attached-Aura untap. It uses Forge's
mana prediction, tracks exact colors, and requires each completed cycle to
increase the pool without losing any color. A payoff must require the
loop, not already be payable from the pool or from one tap. The first
payable payoff ends the line, up to 12 cycles plus a last tap. Payoffs are
a one-card draw or a one-damage activation aimed at a legal opponent at
one life. If a noncreature producer is already tapped and the pool is
empty, the pilot may pay for one setup untap with other mana. It first
checks for a projected payoff, then checks the actual state again after
the untap.

**Counter payoff.** The pilot recognizes the combination of a fixed
mana ability that adds a +1/+1 counter to its source and an ability
that spends one of those counters to deal one damage. It can also cast
an `X X` permanent from hand when its printed entry effect gives it
`X` of those counters, as with Walking Ballista. It plans to defeat as
many legal targets as it can fund, up to 48 life per opponent. The total
funding cost bounds the mana cycles, so a one-mana net gain per cycle can
still fund all legal opponents. It spends already-funded counters rather
than forcing a loop, and checks counters, opponent life and elimination as
it goes. An opponent can respond, and eliminating one opponent is not a pod win.

**Library recast.** An `@recast` row takes an ID, a tap-to-draw artifact
that returns to the top, a top-casting permission, and a discount.
The line recasts the same artifact for zero mana up to three times per turn.
It rechecks native resolution, permission, and cost each cycle. Additional
triggered draws do not stop a successful recast, but the next cycle requires
more library cards than the largest observed cycle consumed. The pilot never
reads the top card's identity without visibility granted by Forge.
It can reconfigure a permission source such as The Reality Chip
onto a legal creature. The free recast line declines taxes, cast
restrictions, and life-paid alternatives. Demonic Tutor, Fabricate, and
Enlightened Tutor can start or advance this line, preferring the draw
artifact then the casting permission. Each piece can be cast before the
others are available. When the artifact reveals cards to rearrange, the
pilot puts a revealed missing partner next to draw. Drawing cards this way
is a resource payoff, not a win.

**Free recast with a damage finish.** An `@recast-damage` row adds a
fourth card, the native spell-count life gain and 50-damage payoff
(Aetherflux Reservoir). Once the engine is installed, a tutor payable
alongside the payoff takes priority over blind draws. The bounded draw line
can turn into a same-turn finish if a verified cycle exposes the payoff or
an affordable tutor. Scout draws count toward the 16-recast payoff limit.
The pilot can cast a rules-visible card from the top, recover a piece through
Emry or Sevinne's Reclamation, or search with Whir of Invention. Guided Whir
never taps an installed Top and rechecks the legal search choices after
responses. Stock-first requires a funded table finish and does not scout
with the draw-only line.
`RECAST_RECOVERY` is an offer, not confirmation of a return.

**Life-paid library recast.** An `@life-recast` row takes an ID, the
one-mana artifact that returns itself to the top, a top-casting permission
that charges its mana value in life, and a permanent that gains life on
spell casts and spends 50 life to deal 50 damage. This supports Sensei's
Divining Top, Bolas's Citadel, and Aetherflux Reservoir using native Forge
costs and triggers.
While pursuing this line, the pilot skips stock's optional tap-to-draw
that would put Top back in its library. It can still use that ability
for the checked recast or to save Top from targeted removal. If Top's look
shows a missing combo piece, the pilot puts it first for the next draw and
reports any reorder as `RECAST_TOP_ORDER`.
With a piece already in hand or on the battlefield, the pilot can steer
Demonic Tutor or Grim Tutor toward the line. It finds the last missing
piece when two are available. With only one, it finds Top to help dig for
the third piece, or Citadel if Top is already available. It leaves tutors
to Forge when no piece is visible or the line is blocked. Grim Tutor also
requires enough life for its loss and possible life payment for both
black mana symbols.
The pilot budgets up to 16 recasts per turn, keeps at least five life,
and funds only shots at legal opponents with at most 50 life. It checks
the actual life gain and the same card's return after each cast. It
continues firing only after the previous guided shot dealt lethal damage
and its target lost. A short library, life-payment or life-gain
interference, or an unrelated stack action can stop the line.
`RECAST_PAYOFF_RESOLVED` confirms lethal damage from the offered shot;
only Forge's game outcome establishes a pod win.

**Persist and sacrifice.** An `@persist-mill` row takes an ID, a
persist creature, a +1/+1 counter source, and a free mill-by-power
sacrifice outlet. The pilot can cast the counter source and outlet before
finding the persist creature, including a commander at its normal cost
plus tax. A piece can also be cast from the graveyard for its normal cost
when Forge grants permission (for example, Serra Paragon can replay a
Blasting Station). `GRAVEYARD_CAST_OFFERED` records the offer, not resolution.
The creature waits until both partners are on the battlefield.
The pilot selects the exact legal creature for its activation and lets
Forge pay the cost and resolve persist and counter placement. It repeats
only after the stack clears, the same creature returns without a -1/-1
counter, and the intended opponent actually milled. An unrelated trigger
alone does not stop repetition. The mill line checks the next activation on
the updated board and stops after 48 attempts per turn, skipping opponents
who cannot be targeted or whose libraries are empty. The damage line has
48 attempts per original opponent and can finish a full 40-life pod in one
turn.
`PERSIST_SACRIFICE` is an offer; `PERSIST_CYCLE_RESOLVED` confirms mill
and return. `PERSIST_*_UNCONFIRMED`, `PERSIST_NOT_REPEATABLE`, and
`PERSIST_PAYOFF_CHANGED` distinguish missing evidence from a changed board
or payoff. Milling a library is not a player elimination or a pod win.
At an empty-stack main-phase check, `PERSIST_ALL_AVAILABLE` means the
pieces were in hand, on the battlefield, in the command zone (for
commander support), or in the graveyard with permission to cast.
`PERSIST_ASSEMBLED` means all three were on the focal battlefield.
Neither marker promises a legal activation. The `EXECUTE`
check records the first offer or the blocker (for example,
`PERSIST_COUNTER_PRESENT` when the creature already has a -1/-1 counter).
A graveyard replacement that cannot affect the sacrificed creature does
not by itself block the line. A `PERSIST_LIBRARY_EMPTIED` marker names an
opponent whose library the offered activation emptied.
`PERSIST_FAILED_DRAW_AFTER_MILL` means Forge later recorded a failed-draw
loss for that opponent. This is temporal
evidence only; the library could have been refilled in the meantime.
Undying, other outlet payoffs, and reanimation are not supported by this
recipe type.

`@persist-mill` guides Demonic Tutor. `@persist-mill-tutors` and
`@persist-damage` also guide Enlightened Tutor, Worldly Tutor, and Vampiric
Tutor. Searches prefer the outlet when several pieces are missing. A
support commander already in the command zone counts as available, not as
a search target. A card found by a top-deck tutor stays on top for a normal draw.

**Counter, sacrifice, and drain.** An `@sac-drain` row takes an ID, a
one-life sacrifice outlet that puts a -1/-1 counter and draws, a
counter-triggered creature-token source, and an all-opponent death drain
that gains one life. The launcher reports `sacrifice-drain-v12`. One
executor handles Yawgmoth with Hapatra, Nest of Scarabs, or Flourishing
Defenses, and with Zulaport Cutthroat or Bastion of Remembrance. See
[`sac-drain.tsv`](../../fixtures/synthetic/forge-pilot/sac-drain.tsv)
for the six tested recipes.

The pilot assembles from hand, prefers spare tokens to other creatures,
and protects commanders and registered recipe pieces. Forge pays and
resolves everything. Each offer needs a legal opposing creature, at
least two life, and at least two cards left in the library. The pilot
offers at most 48 activations per recipe per turn and stops repeating
when an unexpected action or resource change breaks the expected cycle.
`SAC_DRAIN_OFFER` is not proof of payment;
`SAC_DRAIN_RESOLVED` confirms the declared death trigger drained and
recovered life; `SAC_DRAIN_CYCLE_RESOLVED` additionally requires the draw
and a surviving replacement token. The last drain can win before the
counter-and-draw ability resolves. Only Forge's outcome establishes a pod
win. This recipe does not steer Scurry Oak's evolve timing, graveyard
recasts, or single-target drain. The typed lines below cover the first
two with separate timing and payment rules.

### Starting recipe bundles

The frozen starting-line set uses one recipe per distinct line, not one
executor per deck. The bundles stay under the 16-row limit. For an
individual deck, combine only the rows that should be enabled; a bundle
is not a complete deck strategy.

| Bundle                                                                            | What the fixed Forge positions verify                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Native payoffs](../../fixtures/synthetic/forge-pilot/native-payoffs.tsv)         | Life-gain/drain and draw/damage feedback, spell-copy drain, Treasure upkeep win, extra turns, Staff and Drake mana, persist damage, graveyard recast drain, artifact-tap Treasures, mana-funded combat, Ripple, and first-spell damage with a clone. |
| [Stack and combat](../../fixtures/synthetic/forge-pilot/stack-combat.tsv)         | Twin/exert extra combats, three Dualcaster spell-copy paths, Cadet mana and attack triggers, land replay, two repeatable ETB paths, escape/storm milling, and the Scurry Oak counter sequence.                                                       |
| [Starting resources](../../fixtures/synthetic/forge-pilot/starting-resources.tsv) | The three exact free Top recasts, Citadel/Top/Reservoir, and the Toph mana line converted through Walking Ballista.                                                                                                                                  |
| [Sacrifice and drain](../../fixtures/synthetic/forge-pilot/sac-drain.tsv)         | Yawgmoth's counter-triggered token engines with all-opponent death drain.                                                                                                                                                                            |

Typed rows declare the tag, recipe ID, and ordered pieces. They match
the mainboard except for explicitly supported commander roles, such as
Giada in `@persist-damage`, Magda in `@tap-treasure`, Ingris in
`@token-mana`, and the commanders in the local Ripple and clone
strategies. The `native-payoff-v13` policy identifies the new typed
executors. `NATIVE_DEPLOY` and `NATIVE_OFFER` record pilot choices;
`NATIVE_PROGRESS` and `NATIVE_PAYOFF_RESOLVED` describe verified
intermediate or payoff effects, not the game result.

The pilot executes bounded repetitions rather than declaring an
infinite shortcut. These fixtures distinguish drawing cards, banking
mana, making Treasures, preventing damage, and repeating turns or ETBs
from winning. For example, the Magda fixture banks five Treasures
without choosing a library target, and the Chasm line verifies replay,
not a win. The two local strategies use Forge's actual Ripple reveals
and random opponents, respectively. The exact-revision full-deck
review is separate from starting-line coverage.

Forge handles costs, triggers, priority, and interaction. The planner
checks the live pool, tap state, and legal abilities before returning the
next action. It abandons the attempt on a mismatch and does not restart
it that turn. Forge can quote a generic activation discount from a
declared artifact or land support. Taxes, other cost modifiers,
ambiguous abilities, and generic untaps that could spend different
colors still stop the mana hook. This is
a narrow mana projection, not a game-state simulator. It does not
model all replacements or triggers, look at
hidden card identities, or claim that the payoff wins the pod.

### Check recipe matches before scheduling

Use the same Forge loader and plan selection as the game launcher, without
starting a game or opening a ledger:

```sh
FORGE_HOME="$HOME/tools/forge/2.0.17-SNAPSHOT-12.28" \
  sh scripts/test-forge-pilot.sh --check-recipes \
  /absolute/path/recipes.tsv /absolute/path/deck1.dck /absolute/path/deck2.dck
```

The `PILOT_RECIPE_COVERAGE` JSON line lists one result per deck in argument
order. It separates `builtInPlans` from `matchingRecipes`. `eligibleWithFile`
means at least one supplied row matches, as required to use that TSV for the
focal deck. `policy` is emitted for eligible decks; `plans` is the candidate
plan list in launcher order. A built-in-only match can be tried without the
TSV. The check does not validate pod-specific conditions, the recipe's live
legality, or whether executing it can win.

Keep the exact TSV with the frozen Java sources for any multi-game test.
`LOOP_DEPLOY`, `LOOP_TAP`, `LOOP_UNTAP`, `LOOP_FUND_PAYOFF`, and
`LOOP_PAYOFF` report offers.
`LOOP_DEPLOY_RESOLVED` confirms that the named permanent entered under
the pilot's control and, for an Aura, attached to its intended target.
`LOOP_PAYOFF_RESOLVED` confirms a draw or lethal damage during resolution
of the offered ability. `RECAST_CAST` is an offer, not a cast result.
`RECAST_ON_STACK` confirms Forge added that spell to the stack.
`RECAST_CYCLE_RESOLVED` confirms the same card was back on the focal
battlefield at resolution. `RECAST_REMOVED_FROM_STACK` covers explicit
removal before resolution (for example, a counterspell), `RECAST_FIZZLED`
is Forge's fizzle result, and `RECAST_RESOLVED_WITHOUT_RETURN` marks a
resolution without the focal permanent returning. An `UNOBSERVED` marker
records missing stack-entry or resolution evidence, not the cause of the
missing event. This tracing does not change play. Keep evidence from
different launcher digests separate.

## Reproduce a shuffled assembly smoke test

The [synthetic decks](../../fixtures/synthetic/forge-pilot/shuffled) have
many ways to see cards and face deliberately low-pressure stock opponents.
They use normal Forge shuffling and mulligans with no seeded positions.
From the repository root:

```sh
fixtures="$PWD/fixtures/synthetic/forge-pilot/shuffled"
FORGE_HOME="$HOME/tools/forge/2.0.17-SNAPSHOT-12.28" \
  sh scripts/test-forge-pilot.sh --game custom 1 \
  "$fixtures/aura.dck" "$fixtures/white.dck" "$fixtures/green.dck" \
  "$fixtures/red.dck" "$fixtures/recipes.tsv"
```

Use an external watchdog. Substitute `artifact.dck` to exercise the
self-untap line. Look for both resolution markers under the same recipe
ID. A shuffled game may not draw or resolve the line. These decks are for
behavior checks, not for estimating win rates.

## Add an unsupported combo

1. Check whether the combo fits an existing mechanic. Use
   `pnpm companion combos --deck <id>` to identify a candidate and verify
   the line, including its required zones, timing, and payoff.
2. Declare the concrete card requirements in `ComboPlan` and implement a
   `ComboLine` that offers only legal actions. Register its factory in
   `ComboPilot.reviewedPlans`. The shared controller tries checked
   execution before spending a tutor; registry order breaks ties.
3. Add Forge fixtures that assemble and execute the line, plus negatives
   for missing prerequisites and relevant interaction. Bump the policy
   version when play changes.

The shared assembler supports plans of two or more distinct pieces,
counts a piece in hand or on the battlefield as declared, and searches
when exactly one piece is missing. It cannot translate Spellbook
instructions into executable sequences. Commander-zone pieces, multi-step
assembly, and other tutors need additional policy support rather than
being inferred from deck membership.

## Before recording Gauntlet evidence

Bind the policy version and both seat assignments to a separate
experiment identity before writing evidence. Follow the
[pilot evaluation protocol](../../docs/gauntlet-pilot-evaluation.md#gate-for-a-custom-pilot)
for a matched stock-versus-custom comparison. A small full-deck sample can
show whether the hook fires; it cannot establish a win-rate gain.
