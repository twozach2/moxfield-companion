# Gauntlet mission handoff

The local qualification release is `fab6254` on `gauntlet/forge-12.28`, based on `2cea481` (the release following mission PR #21). The Forge pin, reviewed December ruleset, and Ballista cost fix are local checkpoints, not a published release. Live deck snapshots, review artifacts, ledgers, and game logs stay in the private scratch archive.

## What was verified

| Workstream                                             | Status                                        | Evidence                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M00–M01: baseline and accounting                       | Verified                                      | PR #21 separated focal errors, losses, and censoring and reconciled report coverage against synthetic ledger fixtures.                                                                                                                                             |
| M02: Forge gate                                        | Verified on the release checkpoint            | Default 285/285, stock-first 16/16, recast 64/64 on Forge 2.0.17-SNAPSHOT-12.28, with network access denied.                                                                                                                                                       |
| M03–M04: readiness and binding                         | MVP verified                                  | One exact combo-oriented revision passed qualified custom admission; a board-development revision passed stock review on the preceding launcher. The first binding proposer stays read-only and unreviewed. A launcher change invalidates prior runtime approvals. |
| M05: payoff regression                                 | Verified in fixtures and one qualified screen | The frozen launcher reproduced three cost refusals in reconstructed positions. The corrected launcher priced fixed generic surcharges outside X, ignored a noncreature-only tax for a creature, and retained a negative control for unsupported modifiers.         |
| M06–M10: diagnostics, performance, comparison, and CLI | Partial                                       | Read-only diagnostics, evidence, readiness, preview, and strict same-revision pilot A/B are available. Separate revision A/B and throughput improvements remain.                                                                                                   |
| M11–M12: desktop and match tracking                    | Deferred                                      | The [desktop plan](../DESKTOP-PLAN.md) is not a shipped workflow.                                                                                                                                                                                                  |

The qualified screen used 48 fresh slots per arm, one frozen pod, balanced seats, and independent shuffles. Both arms cleared 95% natural completion. Stock completed 47 games with one win and one watchdog timeout (129.4 natural finishes/hour); custom completed 48 with four wins and no timeouts (132.1/hour). The custom arm recorded nine verified Ballista lethals across five games; four were wins, two with three lethal resolutions apiece. The preceding qualified custom screen had no verified Ballista lethals. These runs show that the corrected pilot executed the payoff in shuffled play, not a reliable win-rate gain. Stock does not collect custom-plan milestones. The draft-ruleset collection run is a different evidence partition.

## Reproduction

Use the pinned install, Node 26, JDK 21, the reviewed ruleset, and an isolated scratch archive. Save each result artifact rather than reusing a prior review's fingerprints.

```sh
export FORGE_HOME=/path/to/pinned/forge
export OUT=/absolute/path/to/private-scratch
mkdir -p "$OUT"
sh scripts/test-forge-pilot.sh --build-launcher "$OUT/launcher.jar"
FORGE_PILOT_RESULTS="$OUT/fixtures-default.json" sh scripts/test-forge-pilot.sh
FORGE_PILOT_RESULTS="$OUT/fixtures-stock-first.json" sh scripts/test-forge-pilot.sh --fixtures stock-first
FORGE_PILOT_RESULTS="$OUT/fixtures-recast.json" sh scripts/test-forge-pilot.sh --fixtures recast
```

The release engine build stamp was `2026-12-28 18:15:08`. The engine jar SHA-256 began `c449390080e4`, resources `71bda8e51d39`, launcher `43401ece9019`, fixture tree `0dc996384cd5`, and the custom recipe file `58118c989a25`. The suite receipts preserve the full identities.

Use the [qualified focal workflow](gauntlet-pilot-evaluation.md#run-a-focal-only-worker-experiment) and [CLI reference](cli-reference.md) with the actual private archive, pack, and exact review. Set `GAUNTLET_READINESS_EVIDENCE` to the new default suite receipt. For this screen the settings were `GAUNTLET_TIME_LIMIT_PER_GAME_MS=300000`, `FORGE_MEMORY_MB=2048`, `FORGE_ACTIVE_PROCESSORS=2`, two workers per arm, and one slot per JVM. Preview both arms in `qualified` mode, enqueue only admitted arms with `--games 48`, then compare their experiment IDs with `gauntlet compare --games 48`. Do not reuse the previous experiment IDs or bypass admission.

Local verification also ran `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm docs:check`, and `git diff --check`. The TypeScript suite passed 679 tests with one skip and two watchdog-default assertions failing under an inherited 300000 ms override. All 37 preview tests passed when rerun with the documented 120000 ms default. The release gates did not run against production data.

## Read-only diagnostics

```sh
pnpm companion --db "$SCRATCH_DB" gauntlet diagnostics --experiment "$EXPERIMENT_ID" --json
```

The report reconciles retained plan telemetry with the verified allocation. Natural completions and watchdog observations have separate counts; stock has no custom-plan telemetry. Funding checks, rejections, and verified milestones count games with a retained observation, not repeated events or proven causes. The command needs neither Forge nor a collection gate and writes nothing to the ledger. It cannot reconstruct missing events or first-milestone turns from bounded traces.

On the saved qualification screen, diagnostics reconciled all 48 custom completions, including five games with verified Ballista payoffs and four focal wins among them. Stock reconciled 47 natural completions and one watchdog; none had custom-plan telemetry. No games were rerun.

## Next validation

- Use held-out pods to test how often supported lines finish. Preserve public decision snapshots for missed choices; aggregate traces are not full replays.
- Profile focal jobs before scaling concurrency. Treat the output capture limit as a risk to validate, not an observed cause of timeouts.
- Keep reference runs separate from future per-seat competitive runs, and pilot A/B separate from deck-revision A/B.
