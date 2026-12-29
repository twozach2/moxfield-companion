# Gauntlet Pilot — Combo Classification Taxonomy

**Status:** Implemented as `pilot-taxonomy-classifier-v2` (the deterministic
multilabel feature-ID classifier and the one allowlisted binding family live
in code; see §3.1 and §5.1 below). Draft v1 was the pre-code design and is
retained below as history. **Purpose:** Give every combo found in a deck a
stable classification so the pilot can bind it to an executable strategy family —
without hand-authoring a per-deck recipe bundle.

## 1. Principles

- **Classification is not legality.** A classified combo may still be
  unplayable in a deck (missing payoff, restricted mana, wrong zone).
  Binding (§5) decides that.
- **Unclassified is a first-class state.** Spellbook outcomes the
  taxonomy does not cover stay `unclassified` and are never guessed
  into a family. Unclassified combos are reported, not piloted.
- **The pilot pulls from a local catalog, never from the network.**
  External providers feed import-time enrichment (gated, cached);
  the pilot reads only local, fixture-verified bindings.
- **Evidence gates eligibility.** A classification plus a binding is
  not proof. A binding enters a custom arm only after its fixture
  passes on the pinned Forge build (§6).

## 2. The three axes

Every combo gets exactly one value per axis. Axes are independent:
the same loop can feed many payoffs, and the same payoff can be
reached by many loops.

### Axis L — Loop (mechanism)

| ID             | Name                      | Handler(s) today                                                                              | Notes                                                                                                |
| -------------- | ------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `L-MANA`       | Mana loop                 | `ManaLoopRecipe` (`local:*` rows)                                                             | Producer + untapper + payoff; net-positive mana.                                                     |
| `L-MANA-STAFF` | Staff / treasure mana     | `@staff-mana`, `@tap-treasure`, `@token-mana`, `@blink-mana`, `@flicker-mana`, `@combat-mana` | Mana from creatures/treasures/combat, not artifacts.                                                 |
| `L-ETB`        | ETB / LTB recursion       | `@etb-persist`, `@etb-blink`, `EtbRepeatLine`                                                 | Blink or persist a creature to repeat an ETB.                                                        |
| `L-PERSIST`    | Persist mill / damage     | `@persist-mill`, `@persist-mill-tutors`, `@persist-damage`, `PersistMillLine`                 | Persist creature + outlet; mill or damage on re-entry.                                               |
| `L-SAC`        | Sacrifice loop            | `@sac-drain`, `SacDrainLine`                                                                  | Sacrifice outlet + repeatable sac source + drainer.                                                  |
| `L-REC`        | Recast loop               | `@recast`, `@life-recast`, `TopRecastLine`                                                    | Free or life-paid recasts (Library of Babel / Top pattern).                                          |
| `L-COPY`       | Spell copy                | `@spell-copy`, `SpellCopyLine`                                                                | Copy a spell infinitely (or N times).                                                                |
| `L-ESCAPE`     | Escape storm              | `@escape-storm`, `EscapeStormLine`                                                            | Escape from graveyard into storm count.                                                              |
| `L-DRAW`       | Card-draw loop            | `@draw-damage`, `@life-feedback`, `@copy-drain`                                               | Draw triggers a payoff; draw is the engine, not the win.                                             |
| `L-COUNTER`    | Counter loop              | `@counter-turn`, `@token-combat`, `@ripple-combat`, `@clone-damage`                           | Counters / tokens / clones multiply into a payoff.                                                   |
| `L-LAND`       | Land replay               | `@land-replay`, `LandReplayLine`                                                              | Recurring landfall / land replay.                                                                    |
| `L-UPKEEP`     | Upkeep recursion          | `@upkeep-recur`, `UpkeepRecursionLine`                                                        | Recurse a permanent each upkeep.                                                                     |
| `L-GRAVE`      | Graveyard drain           | `@grave-drain`, `GraveDrainLine`                                                              | Recur from graveyard into a drain trigger.                                                           |
| `L-EVOLVE`     | Evolve drain              | `@evolve-drain`, `EvolveDrainLine`                                                            | Evolve triggers feed a drainer.                                                                      |
| `L-MILL`       | Self-mill loop            | — (no handler yet)                                                                            | Recurse / draw into self-mill; payoff is usually `P-MILL` or a graveyard engine.                     |
| `L-UNIQUE`     | Named unique interaction  | `PainterGrindstoneLine`, `OracleConsultationPilot`                                            | Single-interaction lines that do not generalize. Oracle/Consultation is a starting line, not a loop. |
| `L-FINITE`     | Bounded / finite strategy | `FiniteStrategyLine` (`@ripple-combat`, `@clone-damage` in bounded form)                      | Verified nonterminal progress, not an infinite loop.                                                 |

