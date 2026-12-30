import type { Command } from 'commander';
import {
  GAUNTLET_STATUS_LIST_REPORT_VERSION,
  gauntletQueueControlReportSchema,
  type GauntletStatusListReport,
} from '@moxfield-companion/contracts';
import {
  compareStrings,
  incompleteData,
  invalidInput,
  nextSeatCycleCount,
} from '@moxfield-companion/domain';
import {
  asExecutor,
  closeDatabase,
  effectiveCollectionMode,
  ensureExperimentSlots,
  getBenchmarkPack,
  listBenchmarkScenarios,
  listDecks,
  openDatabase,
  prioritizeExperiment,
  readExperimentQueue,
  setExperimentStatus,
  setExperimentTarget,
  type DatabaseHandle,
} from '@moxfield-companion/storage';
import { loadConfig } from '../config.js';
import { diagnostic, print, printJson, runCommand } from '../io.js';
import {
  addExperimentSelectorOptions,
  resolveExperimentSelection,
  type ExperimentSelectors,
} from './gauntletExperimentSelector.js';

const WINDOW_MINUTES = 60;
const metrics = [
  'total',
  'pending',
  'leased',
  'resolved',
  'failed',
  'censored',
  'errors',
  'resolvedLastHour',
  'activeRemaining',
] as const;

type Totals = Record<(typeof metrics)[number], number>;
type Accumulator = { totals: Totals; rate: number; unmeasured: number };

function accumulator(): Accumulator {
  return {
    totals: {
      total: 0,
      pending: 0,
      leased: 0,
      resolved: 0,
      failed: 0,
      censored: 0,
      errors: 0,
      resolvedLastHour: 0,
      activeRemaining: 0,
    },
    rate: 0,
    unmeasured: 0,
  };
}

export function estimateQueueHours(remaining: number, rate: number): number | null {
  return remaining > 0 && rate > 0 ? Math.round((remaining / rate) * 10) / 10 : null;
}

function accumulate(target: Accumulator, row: Totals): void {
  for (const key of metrics) target.totals[key] += row[key];
  if (row.activeRemaining > 0) {
    target.rate += row.resolvedLastHour;
    if (row.resolvedLastHour === 0) target.unmeasured++;
  }
}

function reportTotals({ totals, rate, unmeasured }: Accumulator) {
  return {
    ...totals,
    etaHours: unmeasured === 0 ? estimateQueueHours(totals.activeRemaining, rate) : null,
  };
}

export function printExperimentQueue(handle: DatabaseHandle, json: boolean): void {
  const report: GauntletStatusListReport = handle.db.transaction((tx) => {
    const db = asExecutor(tx);
    const rows = readExperimentQueue(db, new Date());
    const names = new Map(listDecks(db).map((deck) => [deck.id, deck.name]));
    const byDeck = new Map<string | null, Accumulator>();
    const queue = accumulator();
    const experiments = rows.map(({ id, collectionMode, ...row }) => {
      let deck = byDeck.get(row.deckId);
      if (deck === undefined) {
        deck = accumulator();
        byDeck.set(row.deckId, deck);
      }
      const activeRemaining = row.status === 'active' ? row.pending + row.leased : 0;
      const counts = { ...row, activeRemaining };
      accumulate(deck, counts);
      accumulate(queue, counts);
      return {
        ...counts,
        experimentId: id,
        deckName: names.get(row.deckId ?? '') ?? row.deckId,
        collectionMode: effectiveCollectionMode(collectionMode),
        etaHours: estimateQueueHours(activeRemaining, row.resolvedLastHour),
      };
    });
    return {
      schemaVersion: GAUNTLET_STATUS_LIST_REPORT_VERSION,
      command: 'gauntlet-status',
      league: 'reference',
      ok: true,
      throughputWindowMinutes: WINDOW_MINUTES,
      queue: reportTotals(queue),
      decks: [...byDeck]
        .map(([deckId, counts]) => ({
          deckId,
          deckName: names.get(deckId ?? '') ?? deckId,
          ...reportTotals(counts),
        }))
        .sort(
          (a, b) =>
            compareStrings(a.deckName ?? '', b.deckName ?? '') ||
            compareStrings(a.deckId ?? '', b.deckId ?? ''),
        ),
      experiments,
      warnings:
        queue.unmeasured > 0
          ? [
              'ETA unavailable where any active experiment with remaining work has no settlements in the trailing 60 minutes.',
            ]
          : [],
    };
  });
  if (json) {
    printJson(report);
    return;
  }
  const progress = (row: Totals & { etaHours: number | null }): string =>
    `${row.pending} pending · ${row.leased} leased · ${row.resolved} resolved (${row.censored} censored, ${row.errors} errors) · ${row.failed} failed` +
    ` · ${row.resolvedLastHour} resolved in trailing 60m · ${row.activeRemaining} active remaining` +
    (row.activeRemaining === 0
      ? ''
      : row.etaHours === null
        ? ' · ETA unknown'
        : ` · ETA ~${row.etaHours}h`);
  print(
    [
      `Reference queue: ${progress(report.queue)}`,
      ...(report.experiments.length === 0 ? ['  No recorded experiments.'] : []),
      ...report.decks.map((row) => `  ${row.deckName ?? 'Unknown focal deck'}: ${progress(row)}`),
      ...report.experiments.map(
        (row) =>
          `    ${row.experimentId} · ${row.deckName ?? 'Unknown deck'} [${row.status}; ${row.collectionMode}]` +
          ` · pack ${row.packId} · rev ${row.revisionId ?? 'unknown'} · ${row.pilotProfile}/${row.pilotMc} · ${progress(row)}`,
      ),
      ...report.warnings.map((warning) => `  NOTE: ${warning}`),
    ].join('\n'),
  );
}

