# ADR-0010: AI Pilot Eras for the Gauntlet

Date: 2026-12-21

## Status

Accepted (extends [ADR-0008](./0008-gauntlet-simulation-on-pinned-forge.md)
and [ADR-0009](./0009-durable-gauntlet-experiment-worker.md)).

## Context

The full-collection drain (~41k resolved games) measured each deck playing
with Forge's default AI pilot in every seat. `docs/AI.md` in the pinned
build admits the AI is "pretty bad for most combo decks", and the bottom
cluster of the win-rate table (Thrasios/Silas ~3.9%, Tameshi ~6.7%,
Toph ~7.7%) is dominated by combo decks. That pattern motivates testing
pilot skill; the win rates alone do not establish why those decks lost.
The smoke tests also surfaced
that the pinned engine ships stronger built-in options: six AI profiles in
`res/ai/` (`-a <profile>` per seat, e.g. `Hardest`) and a flat
Monte-Carlo search refinement (`-mc on|max`).

Three facts frame the decision:

1. Forge's pilot is a deliberately fixed generic opponent, not a
   configurable agent; sim numbers measure deck×pilot pairs, not
   human-table ceilings. That limitation is acceptable — but it must be
   **explicit in the evidence** rather than baked invisibly into a number.
2. The engine CLI already exposes stronger play knobs; no engine rebuild
   is required to use them.
3. Mixing results from differently-piloted runs inside one experiment
   would silently corrupt win rates (a slot ledger that straddles eras is
   uninterpretable).

## Decision

**Evidence eras are first-class.** Every simulation batch records _how the
games were piloted_, era changes are explicit configuration changes, and
the slot ledger refuses to mix eras.

1. **Two new configuration knobs** in `apps/cli/src/config.ts`:
   `FORGE_AI_PROFILE` (one of the six profile names shipped in
   `res/ai/` — Cautious, Default, Experimental, Hard, Hardest, Reckless;
   unset means the engine default) and `FORGE_AI_MC` (`off` (unset) |
   `on` | `max`). Both validate fail-closed: an unknown name is a startup
   error, never a silent fallback.

2. **The experiment key binds the pilot** (key v2 addition):
   `pilotProfile` (`'default'` when unset) and `pilotMonteCarlo`
   (`'off'` when unset) are key inputs, and both land in the config
   digest. Different pilot settings therefore cannot extend or drain each
   other's experiments; they are different experiments by construction.

3. **The slot ledger is era-partitioned** (migration
   `0008_mute_gravity.sql`): `gauntlet_experiments` gains
   `pilot_profile` / `pilot_mc` columns, and `claimNextBatch` only claims
   experiments whose era matches the claiming worker's own pilot
   configuration. A Hardest-era worker cannot touch default-era slots by
   accident, and vice versa. `countPilotMismatchedExperiments` surfaces a
   warning in the worker report when idle mismatch exists.

4. **The adapter builds the flags deterministically**: a pure
   `buildSimArgs(request, pilot?)` appends `-a <profile>` once per seat
   (deck order) and `-mc <level>` only when configured. The default pilot
   configuration appends nothing — byte-identical arguments to the
   pre-era behavior. This preserves the settings, not deterministic game
   replay: the pinned build did not reproduce games given the same seed.
   Profile names must be single alphabetic words (the profile file names
   in `res/ai/`).

## Consequences

- Win rates become (deck × pilot) observations. Cross-era comparisons are
  the explicit tool for measuring what the pilot is worth: enqueueing the
  same packs under `FORGE_AI_PROFILE=Hardest` creates a separate
  experiment, and the two eras' win rates can be compared deck by deck.
- Engine cost is era-dependent (smoke measurements on the 4-deck
  smoke set: default ≈ 15 s/game, `-a Hardest` ≈ 40 s/game,
  `-mc max` ≈ 123 s/game; combinations multiply). Era choice is an
  explicit allocation decision, not a free lunch.
- The parked default-era drain tail (~3.4k slots) remains resumable: a
  worker started without pilot knobs claims exactly that era.
- The focal-only Forge launcher uses a new experiment-key version (v3)
  that pins the exact deck and revision. It stores the common runtime
  fingerprint in `adapterVersion` and a reserved `focal:` arm and recipe
  identifier in `pilotProfile`. Claims match both fields, so even a
  stock worker from before focal support cannot claim these slots.
  Neither stock v2 keys nor historical evidence need migration.
- The [pilot evaluation protocol](../gauntlet-pilot-evaluation.md) separates
  all-seat era comparisons from focal-only pilot validation.
