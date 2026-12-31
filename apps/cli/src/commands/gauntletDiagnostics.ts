import type { Command } from 'commander';
import { computeGauntletDiagnostics, diagnoseDeckBuilding } from '@moxfield-companion/analysis';
import {
  gauntletDiagnosticsReportSchema,
  GAUNTLET_DIAGNOSTICS_REPORT_VERSION,
  type GauntletDiagnosticsReport,
} from '@moxfield-companion/contracts';
import { incompleteData } from '@moxfield-companion/domain';
import {
  asExecutor,
  closeDatabase,
  effectiveCollectionMode,
  iterateExperimentDiagnosticSlots,
  openDatabaseReadOnly,
} from '@moxfield-companion/storage';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';
import { verifiedExperimentPlan } from './gauntletCoverage.js';
import {
  addExperimentSelectorOptions,
  resolveExperimentSelection,
  type ExperimentSelectors,
} from './gauntletExperimentSelector.js';

function pilotArm(profile: string): 'custom' | 'stock' | 'default' {
  if (profile === 'focal:stock') return 'stock';
  if (profile.startsWith('focal:custom:')) return 'custom';
  return 'default';
}

function formatDiagnostics(report: GauntletDiagnosticsReport): string {
  const { natural, watchdog, otherTimeouts, policies, plans } = report.observations;
  const { planned, pending, leased, failed, absentRows, errors, wins, losses, draws } =
    report.coverage.totals;
  const lines = [
    `Reference diagnostics — experiment ${report.experimentId} · ${report.pilotProfile} (${report.collectionMode})`,
    `  Revision: ${report.revisionId ?? 'unknown'} · pack: ${report.packId}`,
    `  ${planned} planned · ${pending} pending · ${leased} leased · ${failed} failed · ${absentRows} absent · ${errors} recorded errors`,
    `  Natural: ${natural.games} games (${wins} wins, ${losses} losses, ${draws} draws) · ${natural.withTelemetry} with telemetry · ${natural.unknown} unknown (${natural.invalid} invalid)`,
    `  Watchdog: ${watchdog.games} games · ${watchdog.withTelemetry} with telemetry · ${watchdog.unknown} unknown (${watchdog.invalid} invalid) · ${otherTimeouts} other timeouts`,
  ];
  if (policies.length > 0) lines.push(`  Observed policies: ${policies.join(', ')}`);
  for (const plan of plans) {
    lines.push(
      `  ${plan.planId}: natural ${plan.natural.gamesWithDecision}/${plan.natural.eligibleGames} eligible games with a decision · watchdog ${plan.watchdog.observedPlanGames} games with plan observations`,
    );
    for (const milestone of plan.natural.milestones) {
      lines.push(
        `    natural milestone ${milestone.kind} (${milestone.card}): games ${milestone.games}, focal wins ${milestone.naturalWins}`,
      );
    }
    for (const milestone of plan.watchdog.milestones) {
      lines.push(
        `    watchdog milestone ${milestone.kind} (${milestone.card}): games ${milestone.games}`,
      );
    }
    for (const cohort of ['natural', 'watchdog'] as const) {
      for (const check of plan[cohort].setup) {
        const card = check.card === null ? '' : ` (${check.card})`;
        lines.push(
          `    ${cohort} setup ${check.stage}/${check.status}${card}: games ${check.games}`,
        );
      }
      for (const rejection of plan[cohort].recastRejections) {
        lines.push(
          `    ${cohort} observed recast rejection ${rejection.kind} (${rejection.card}): games ${rejection.games}`,
        );
      }
    }
  }
  if (report.actions.length > 0)
    lines.push('  Deck-building checks (hypotheses; replay before editing):');
  for (const action of report.actions) {
    const card = action.card === null ? '' : ` (${action.card})`;
    lines.push(
      `    ${action.planId}: ${action.code}${card} · observed in ${action.naturalGames} natural and ${action.watchdogGames} watchdog games`,
      `      ${action.nextCheck}`,
    );
  }
  for (const warning of report.warnings) lines.push(`  NOTE: ${warning}`);
  return lines.join('\n');
}

export function registerGauntletDiagnostics(program: Command, gauntlet: Command): void {
  addExperimentSelectorOptions(
    gauntlet
      .command('diagnostics')
      .description('Summarize recorded pilot activity in an experiment without running games')
      .option('--experiment <id>', 'experiment ID (optional when selecting with --deck)'),
  )
    .option('--json', 'machine-readable report on stdout', false)
    .action((opts: ExperimentSelectors & { experiment?: string; json: boolean }) =>
      runCommand(() => {
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          const report = handle.db.transaction((tx) => {
            const db = asExecutor(tx);
            const experiment = resolveExperimentSelection({ ...handle, db }, opts.experiment, opts);
            const { coverage, unknownReason } = verifiedExperimentPlan(db, experiment);
            if (coverage === null) {
              throw incompleteData(`planned allocation unknown: ${unknownReason ?? 'unverified'}`);
            }
            const arm = pilotArm(experiment.pilotProfile);
            const observations = computeGauntletDiagnostics(
              iterateExperimentDiagnosticSlots(
                db,
                experiment.id,
                experiment.targetGamesPerArchetype,
              ),
              arm,
            );
            if (
              coverage.totals.naturalCompletions !== observations.natural.games ||
              coverage.totals.timeouts !== observations.watchdog.games + observations.otherTimeouts
            ) {
              throw incompleteData(
                'recorded diagnostics cohorts do not match verified slot coverage',
              );
            }
            return gauntletDiagnosticsReportSchema.parse({
              schemaVersion: GAUNTLET_DIAGNOSTICS_REPORT_VERSION,
              command: 'gauntlet-diagnostics',
              league: 'reference',
              ok: true,
              experimentId: experiment.id,
              deckId: experiment.focalDeckId,
              revisionId: experiment.focalRevisionId,
              functionalHash: experiment.focalFunctionalHash,
              packId: experiment.packId,
              packDigest: experiment.packDigest,
              engineBuild: experiment.engineBuild,
              adapterVersion: experiment.adapterVersion,
              pilotProfile: experiment.pilotProfile,
              arm,
              pilotMc: experiment.pilotMc,
              seatPolicy: experiment.seatPolicy,
              collectionMode: effectiveCollectionMode(experiment.collectionMode),
              timeLimitPerGameMs: experiment.timeLimitPerGameMs,
              coverage,
              observations,
              actions: diagnoseDeckBuilding(observations),
              warnings: [
                'Watchdog snapshots are partial: absence never proves no action or plan eligibility.',
                'Setup and rejection checks are bounded observations, not exhaustive; associations with outcomes are not causes.',
              ],
            });
          });
          if (opts.json) printJson(report);
          else print(formatDiagnostics(report));
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}