### Axis P — Payoff (sink)

The loop must terminate somewhere pod-relevant. A loop with no payoff
binding is a _combo present, no pilot line_ (see §4).

| ID           | Name                        | Examples                                                        |
| ------------ | --------------------------- | --------------------------------------------------------------- |
| `P-DRAIN`    | Opponent life loss          | Blood Artist, Zulaport Cutthroat, Bastion of Remembrance        |
| `P-DAMAGE`   | Direct damage               | Walking Ballista, Painter's Servant + Grindstone                |
| `P-MILL`     | Mill opponents              | Altar of Dementia, PersistMillLine outlets                      |
| `P-TURNS`    | Extra turns / win           | Sage of Hours, Simic Ascendancy                                 |
| `P-DRAW`     | Card advantage              | Infinite draw into a library threat                             |
| `P-LIFE`     | Life gain                   | Life-recast feedback, drain reversal                            |
| `P-TOKENS`   | Token flood                 | Token combat / token mana payoffs                               |
| `P-MANA`     | Mana only (self-sustaining) | No sink yet — _not_ a win; needs a `P-*` binding                |
| `P-COUNTERS` | Counter growth              | Infinite +1/+1 counters on a creature; needs a finisher binding |
| `P-LOCK`     | Board lock / control        | Mana denial, exile locks (bounded, `X-BOUNDED`)                 |

### Axis X — Playability (pilot verdict)

| ID          | Meaning                                                                               |
| ----------- | ------------------------------------------------------------------------------------- |
| `X-WIN`     | Handler drives the line to a pod win (fixture-verified).                              |
| `X-BOUNDED` | Handler verifies bounded nonterminal progress only (mana cycle, recast, mill, lock).  |
| `X-NO`      | No handler, needs opponent interaction, or needs board state the pilot cannot set up. |
| `X-REVIEW`  | Classification or binding is ambiguous; human decision required.                      |

## 3. Mapping external combos in

Spellbook variants carry `outcomes` (human-readable features, keyed by
stable `featureId`) plus `prerequisites`, `manaNeeded`, `templates`,
and `required` cards. Mapping is a **curated, versioned table**:

```
featureId  →  labels          (refined; see §3.1)
```

Rules:

1. Key on `featureId`, never on outcome text alone (names drift).
2. A variant may map to several labels; the binding step picks the
   labels whose roles the deck actually contains.
3. `prerequisites` and `manaNeeded` are carried through unchanged and
   enforced at binding time. A mapping that ignores a prerequisite is
   a bug, not an optimization.
4. Unmapped features → `unclassified`. New features arrive via
   `combos sync` and are reviewed in batches; the taxonomy version
   bumps when the table changes.
5. Local matches use the local dataset only. External
   (`estimate-bracket`) verification is an opt-in import-time
   enrichment, cached locally, and is what upgrades template slots
   from `X-REVIEW` to bindable (§5).

### 3.1 Implemented classifier (`pilot-taxonomy-classifier-v2`)

The draft's per-feature `(L, P)` pair mapping is refined by the shipped
deterministic classifier
(`packages/analysis/src/comboClassification.ts`, table in
`packages/contracts/src/gauntletBinding.ts`):

- **Keyed on the stable numeric `featureId`, never on prose.** Renaming an
  outcome's display text cannot change its classification, and an unknown
  ID carrying familiar prose stays unclassified.
- **Multilabel.** One feature ID can carry several labels across kinds
  (`loop`, `payoff`, `resource`, `outcome`); a variant's label set is the
  sorted union over its features. Unknown feature IDs are retained with
  their original display names as `unclassifiedFeatures`.