const controls = {
  pause: 'Stop new claims for an experiment; active leases can settle',
  resume: 'Resume claiming work for a paused experiment without resetting retries',
  cancel: 'Permanently stop new claims; preserve slots, results, and active leases',
  prioritize: 'Bump an experiment so workers claim its slots first',
  extend: 'Grow the allocation in complete seat cycles without replacing existing slots',
} as const;

type Control = keyof typeof controls;
const statuses = { pause: 'paused', resume: 'active', cancel: 'canceled' } as const;

function extensionTarget(games: string | undefined): number {
  const requested = Number(games);
  if (
    games === undefined ||
    !/^\d+$/.test(games) ||
    requested <= 0 ||
    !Number.isSafeInteger(requested)
  ) {
    throw invalidInput('--games must be a positive safe integer');
  }
  const target = nextSeatCycleCount(requested);
  if (!Number.isSafeInteger(target))
    throw invalidInput('rounded --games exceeds the safe integer range');
  if (target !== requested) {
    diagnostic(
      `--games ${requested} rounded up to ${target} per scenario for complete 24-seat rotations`,
    );
  }
  return target;
}

function controlExperiment(
  handle: DatabaseHandle,
  action: Control,
  experimentId: string | undefined,
  opts: ExperimentSelectors & { games?: string },
) {
  const target = action === 'extend' ? extensionTarget(opts.games) : null;
  return handle.db.transaction(
    (tx) => {
      const db = asExecutor(tx);
      const experiment = resolveExperimentSelection({ ...handle, db }, experimentId, opts);
      if (experiment.status === 'canceled' && action !== 'cancel') {
        throw invalidInput(`experiment ${experiment.id} is canceled; cancellation is terminal`);
      }
      let status = experiment.status;
      let addedSlots = 0;
      const now = new Date().toISOString();
      if (action === 'extend' && target !== null) {
        if (target < experiment.targetGamesPerArchetype) {
          throw invalidInput(
            `experiment target is already ${experiment.targetGamesPerArchetype}; extension only grows`,
          );
        }
        const pack = getBenchmarkPack(db, experiment.packId);
        const scenarios = listBenchmarkScenarios(db, experiment.packId);
        if (
          pack?.digest !== experiment.packDigest ||
          pack.seatPolicy !== experiment.seatPolicy ||
          pack.scenarioCount !== scenarios.length ||
          scenarios.length === 0
        ) {
          throw incompleteData(`registered pack does not match experiment ${experiment.id}`);
        }
        addedSlots = ensureExperimentSlots(
          db,
          { ...experiment, targetGamesPerArchetype: target },
          scenarios,
          now,
        );
        if (target !== experiment.targetGamesPerArchetype)
          setExperimentTarget(db, experiment.id, target, now);
      } else if (action === 'prioritize') {
        prioritizeExperiment(db, experiment.id, now);
      } else if (action !== 'extend') {
        const next = statuses[action];
        if (next !== status) setExperimentStatus(db, experiment.id, next, now);
        status = next;
      }
      return gauntletQueueControlReportSchema.parse({
        schemaVersion: 1,
        command: `gauntlet-${action}`,
        ok: true,
        experimentId: experiment.id,
        status,
        targetGamesPerScenario: target ?? experiment.targetGamesPerArchetype,
        addedSlots,
      });
    },
    { behavior: 'immediate' },
  );
}

export function registerGauntletQueueControls(program: Command, gauntlet: Command): void {
  for (const [action, description] of Object.entries(controls) as Array<[Control, string]>) {
    const command = addExperimentSelectorOptions(
      gauntlet
        .command(action)
        .description(description)
        .argument('[experiment-id]', 'experiment ID (or select with --deck)'),
    );
    if (action === 'extend') command.requiredOption('--games <n>', 'new target games per scenario');
    command
      .option('--json', 'machine-readable report on stdout', false)
      .action(
        (
          experimentId: string | undefined,
          opts: ExperimentSelectors & { games?: string; json: boolean },
        ) =>
          runCommand(() => {
            if (experimentId === undefined && opts.deck === undefined)
              throw invalidInput('provide an experiment ID or --deck');
            const handle = openDatabase(
              loadConfig(program.opts<{ db?: string }>().db).databasePath,
            );
            try {
              const result = controlExperiment(handle, action, experimentId, opts);
              if (opts.json) printJson(result);
              else
                print(
                  `${result.command}: ${result.experimentId} [${result.status}]` +
                    (action === 'extend'
                      ? ` · ${result.targetGamesPerScenario} slots/scenario (+${result.addedSlots} slots)`
                      : ''),
                );
              return 0;
            } finally {
              closeDatabase(handle);
            }
          }),
      );
  }
}
