import type { Command } from 'commander';
import { computeGauntletComparison } from '@moxfield-companion/analysis';
import type {
  GauntletCompareReport,
  GauntletComparisonCoverage,
} from '@moxfield-companion/contracts';
import { incompleteData, invalidInput, notFound } from '@moxfield-companion/domain';
import {
  asExecutor,
  closeDatabase,
  getBenchmarkPack,
  getExperiment,
  listBenchmarkScenarios,
  listExperimentComparisonSlots,
  openDatabaseReadOnly,
} from '@moxfield-companion/storage';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';

function percentage(rate: number | null): string {
  return rate === null ? 'n/a' : `${(100 * rate).toFixed(1)}%`;
}

function describeCoverage(c: GauntletComparisonCoverage): string {
  const { lower, upper } = c.missingOutcomeBounds;
  return (
    `${c.wins}/${c.naturalCompletions} wins (${percentage(c.observedWinRate)}); ` +
    `${c.naturalCompletions}/${c.planned} natural, ${c.losses} losses, ${c.draws} draws, ` +
    `${c.timeouts} timeouts, ${c.errors} errors, ${c.failed} failed, ` +
    `${c.pending} pending, ${c.leased} leased, ${c.missing} missing; ` +
    `missing-outcome bounds ${percentage(lower)}–${percentage(upper)}`
  );
}

function formatComparison(report: GauntletCompareReport): string {
  const lines = [
    `Gauntlet comparison: ${report.packId} (${report.packDigest}), ${report.gamesPerScenario} slots/scenario`,
    `Deck ${report.focalDeckId}, revision ${report.focalRevisionId} (${report.focalFunctionalHash})`,
    `Engine ${report.engineBuild}, adapter ${report.adapterVersion}, ${report.seatPolicy}`,
  ];
  for (const [label, arm] of [
    ['Baseline', report.baseline],
    ['Candidate', report.candidate],
  ] as const) {
    lines.push(`${label} (${arm.experimentId}) ${arm.pilotProfile}/${arm.pilotMc}:`);
    lines.push(`  ${describeCoverage(arm.coverage)}`);
    for (const scenario of arm.scenarios) {
      lines.push(`  ${scenario.slug}: ${describeCoverage(scenario.coverage)}`);
      lines.push(
        `    Natural completions by seat: ${scenario.seats.map(({ coverage }) => `${coverage.naturalCompletions}/${coverage.planned}`).join(', ')}`,
      );
    }
  }
  const delta = report.observedWinRateDelta;
  lines.push(
    `Observed difference (candidate minus baseline): ${delta === null ? 'n/a' : `${delta > 0 ? '+' : ''}${(100 * delta).toFixed(1)} pp`}`,
  );
  if (report.conditionalOnCompletion) {
    lines.push(
      'Observed rates are conditional on natural completion; incomplete coverage can change the mix of scenarios and seats.',
    );
  }
  lines.push('Descriptive comparison only. Missing-outcome bounds are not confidence intervals.');
  return lines.join('\n');
}

export function registerGauntletCompare(program: Command, gauntlet: Command): void {
  gauntlet
    .command('compare')
    .description('Compare focal results from two experiments over the same planned allocation')
    .argument('<baseline>', 'baseline experiment ID')
    .argument('<candidate>', 'candidate experiment ID')
    .requiredOption('--games <n>', 'common slots per scenario, a positive multiple of 24')
    .option('--json', 'machine-readable report on stdout', false)
    .action((baselineId: string, candidateId: string, opts: { games: string; json: boolean }) =>
      runCommand(() => {
        const gamesPerScenario = Number(opts.games);
        if (
          !/^[0-9]+$/.test(opts.games) ||
          !Number.isSafeInteger(gamesPerScenario) ||
          gamesPerScenario < 24 ||
          gamesPerScenario % 24 !== 0
        ) {
          throw invalidInput('--games must be a positive multiple of 24 per scenario');
        }
        const config = loadConfig(program.opts<{ db?: string }>().db);
        // Genuine read-only open: no directory/file creation, no journal
        // change, no migration, no classification backfill. A missing or
        // prior-schema archive fails usefully instead of being created.
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          const report = handle.db.transaction((tx) => {
            // Both arms see the same snapshot even while a worker records results.
            const db = asExecutor(tx);
            const baseline = getExperiment(db, baselineId);
            const candidate = getExperiment(db, candidateId);
            if (baseline === undefined) throw notFound(`experiment not found: ${baselineId}`);
            if (candidate === undefined) throw notFound(`experiment not found: ${candidateId}`);
            for (const experiment of [baseline, candidate]) {
              const pack = getBenchmarkPack(db, experiment.packId);
              if (
                pack?.digest !== experiment.packDigest ||
                pack.seatPolicy !== experiment.seatPolicy
              ) {
                throw incompleteData(`registered pack does not match experiment ${experiment.id}`);
              }
            }
            return computeGauntletComparison({
              gamesPerScenario,
              scenarios: listBenchmarkScenarios(db, baseline.packId),
              baseline: {
                experiment: baseline,
                slots: listExperimentComparisonSlots(db, baseline.id, gamesPerScenario),
              },
              candidate: {
                experiment: candidate,
                slots: listExperimentComparisonSlots(db, candidate.id, gamesPerScenario),
              },
            });
          });
          if (opts.json) printJson(report);
          else print(formatComparison(report));
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}