- **Outcomes are not mechanisms.** The draft's example
  `"Infinite Mana" → (L-MANA, P-MANA)` is superseded: `Infinite Mana`
  (feature 12 in the repo's synthetic convention) maps to the outcome
  `O-INFINITE-MANA` and the resource `R-MANA` only. An outcome/resource
  label never proves a mechanism, a payoff, legality or review — the loop
  label attaches only through the binder's separately validated roles.
- **Versioned and explicit.** Every classification output stamps
  `taxonomyVersion`; the table change from the draft bumped the shared
  `GAUNTLET_PILOT_TAXONOMY_VERSION` from `pilot-taxonomy-draft-v1` to
  `pilot-taxonomy-classifier-v2`, so readiness reviews recorded under the
  draft are stale rather than silently reused. Extending the table is a
  reviewed change; nothing is downloaded to extend it, and the shipped
  seed covers the repo's documented synthetic feature IDs only.

The classifier is exposed through the read-only `gauntlet proposals`
surface together with the binding family below.

## 4. From classification to a pilot line

```
deck revision ──▶ matchComboRecipes (local dataset)
              ──▶ classify (featureId table) ──▶ (L, P, X)
              ──▶ bind: required cards present? zones? templates?
              ──▶ handler exists for L and payoff P? ──▶ fixture pass?
              ──▶ eligible for custom arm (generated recipe row)
              └─ any check fails ──▶ reported, not piloted
```

A deck may hold a combo that is real but pilot-ineligible. That is a
finding, not a failure — the report distinguishes _no combo_,
_combo, unclassified_, _combo, no handler_, _combo, no payoff
binding_, and _combo, fixture pending_.

## 5. Binding model

A binding is a concrete instantiation of `(L, P)` against one deck
revision:

- **Required pieces:** oracle IDs + zone (`commander` / `mainboard`).
  Sideboard-only pieces never bind (Bumble Hug Ballista case).
- **Template slots:** predicates over the catalog, e.g. “any legal
  persist creature”, “any mana outlet”, “any opponent-targeting
  drainer”. Bound only when the deck contains exactly one legal
  candidate, or when external verification names it. Otherwise
  `X-REVIEW`.
- **Restricted mana:** slots payable only by restricted sources
  (Food Chain, Delighted Halfling) cannot fill generic costs. Binding
  must record the mana source class.
- **Payoff binding is required:** `P-MANA` alone never generates a
  recipe. The payoff card must be present and itself bindable
  (cast vs. charge, e.g. Ballista in Bumble Hug Control vs. Bumble Hug).

## 6. Evidence gate

Each `(L, P)` handler family ships fixture(s) in
`fixtures/synthetic/forge-pilot/`. A generated binding must pass its
family fixture on the pinned Forge build before it may appear in a
custom-arm recipe file. The recipe row keeps its origin
(`spellbook:<id>` / `local:<id>`) and the family fixture digest, so a
screen result is traceable to the exact evidence that admitted it.

### 5.1 Implemented binding family (`mana-loop-counter-damage`)

The first allowlisted family is implemented
(`packages/analysis/src/comboBinding.ts`, definition in
`packages/contracts/src/gauntletBinding.ts`) and exposed read-only via
`gauntlet proposals`:

- **One representation, two supported combinations.** The family's role
  schema mirrors the existing strict TSV `ManaLoopRecipe` rows
  (`producer`, `untapper`, `payoff`, ≤4 optional `supports`) consumed by
  the existing Java `CounterDamagePayoff`; no Java is generated and there
  is no universal graph interpreter. The two supported combinations are
  Basalt Monolith (producer + self-untapper) with Kinnan, Bonder Prodigy
  (support) into Walking Ballista, and Faeburrow Elder (producer) with
  Freed from the Real (aura untapper) into Walking Ballista.
- **Reviewed role registry.** Only Oracle-ID-resolved deck pieces whose
  canonical names are in the registry may fill a role; role facts come
  from the pinned engine's own card data ({C}-only Basalt production, the
  `{3}` self-untap, Freed's `{U}` activation, Elder's
  colors-among-controlled-permanents production, Ballista's generic-only
  funding).
- **Legal placement.** Engine roles must be mainboard permanents; supports
  may also sit in the command zone. Quantities must cover the variant's
  requirement and the registry floor.
- **Funding.** The bound loop must be able to pay its own activations and
  the payoff's cost class; Elder-funded colored untaps are recorded as
  board-dependent rather than asserted.
- **Inspectable proposals only.** Output is always
  `status: 'proposed'`, `executable: false`, `reviewed: false`; proposals
  carry identity, roles/zones/quantities/resources, prerequisites verbatim
  and the real fixture references for their shape (or an explicit
  `pending` evidence state). They never write an admitted recipe, never
  change review, and never start a game.

