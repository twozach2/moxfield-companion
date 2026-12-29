import type { Command } from 'commander';
import { computeGauntletDiagnostics } from '@moxfield-companion/analysis';
import {
  gauntletDiagnosticsReportSchema,
  type GauntletDiagnosticsReport,
} from '@moxfield-companion/contracts';
import { incompleteData, invalidInput, notFound } from '@moxfield-companion/domain';
import {
  asExecutor,
  closeDatabase,
  effectiveCollectionMode,
  getExperiment,
  iterateExperimentDiagnosticSlots,
  openDatabaseReadOnly,
} from '@moxfield-companion/storage';
import { resolveDeckRow } from '@moxfield-companion/sync';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';
import { verifiedExperimentPlan } from './gauntletCoverage.js';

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
    `Gauntlet diagnostics — experiment ${report.experimentId} · ${report.pilotProfile} (${report.collectionMode})`,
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
  for (const warning of report.warnings) lines.push(`  NOTE: ${warning}`);
  return lines.join('\n');
}

export function registerGauntletDiagnostics(program: Command, gauntlet: Command): void {
  gauntlet
    .command('diagnostics')
    .description('Summarize recorded pilot activity in an experiment without running games')
    .requiredOption('--experiment <id>', 'experiment ID')
    .option('--deck <id>', 'require the experiment to belong to this deck')
    .option('--json', 'machine-readable report on stdout', false)
    .action((opts: { experiment: string; deck?: string; json: boolean }) =>
      runCommand(() => {
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          const report = handle.db.transaction((tx) => {
            const db = asExecutor(tx);
            const experiment = getExperiment(db, opts.experiment);
            if (experiment === undefined)
              throw notFound(`experiment not found: ${opts.experiment}`);
            if (opts.deck !== undefined) {
              const deck = resolveDeckRow({ db, sqlite: handle.sqlite }, opts.deck);
              if (deck === undefined) throw notFound(`deck not found: ${opts.deck}`);
              if (deck.id !== experiment.focalDeckId) {
                throw invalidInput(
                  `experiment ${experiment.id} does not belong to deck ${opts.deck}`,
                );
              }
            }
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
              schemaVersion: 1,
              command: 'gauntlet-diagnostics',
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
