import type { Command } from 'commander';
import {
  GAUNTLET_STANDINGS_REPORT_VERSION,
  gauntletEffectiveCollectionModeSchema,
  type DeckStanding,
  type GauntletEffectiveCollectionMode,
  type GauntletOutcome,
  type GauntletStandingsReport,
  type StandingTally,
} from '@moxfield-companion/contracts';
import {
  compareStandingsCohorts,
  computeStandings,
  naturalStandingSample,
  type StandingTrial,
} from '@moxfield-companion/analysis';
import { hasQualityFlag, invalidInput } from '@moxfield-companion/domain';
import {
  closeDatabase,
  deriveEffectiveGauntletEvidence,
  effectiveCollectionMode,
  listDecks,
  listGauntletSlotJoins,
  listGauntletTrialJoins,
  openDatabaseReadOnly,
  type DatabaseHandle,
} from '@moxfield-companion/storage';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';

type StandingsFilters = GauntletStandingsReport['filters'];

interface StandingsOptions {
  pack?: string;
  pilot?: string;
  revision?: string;
  mode?: string;
  sort: string;
  json: boolean;
}

function parseFilters(opts: StandingsOptions): StandingsFilters {
  const { sort } = opts;
  if (sort !== 'rate' && sort !== 'sample' && sort !== 'name') {
    throw invalidInput('--sort must be rate, sample, or name');
  }
  let collectionMode: GauntletEffectiveCollectionMode | null = null;
  if (opts.mode !== undefined) {
    const parsed = gauntletEffectiveCollectionModeSchema.safeParse(opts.mode);
    if (!parsed.success) {
      throw invalidInput('--mode must be qualified, exploratory, ledger-era, or unknown');
    }
    collectionMode = parsed.data;
  }
  return {
    packId: opts.pack ?? null,
    pilotProfile: opts.pilot ?? null,
    revisionId: opts.revision ?? null,
    collectionMode,
    sort,
  };
}

function collectStandings(
  db: DatabaseHandle['db'],
  filters: StandingsFilters,
): GauntletStandingsReport {
  const trials: StandingTrial[] = [];
  let legacyTrials = 0;
  let certifiedTrials = 0;
  let suspectTrials = 0;
  // Union benchmark-CLI trial records and resolved worker slots. Exact
  // filters apply to the producing focal cohort before seat attribution.
  for (const rows of [listGauntletTrialJoins(db), listGauntletSlotJoins(db)]) {
    for (const row of rows) {
      if (
        row.focalDeckId === null ||
        (filters.packId !== null && filters.packId !== row.packId) ||
        (filters.revisionId !== null && filters.revisionId !== row.focalRevisionId)
      ) {
        continue;
      }
      const isSlot = 'slotId' in row;
      const pilotProfile = isSlot ? row.pilotProfile : null;
      if (filters.pilotProfile !== null && filters.pilotProfile !== pilotProfile) continue;
      const collectionMode = effectiveCollectionMode(isSlot ? row.collectionMode : null);
      if (filters.collectionMode !== null && filters.collectionMode !== collectionMode) continue;

      const { evidenceClass, qualityFlags } = deriveEffectiveGauntletEvidence(row);
      if (row.scheduleVersion === null) {
        legacyTrials += 1;
      } else {
        certifiedTrials += 1;
      }
      if (hasQualityFlag(qualityFlags, 'suspect_engine_clock')) suspectTrials += 1;
      trials.push({
        packId: row.packId,
        focalDeckId: row.focalDeckId,
        seats: JSON.parse(row.seatsJson) as Array<{ deckId: string }>,
        winnerSeat: row.winnerSeat,
        outcome: row.outcome as GauntletOutcome,
        focalOutcome: row.focalOutcome as GauntletOutcome | null,
        focalSeat: row.focalSeat,
        scheduleVersion: row.scheduleVersion,
        endReason: row.endReason,
        qualityFlags,
        compatibilityKey: row.experimentKey,
        evidenceClass,
        focalRevisionId: row.focalRevisionId,
        focalFunctionalHash: row.focalFunctionalHash,
        engineBuild: row.engineBuild,
        adapterVersion: isSlot ? row.adapterVersion : null,
        pilotProfile,
        pilotMc: isSlot ? row.pilotMc : null,
        collectionMode,
      });
    }
  }
  const deckNames =
    trials.length === 0 ? undefined : new Map(listDecks(db).map(({ id, name }) => [id, name]));
  const standings = computeStandings(trials, { sort: filters.sort, deckNames });
  return {
    schemaVersion: GAUNTLET_STANDINGS_REPORT_VERSION,
    command: 'gauntlet-standings',
    league: 'reference',
    ok: true,
    filters,
    standings,
    warnings: [],
    legacyTrials,
    certifiedTrials,
    suspectTrials,
  };
}