Named rejection/review reasons: `ambiguous-template` and
`unverified-prerequisite` (explicit review); `wrong-zone`,
`disallowed-commander-zone`, `violated-commander-requirement`,
`missing-engine`, `missing-payoff`, `missing-support`, `missing-piece`,
`insufficient-quantity`, `restricted-mana-unfundable`,
`unresolved-identity`, `unallowlisted-piece`, `unallowlisted-family`,
`conflicting-binding`, `unsupported-handler-shape` (rejection);
`not-in-family` for candidates with no registry overlap.

## 7. Known gaps (from the alternate-line review)

These are taxonomy/binding work, not new handlers, unless marked:

| Gap                                 | Class                               | Action                                          |
| ----------------------------------- | ----------------------------------- | ----------------------------------------------- |
| Blood Artist drains (6 occurrences) | `L-SAC` × `P-DRAIN`                 | Opponent-only target handling in binding        |
| Grave Venerations (3)               | `L-GRAVE` × `P-DRAIN`               | Register family variant + fixture               |
| Obelisk Spider (2)                  | `L-ETB` × `P-DRAIN`                 | Counter-placement drain, distinct evidence path |
| Gorma persist templates (8 outlets) | `L-PERSIST` × `P-MILL`/`P-DAMAGE`   | Bind Putrid Goblin or legal persist creature    |
| Tayam persist + recursion (10)      | `L-PERSIST` × payoff-bound          | Lesser Masticore / Kitchen Finks bindings       |
| Food Chain conversions              | `L-MANA` × `P-TURNS` (Bumbleflower) | Restricted-mana binding; not Ballista           |
| Magda vehicle/crew templates        | `L-UNIQUE`                          | Crew binding predicates                         |
| Knuckles 30-artifact upkeep win     | `L-UPKEEP` × `P-TURNS`              | Artifact-count gate in binding                  |
| Toph earthbend templates            | `L-ETB` × `P-TOKENS`                | Eclectic Earthbender binding                    |

## 8. Measured coverage (first cut, dataset `combos:spellbook:0f99ee730ec09b3f`)

A first-cut mapping of the top 45 `featureId`s by frequency (covering
the bulk of the 1,107 distinct feature names) against all 133,864
local variants:

| Metric                             | Variants | Share |
| ---------------------------------- | -------: | ----: |
| ≥1 mapped feature (loop or payoff) |  127,597 | 95.3% |
| ≥1 loop feature                    |  118,573 | 88.6% |
| ≥1 payoff feature                  |  100,203 | 74.9% |
| Both loop and payoff               |   91,179 | 68.1% |

Interpretation, in order of importance:

- **Classification is not the bottleneck.** The long tail (1,062
  unmapped feature names) matters little; the top 45 carry the
  dataset. Extending the table to ~100 features should exceed
  98% any-mapped coverage.
- **Handler coverage is the bottleneck.** Mapped loops without a
  handler today include `L-MILL`, magecraft, scry/surveil, and most
  counter loops. Those variants classify cleanly but stay `X-NO`
  until a family is written — the taxonomy makes that gap visible
  instead of hiding it in per-deck bundles.
- **Loop+payoff in one variant is only 68.1%.** The remaining
  ~27 points are loops whose payoff is a separate card the deck
  must contain (e.g. infinite ETB + Ballista). That is precisely
  the payoff-binding step in §5, and the reason classification
  alone never generates a recipe.

## 9. Versioning

- `TAXONOMY_VERSION` (`GAUNTLET_PILOT_TAXONOMY_VERSION` in
  `packages/contracts/src/version.ts`) lives with the classification
  table. Changing a feature mapping or adding a loop/payoff class bumps
  it; generated classifications and proposals record the version they
  were produced under. The implemented table moved the version from
  `pilot-taxonomy-draft-v1` (pre-code draft, retained above as history)
  to `pilot-taxonomy-classifier-v2`; reviews recorded under the draft
  become stale rather than silently reused.
- Handler changes are separate: a family handler bump invalidates
  only that family's evidence, not the whole taxonomy. The binding
  family additionally records its own allowlist version
  (`GAUNTLET_BINDING_FAMILY_ALLOWLIST_VERSION`) for role-registry
  changes.
- Historical screen results are never reclassified silently; they
  stay bound to the taxonomy version that produced them.
