import type { Command } from 'commander';
import {
  computeGauntletComparison,
  computeGauntletRevisionComparison,
} from '@moxfield-companion/analysis';
import {
  gauntletScenarioManifestSchema,
  type GauntletCompareReport,
  type GauntletComparisonCoverage,
  type GauntletRevisionCompareReport,
} from '@moxfield-companion/contracts';
import { incompleteData, invalidInput } from '@moxfield-companion/domain';
import {
  asExecutor,
  closeDatabase,
  getBenchmarkPack,
  getRevision,
  getRevisionCards,
  listBenchmarkScenarios,
  listExperimentComparisonSlots,
  openDatabaseReadOnly,
  type BenchmarkScenarioRow,
  type DatabaseHandle,
  type DbExecutor,
  type GauntletExperimentRow,
} from '@moxfield-companion/storage';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';
import { rowToSlot } from '../revisionSlots.js';
import {
  addExperimentScopeOptions,
  hasExperimentFilters,
  resolveExperimentSelection,
  type ExperimentSelectors,
} from './gauntletExperimentSelector.js';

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

function formatComparison(report: GauntletCompareReport | GauntletRevisionCompareReport): string {
  const isRevision = report.command === 'gauntlet-compare-revisions';
  const lines = [
    `Reference ${isRevision ? 'revision ' : 'pilot '}comparison: ${report.packId} (${report.packDigest}), ${report.gamesPerScenario} slots/scenario`,
    isRevision
      ? `Deck ${report.focalDeckId} (${report.collectionMode})`
      : `Deck ${report.focalDeckId}, revision ${report.focalRevisionId} (${report.focalFunctionalHash})`,
    `Engine ${report.engineBuild}, adapter ${report.adapterVersion}, ${report.seatPolicy}`,
  ];
  if (isRevision) {
    if (report.recipesDigest !== null) lines.push(`Recipes ${report.recipesDigest}`);
    lines.push('Functional changes (only commanders and mainboard play in Forge):');
    for (const card of report.functional.added) {
      lines.push(`  + ${card.quantity}x ${card.rawName} (${card.board})`);
    }
    for (const card of report.functional.removed) {
      lines.push(`  - ${card.quantity}x ${card.rawName} (${card.board})`);
    }
    for (const card of report.functional.quantityChanged) {
      lines.push(`  ${card.rawName} (${card.board}): ${card.before} → ${card.after}`);
    }
  }
  for (const [label, arm] of [
    ['Baseline', report.baseline],
    ['Candidate', report.candidate],
  ] as const) {
    lines.push(`${label} (${arm.experimentId}) ${arm.pilotProfile}/${arm.pilotMc}:`);
    if ('focalRevisionId' in arm) {
      lines.push(`  Revision ${arm.focalRevisionId} (${arm.focalFunctionalHash})`);
    }
    lines.push(`  ${describeCoverage(arm.coverage)}`);
    for (const scenario of arm.scenarios) {
      lines.push(`  ${scenario.slug}: ${describeCoverage(scenario.coverage)}`);
      if (isRevision) {
        for (const { focalSeat, coverage } of scenario.seats) {
          lines.push(`    Seat ${focalSeat}: ${describeCoverage(coverage)}`);
        }
      } else {
        lines.push(
          `    Natural completions by seat: ${scenario.seats.map(({ coverage }) => `${coverage.naturalCompletions}/${coverage.planned}`).join(', ')}`,
        );
      }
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
  if (
    isRevision &&
    (!report.baseline.clearsNaturalCoverageGate || !report.candidate.clearsNaturalCoverageGate)
  ) {
    lines.push(
      `Below the ${percentage(report.minimumNaturalCompletionRate)} natural-completion screen in at least one arm.`,
    );
  }
  lines.push('Descriptive comparison only. Missing-outcome bounds are not confidence intervals.');
  return lines.join('\n');
}

function archivedRevision(db: DbExecutor, experiment: GauntletExperimentRow) {
  const { id, focalRevisionId } = experiment;
  const revision = focalRevisionId === null ? undefined : getRevision(db, focalRevisionId);
  if (
    revision === undefined ||
    revision.deckId !== experiment.focalDeckId ||
    revision.functionalHash !== experiment.focalFunctionalHash
  ) {
    throw incompleteData(`archived focal snapshot does not match experiment ${id}`);
  }
  return { ...revision, cards: getRevisionCards(db, revision.id).map(rowToSlot) };
}

function pinnedScenario(db: DbExecutor, scenario: BenchmarkScenarioRow) {
  let raw: unknown;
  try {
    raw = JSON.parse(scenario.opponentsJson);
  } catch {
    throw incompleteData(`invalid opponent snapshot JSON in scenario ${scenario.slug}`);
  }
  const result = gauntletScenarioManifestSchema.shape.opponents.safeParse(raw);
  if (!result.success) {
    throw incompleteData(`scenario ${scenario.slug} does not pin three exact opponent revisions`);
  }
  for (const ref of result.data) {
    const revision = getRevision(db, ref.revisionId);
    if (revision?.deckId !== ref.deckId || revision.functionalHash !== ref.functionalHash) {
      throw incompleteData(
        `archived opponent snapshot does not match scenario ${scenario.slug}: ${ref.revisionId}`,
      );
    }
  }
  return { id: scenario.id, slug: scenario.slug, opponents: result.data };
}

type CompareKind = 'compare' | 'compare-revisions';
interface CompareOptions extends ExperimentSelectors {
  baselinePilot?: string;
  candidatePilot?: string;
  baselineRevision?: string;
  candidateRevision?: string;
  games: string;
  json: boolean;
}

function comparisonExperiments(
  handle: DatabaseHandle,
  kind: CompareKind,
  baselineId: string | undefined,
  candidateId: string | undefined,
  opts: CompareOptions,
): [GauntletExperimentRow, GauntletExperimentRow] {
  const { baselinePilot, candidatePilot, baselineRevision, candidateRevision } = opts;
  if (baselineId !== undefined || candidateId !== undefined) {
    if (baselineId === undefined || candidateId === undefined) {
      throw invalidInput('provide both experiment IDs or select both arms with --deck');
    }
    if (
      opts.deck !== undefined ||
      hasExperimentFilters(opts) ||
      [baselinePilot, candidatePilot, baselineRevision, candidateRevision].some(
        (value) => value !== undefined,
      )
    ) {
      throw invalidInput('use experiment IDs or deck selectors, not both');
    }
    return [
      resolveExperimentSelection(handle, baselineId, {}),
      resolveExperimentSelection(handle, candidateId, {}),
    ];
  }
  if (opts.deck === undefined) throw invalidInput('provide both experiment IDs or --deck');
  if (kind === 'compare') {
    if (baselinePilot === undefined || candidatePilot === undefined) {
      throw invalidInput('--deck requires --baseline-pilot and --candidate-pilot for compare');
    }
    return [
      resolveExperimentSelection(handle, undefined, { ...opts, pilot: baselinePilot }),
      resolveExperimentSelection(handle, undefined, { ...opts, pilot: candidatePilot }),
    ];
  }
  if (baselineRevision === undefined || candidateRevision === undefined) {
    throw invalidInput(
      '--deck requires --baseline-revision and --candidate-revision for compare-revisions',
    );
  }
  return [
    resolveExperimentSelection(handle, undefined, { ...opts, revision: baselineRevision }),
    resolveExperimentSelection(handle, undefined, { ...opts, revision: candidateRevision }),
  ];
}

export function registerGauntletCompare(program: Command, gauntlet: Command): void {
  for (const name of ['compare', 'compare-revisions'] as const) {
    const command = addExperimentScopeOptions(
      gauntlet
        .command(name)
        .description(
          name === 'compare'
            ? 'Compare focal results from two experiments over the same planned allocation'
            : 'Compare two exact revisions of one deck under the same frozen field and pilot, with a functional card diff',
        )
        .argument('[baseline]', 'baseline experiment ID (or select with --deck)')
        .argument('[candidate]', 'candidate experiment ID (or select with --deck)'),
    );
    if (name === 'compare') {
      command
        .option(
          '--revision <ref>',
          'require this revision for both arms (UUID, unique prefix, ordinal, or current)',
        )
        .option('--baseline-pilot <profile>', 'recorded baseline pilot profile, or stock/custom')
        .option('--candidate-pilot <profile>', 'recorded candidate pilot profile, or stock/custom');
    } else {
      command
        .option(
          '--pilot <profile>',
          'require this recorded pilot profile for both arms, or stock/custom',
        )
        .option(
          '--baseline-revision <ref>',
          'baseline revision UUID, unique prefix, ordinal, or current',
        )
        .option(
          '--candidate-revision <ref>',
          'candidate revision UUID, unique prefix, ordinal, or current',
        );
    }
    command
      .requiredOption('--games <n>', 'common slots per scenario, a positive multiple of 24')
      .option('--json', 'machine-readable report on stdout', false)
      .action(
        (baselineId: string | undefined, candidateId: string | undefined, opts: CompareOptions) =>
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
            const handle = openDatabaseReadOnly(config.databasePath);
            try {
              const report = handle.db.transaction((tx) => {
                // Both arms and their frozen snapshots use one read-only ledger view.
                const db = asExecutor(tx);
                const [a, b] = comparisonExperiments(
                  { ...handle, db },
                  name,
                  baselineId,
                  candidateId,
                  opts,
                );
                const pack = getBenchmarkPack(db, a.packId);
                for (const experiment of [a, b]) {
                  const registered =
                    experiment.packId === a.packId ? pack : getBenchmarkPack(db, experiment.packId);
                  if (
                    registered?.digest !== experiment.packDigest ||
                    registered.seatPolicy !== experiment.seatPolicy
                  ) {
                    throw incompleteData(
                      `registered pack does not match experiment ${experiment.id}`,
                    );
                  }
                }
                const scenarios = listBenchmarkScenarios(db, a.packId);
                const baseline = {
                  experiment: a,
                  slots: listExperimentComparisonSlots(db, a.id, gamesPerScenario),
                };
                const candidate = {
                  experiment: b,
                  slots: listExperimentComparisonSlots(db, b.id, gamesPerScenario),
                };
                if (name === 'compare') {
                  return computeGauntletComparison({
                    gamesPerScenario,
                    scenarios,
                    baseline,
                    candidate,
                  });
                }
                if (scenarios.length !== pack?.scenarioCount) {
                  throw incompleteData(`registered scenario count does not match pack ${a.packId}`);
                }
                return computeGauntletRevisionComparison({
                  gamesPerScenario,
                  scenarios: scenarios.map((scenario) => pinnedScenario(db, scenario)),
                  baseline: { ...baseline, revision: archivedRevision(db, a) },
                  candidate: { ...candidate, revision: archivedRevision(db, b) },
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
}