const MODE_LABELS: Record<GauntletEffectiveCollectionMode, string> = {
  qualified: 'qualified (producing collection passed admission)',
  exploratory: 'exploratory (preliminary, not qualification evidence)',
  'ledger-era': 'ledger-era (no collection mode recorded)',
  unknown: 'unknown (unrecognized recorded collection mode)',
};

const SORT_LABELS: Record<StandingsFilters['sort'], string> = {
  rate: 'focal win rate',
  sample: 'focal natural sample size',
  name: 'deck name',
};

function formatTally(tally: StandingTally, sampleUnit: 'games' | 'appearances'): string {
  const sample = naturalStandingSample(tally);
  const rate =
    sample === 0 ? 'no natural evidence' : `${((tally.wins / sample) * 100).toFixed(0)}% wins`;
  return `${tally.wins}W/${tally.losses}L/${tally.draws}D (${rate}; ${sample} natural ${sampleUnit})`;
}

function formatStandingsReport(report: GauntletStandingsReport): string {
  const { certifiedTrials, legacyTrials, suspectTrials, standings, filters } = report;
  const selections: string[] = [];
  if (filters.packId !== null) selections.push(`pack ${filters.packId}`);
  if (filters.pilotProfile !== null) selections.push(`pilot ${filters.pilotProfile}`);
  if (filters.revisionId !== null) selections.push(`tested revision ${filters.revisionId}`);
  if (filters.collectionMode !== null) selections.push(`mode ${filters.collectionMode}`);
  const lines = [
    `Reference standings — ${standings.length} deck/cohort rows from ${certifiedTrials + legacyTrials} selected recorded trials`,
    `Seat scheduling: ${certifiedTrials} with recorded schedule · ` +
      `${legacyTrials} historical (no recorded schedule) · ${suspectTrials} suspect engine-clock`,
    `Filters: ${selections.length > 0 ? selections.join(' · ') : 'none'} · ` +
      `Sort within each producing cohort: ${SORT_LABELS[filters.sort]}`,
  ];
  if (standings.length === 0) {
    lines.push('No recorded evidence matches the selection.');
    return lines.join('\n');
  }
  lines.push(
    '  Collection admission is separate from seat scheduling and legacy ledger classes; do not combine cohorts.',
  );
  if (standings.some((standing) => standing.opponent.games > 0)) {
    lines.push(
      '  Provenance identifies the producing focal cohort that played each game. An opponent',
      "  deck's appearances never carry its own revision or qualification as a tested identity.",
    );
  }
  let previous: DeckStanding | undefined;
  for (const row of standings) {
    if (previous?.packId !== row.packId) lines.push(`\nPack ${row.packId}:`);
    if (previous === undefined || compareStandingsCohorts(previous, row) !== 0) {
      lines.push(
        `  Producing focal cohort — collection mode: ${MODE_LABELS[row.collectionMode]}`,
        `    Tested revision: ${row.focalRevisionId ?? 'not recorded'} · functional hash: ${row.focalFunctionalHash ?? 'not recorded'}`,
        `    Pilot: ${row.pilotProfile ?? 'not recorded'} · MC: ${row.pilotMc ?? 'not recorded'}`,
        `    Engine: ${row.engineBuild ?? 'not recorded'} · adapter: ${row.adapterVersion ?? 'not recorded'}`,
        `    Seat schedule: ${row.scheduleVersion ?? 'historical (not recorded)'} · ledger class: ${row.evidenceClass ?? 'not recorded'}`,
        `    Compatibility key: ${row.compatibilityKey ?? 'not recorded'}`,
      );
    }
    lines.push(
      `    ${row.deckName}`,
      `      as focal: ${formatTally(row.focal, 'games')} · ${row.focal.games} recorded slots · ` +
        `${row.focal.timeouts} timeouts · ${row.focal.errors} errors`,
      `      as opponent (appearances, not focal games): ${formatTally(row.opponent, 'appearances')}`,
    );
    previous = row;
  }
  return lines.join('\n');
}

export function registerGauntletStandings(program: Command, gauntlet: Command): void {
  gauntlet
    .command('standings')
    .description('Per-deck focal results and opponent appearances, separated by producing cohort')
    .option('--pack <id>', 'exact recorded reference pack ID')
    .option('--pilot <profile>', 'exact recorded pilot profile of the producing cohort')
    .option('--revision <id>', 'exact tested focal revision ID of the producing cohort')
    .option('--mode <mode>', 'qualified, exploratory, ledger-era, or unknown collection mode')
    .option(
      '--sort <order>',
      'focal win rate (rate), natural focal sample (sample), or deck name (name)',
      'rate',
    )
    .option('--json', 'machine-readable report on stdout', false)
    .action((options: StandingsOptions) =>
      runCommand(() => {
        const filters = parseFilters(options);
        const config = loadConfig(program.opts<{ db?: string }>().db);
        // Read-only: never create, migrate, or backfill ledger classifications.
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          const report = collectStandings(handle.db, filters);
          if (options.json) printJson(report);
          else print(formatStandingsReport(report));
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}
