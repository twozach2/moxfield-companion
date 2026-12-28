import type { Command } from 'commander';
import type { GauntletEvidenceReport, GauntletOutcome } from '@moxfield-companion/contracts';
import { GAUNTLET_EVIDENCE_REPORT_VERSION } from '@moxfield-companion/contracts';
import { invalidInput } from '@moxfield-companion/domain';
import {
  closeDatabase,
  experimentProgress,
  getBenchmarkPack,
  listBenchmarkScenarios,
  listDecks,
  listExperimentComparisonSlots,
  listExperimentsForDeck,
  listGauntletSlotJoins,
  listGauntletTrialJoins,
  openDatabase,
} from '@moxfield-companion/storage';
import type { DatabaseHandle, DeckRow, GauntletExperimentRow } from '@moxfield-companion/storage';
import { computeDeckEvidence, computeExperimentCoverage } from '@moxfield-companion/analysis';
import type {
  DeckEvidence,
  EvidenceClassTally,
  EvidenceTrial,
  ExperimentCoverage,
} from '@moxfield-companion/analysis';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';
import { resolveDeckRow } from '@moxfield-companion/sync';

/** One evidence trial row assembled from either ledger stream. */
interface EvidenceTrialRow {
  packId: string | null;
  focalDeckId: string | null;
  focalRevisionId: string | null;
  focalFunctionalHash: string | null;
  seatsJson: string;
  outcome: string;
  focalOutcome: string | null;
  focalSeat: number | null;
  scheduleVersion: string | null;
  evidenceClass: string | null;
  experimentKey: string | null;
  engineBuild: string | null;
  adapterVersion: string | null;
  pilotProfile: string | null;
  pilotMc: string | null;
  winnerSeat: number | null;
}

/**
 * Union both evidence streams with their provenance: benchmark-CLI trials
 * (gauntlet_runs/gauntlet_trials) and worker-recorded experiment slots.
 * Each row carries its own compatibility key and evidence class so the
 * aggregation never merges incompatible evidence; runs predate the pilot
 * and adapter columns, so those stay null there.
 */
function loadEvidenceTrialRows(handle: DatabaseHandle): EvidenceTrialRow[] {
  return [
    ...listGauntletTrialJoins(handle.db).map((row): EvidenceTrialRow => ({
      packId: row.packId,
      focalDeckId: row.focalDeckId,
      focalRevisionId: row.focalRevisionId,
      focalFunctionalHash: row.focalFunctionalHash,
      seatsJson: row.seatsJson,
      outcome: row.outcome,
      focalOutcome: row.focalOutcome,
      focalSeat: row.focalSeat,
      scheduleVersion: row.scheduleVersion,
      evidenceClass: row.evidenceClass,
      experimentKey: row.experimentKey,
      engineBuild: row.engineBuild,
      adapterVersion: null,
      pilotProfile: null,
      pilotMc: null,
      winnerSeat: row.winnerSeat,
    })),
    ...listGauntletSlotJoins(handle.db).map((slot): EvidenceTrialRow => ({
      packId: slot.packId,
      focalDeckId: slot.focalDeckId,
      focalRevisionId: slot.focalRevisionId,
      focalFunctionalHash: slot.focalFunctionalHash,
      seatsJson: slot.seatsJson,
      outcome: slot.outcome,
      focalOutcome: slot.focalOutcome,
      focalSeat: slot.focalSeat,
      scheduleVersion: slot.scheduleVersion,
      evidenceClass: slot.evidenceClass,
      experimentKey: slot.experimentKey,
      engineBuild: slot.engineBuild,
      adapterVersion: slot.adapterVersion,
      pilotProfile: slot.pilotProfile,
      pilotMc: slot.pilotMc,
      winnerSeat: slot.winnerSeat,
    })),
  ];
}

function toEvidenceTrial(row: EvidenceTrialRow, deck: DeckRow): EvidenceTrial {
  const seats = JSON.parse(row.seatsJson) as Array<{ deckId: string }>;
  return {
    outcome: row.outcome as GauntletOutcome,
    opponentDeckIds: seats.filter((seat) => seat.deckId !== deck.id).map((seat) => seat.deckId),
    focalOutcome: (row.focalOutcome ?? null) as GauntletOutcome | null,
    // The recorded seat only; computeDeckEvidence resolves the legacy
    // fallback itself and never guesses mirror seats.
    focalSeat: row.focalSeat,
    winnerSeat: row.winnerSeat,
    seats,
    compatibilityKey: row.experimentKey,
    evidenceClass: row.evidenceClass,
    packId: row.packId,
    focalRevisionId: row.focalRevisionId,
    focalFunctionalHash: row.focalFunctionalHash,
    engineBuild: row.engineBuild,
    adapterVersion: row.adapterVersion,
    scheduleVersion: row.scheduleVersion,
    pilotProfile: row.pilotProfile,
    pilotMc: row.pilotMc,
  };
}

/**
 * Planned-versus-natural coverage for each of the deck's experiments over
 * its registered pack scenarios. Unknown plans (the registered pack no
 * longer matching the experiment's recorded digest/scenarios) leave the
 * coverage explicitly null instead of guessing a denominator.
 */
function computeExperimentCoverages(
  handle: DatabaseHandle,
  experiments: GauntletExperimentRow[],
): Map<string, ExperimentCoverage | null> {
  const coverages = new Map<string, ExperimentCoverage | null>();
  for (const experiment of experiments) {
    const pack = getBenchmarkPack(handle.db, experiment.packId);
    const scenarios = listBenchmarkScenarios(handle.db, experiment.packId);
    const slots = listExperimentComparisonSlots(
      handle.db,
      experiment.id,
      experiment.targetGamesPerArchetype,
    );
    const knownScenarios = new Set(scenarios.map((scenario) => scenario.id));
    const planKnown =
      pack !== undefined &&
      pack.digest === experiment.packDigest &&
      pack.seatPolicy === experiment.seatPolicy &&
      slots.every((slot) => knownScenarios.has(slot.scenarioId));
    coverages.set(
      experiment.id,
      planKnown
        ? computeExperimentCoverage({
            experimentId: experiment.id,
            scenarios: scenarios.map((scenario) => ({ id: scenario.id })),
            gamesPerScenario: experiment.targetGamesPerArchetype,
            slots,
            seatPolicy: experiment.seatPolicy,
          })
        : null,
    );
  }
  return coverages;
}

/**
 * Report caveats, in order: legacy-era evidence, tested revisions that
 * differ from the deck's current revision, cosmetic revision splits the
 * v3 fence keeps separate, and aggregated censoring provenance.
 */
function collectEvidenceWarnings(
  tallies: EvidenceClassTally[],
  currentRevisionId: string | null,
): string[] {
  const warnings: string[] = [];
  if (tallies.some((tally) => tally.evidenceClass === 'historical_pilot')) {
    warnings.push(
      'includes legacy-pilot evidence (seat-unbalanced rotation, pre-classification clock handling); certified and legacy tallies are reported separately and must not be summed',
    );
  }
  // Old evidence stays tested, never current: tallies are labeled by the
  // exact revision that was played, so any drift from the deck's current
  // revision is surfaced, not hidden.
  if (currentRevisionId !== null) {
    const untestedRevisions = [
      ...new Set(
        tallies
          .filter(
            (tally) =>
              tally.focalRevisionId !== null && tally.focalRevisionId !== currentRevisionId,
          )
          .map((tally) => tally.focalRevisionId as string),
      ),
    ];
    if (untestedRevisions.length > 0) {
      warnings.push(
        `tested revision(s) ${untestedRevisions.map((rev) => rev.slice(0, 8)).join(', ')} differ from the deck's current revision ${currentRevisionId.slice(0, 8)}; tallies are labeled by the revision that was actually tested, never relabeled as current cards`,
      );
    }
  }
  // Cosmetic revisions share one functional hash but the exact-revision
  // fence keeps their evidence separate; say so explicitly.
  const knownHashes = tallies
    .map((tally) => tally.focalFunctionalHash)
    .filter((hash): hash is string => hash !== null);
  const hasCosmeticSplit = knownHashes.some((hash) => {
    const testedRevisions = new Set(
      tallies
        .filter((row) => row.focalFunctionalHash === hash && row.focalRevisionId !== null)
        .map((row) => row.focalRevisionId as string),
    );
    return testedRevisions.size > 1;
  });
  if (hasCosmeticSplit) {
    warnings.push(
      'some tested partitions share one functional hash but differ by exact revision (cosmetic revision change); they stay separate because the tested revision is part of the evidence identity',
    );
  }
  // Aggregate timeouts may combine distinct censoring reasons; the
  // provenance stays inspectable per row and never inflates the natural
  // denominator.
  if (tallies.some((tally) => tally.timeouts > 0)) {
    warnings.push(
      'timeouts combine adapter-watchdog and engine-clock censoring; per-row end_reason/quality_flags provenance stays inspectable in the ledger, and censoring never counts as a natural completion',
    );
  }
  return warnings;
}

function formatRate(rate: number | null): string {
  return rate === null ? 'n/a' : `${(100 * rate).toFixed(1)}%`;
}

function formatTallyLine(tally: EvidenceClassTally): string {
  const provenance = [
    tally.evidenceClass ?? 'legacy',
    tally.compatibilityKey === null ? null : `key …${tally.compatibilityKey.slice(-6)}`,
    tally.packId,
    tally.focalRevisionId === null ? null : `tested rev ${tally.focalRevisionId.slice(0, 8)}`,
    tally.engineBuild === null ? null : `engine ${tally.engineBuild}`,
    tally.adapterVersion === null ? null : `adapter ${tally.adapterVersion}`,
    tally.scheduleVersion === null ? null : `schedule ${tally.scheduleVersion}`,
    tally.pilotProfile === null ? null : `pilot ${tally.pilotProfile}/${tally.pilotMc ?? '?'}`,
  ].filter((part): part is string => part !== null);
  return (
    `  [${provenance.join(' · ')}] ` +
    `${String(tally.wins)}W/${String(tally.losses)}L/${String(tally.draws)}D` +
    ` of ${String(tally.naturalCompletions)} natural — ${formatRate(tally.observedWinRate)} of natural` +
    ` · ${String(tally.timeouts)} timeouts · ${String(tally.errors)} errors` +
    ' · planned allocation: not pooled; bounds unavailable'
  );
}

function formatCoverageLines(coverage: ExperimentCoverage): string[] {
  const totals = coverage.totals;
  const bounds = totals.missingOutcomeBounds;
  const lines = [
    `      coverage: ${String(totals.wins)}W/${String(totals.losses)}L/${String(totals.draws)}D` +
      ` of ${String(totals.naturalCompletions)} natural of ${String(totals.planned)} planned` +
      ` — ${formatRate(totals.observedWinRate)} observed` +
      (bounds === null
        ? ' · bounds unavailable (zero planned allocation)'
        : ` · bounds ${formatRate(bounds.lower)}–${formatRate(bounds.upper)} (sensitivity, not confidence)`) +
      `\n        absent rows ${String(totals.absentRows)} · missing natural outcomes ${String(totals.missingOutcomes)}` +
      ` · pending ${String(totals.pending)} · leased ${String(totals.leased)} · failed ${String(totals.failed)}` +
      ` · timeouts ${String(totals.timeouts)} · errors ${String(totals.errors)}`,
  ];
  for (const scenario of coverage.scenarios) {
    const seats = scenario.seats
      .map(
        (seat) =>
          `s${String(seat.focalSeat)} ${String(seat.coverage.naturalCompletions)}/${String(seat.coverage.planned)}`,
      )
      .join(', ');
    lines.push(
      `        scenario ${scenario.scenarioId}: ` +
        `${String(scenario.coverage.wins)}W/${String(scenario.coverage.losses)}L/${String(scenario.coverage.draws)}D` +
        ` of ${String(scenario.coverage.naturalCompletions)} natural of ${String(scenario.coverage.planned)} planned` +
        (scenario.seats.length === 0 ? '' : ` · seats ${seats}`),
    );
  }
  return lines;
}

function formatEvidenceLines(
  evidence: DeckEvidence,
  deck: DeckRow,
  names: Map<string, string>,
): string[] {
  const lines = [
    `Evidence for ${deck.name} (${deck.id.slice(0, 8)})` +
      (deck.currentRevisionId === null
        ? ''
        : ` · current revision ${deck.currentRevisionId.slice(0, 8)}`),
  ];
  for (const tally of evidence.tallies) {
    lines.push(formatTallyLine(tally));
  }
  if (evidence.matchups.length > 0) {
    lines.push(
      '  matchups (focal perspective; opponent-seat exposures, per provenance partition):',
    );
    for (const matchup of evidence.matchups) {
      const partition = [
        matchup.evidenceClass ?? 'legacy',
        matchup.compatibilityKey === null ? null : `key …${matchup.compatibilityKey.slice(-6)}`,
      ]
        .filter((part): part is string => part !== null)
        .join(' · ');
      lines.push(
        `    vs ${names.get(matchup.opponentDeckId) ?? matchup.opponentDeckId}` +
          ` [${partition}]: ` +
          `${String(matchup.games)} exposures — ` +
          `${String(matchup.wins)}W/${String(matchup.losses)}L/${String(matchup.draws)}D` +
          ` · ${String(matchup.timeouts)} timeouts · ${String(matchup.errors)} errors`,
      );
    }
  }
  if (evidence.experiments.length > 0) {
    lines.push('  durable experiments:');
    for (const experiment of evidence.experiments) {
      lines.push(
        `    ${experiment.experimentId.slice(0, 8)} [${experiment.status}] p${String(experiment.priority)}` +
          ` pack ${experiment.packId} target ${String(experiment.targetGamesPerArchetype)}/arch — ` +
          `${String(experiment.slotsResolved)} resolved, ${String(experiment.slotsPending)} pending, ` +
          `${String(experiment.slotsLeased)} leased, ${String(experiment.slotsFailed)} failed\n` +
          `      engine ${experiment.engineBuild} · seats ${experiment.seatPolicy}` +
          ` · rules ${experiment.rulesetId} (${experiment.rulesetStatus})` +
          ` · adapter ${experiment.adapterVersion} · pilot ${experiment.pilotProfile}/${experiment.pilotMc}` +
          ` · time limit ${String(experiment.timeLimitPerGameMs ?? 0)}ms\n` +
          `      tested revision ${experiment.focalRevisionId === null ? 'unknown' : experiment.focalRevisionId.slice(0, 8)}` +
          ` (hash ${experiment.focalFunctionalHash.slice(0, 8)})`,
      );
      if (experiment.coverage === null) {
        lines.push(
          "      coverage unavailable: registered pack/scenarios no longer match the experiment's recorded identity",
        );
        continue;
      }
      lines.push(...formatCoverageLines(experiment.coverage));
    }
  }
  return lines;
}

/**
 * `gauntlet evidence`: one deck's provenance-partitioned focal tallies
 * with natural rates, per-opponent seat exposures, and planned-versus-
 * natural coverage of every durable experiment. Read-only: tallies and
 * coverage derive from the immutable ledger rows, which are never
 * rewritten here.
 */
export function registerGauntletEvidence(program: Command, gauntlet: Command): void {
  gauntlet
    .command('evidence')
    .description(
      "One deck's evidence: provenance-partitioned focal tallies with natural rates, per-opponent seat exposures, and planned-versus-natural coverage of every durable experiment",
    )
    .argument('<deck-id>', 'deck id, "import:<localKey>", or local key')
    .option('--json', 'machine-readable report on stdout', false)
    .action((deckIdArg, options) =>
      runCommand(() => {
        const opts = options as { json: boolean };
        const deckIdArgTyped = (deckIdArg ?? '') as string;
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabase(config.databasePath);
        try {
          const deck = resolveDeckRow(handle, deckIdArgTyped);
          if (deck == null) {
            throw invalidInput(`deck not found: ${deckIdArgTyped}`);
          }
          const names = new Map(listDecks(handle.db).map((row) => [row.id, row.name]));
          // Deck-scoped read FIRST: the deck's experiments are filtered in
          // SQL before any limit, so unrelated higher-priority work can
          // never hide them (assertion VAL-ACC-008).
          const deckExperiments = listExperimentsForDeck(handle.db, deck.id);
          const coverages = computeExperimentCoverages(handle, deckExperiments);
          const evidence = computeDeckEvidence(
            deck.id,
            loadEvidenceTrialRows(handle)
              .filter((row) => row.focalDeckId === deck.id)
              .map((row) => toEvidenceTrial(row, deck)),
            deckExperiments.map((experiment) => {
              const progress = experimentProgress(handle.db, experiment.id);
              return {
                experimentId: experiment.id,
                experimentKey: experiment.experimentKey,
                status: experiment.status,
                priority: experiment.priority,
                targetGamesPerArchetype: experiment.targetGamesPerArchetype,
                packId: experiment.packId,
                packDigest: experiment.packDigest,
                focalRevisionId: experiment.focalRevisionId,
                focalFunctionalHash: experiment.focalFunctionalHash,
                engineBuild: experiment.engineBuild,
                seatPolicy: experiment.seatPolicy,
                timeLimitPerGameMs: experiment.timeLimitPerGameMs,
                adapterVersion: experiment.adapterVersion,
                pilotProfile: experiment.pilotProfile,
                pilotMc: experiment.pilotMc,
                rulesProfile: JSON.parse(experiment.rulesProfileJson) as Record<string, unknown>,
                slotsPending: progress?.slots.pending ?? 0,
                slotsLeased: progress?.slots.leased ?? 0,
                slotsResolved: progress?.slots.resolved ?? 0,
                slotsFailed: progress?.slots.failed ?? 0,
                coverage: coverages.get(experiment.id) ?? null,
              };
            }),
          );
          const report: GauntletEvidenceReport = {
            schemaVersion: GAUNTLET_EVIDENCE_REPORT_VERSION,
            command: 'gauntlet-evidence',
            ok: true,
            deckId: deck.id,
            deckName: deck.name,
            currentRevisionId: deck.currentRevisionId,
            tallies: evidence.tallies,
            matchups: evidence.matchups.map((matchup) => ({
              ...matchup,
              opponentDeckName: names.get(matchup.opponentDeckId) ?? matchup.opponentDeckId,
              unit: 'opponent-seat-exposures',
            })),
            experiments: evidence.experiments,
            warnings: collectEvidenceWarnings(evidence.tallies, deck.currentRevisionId),
          };
          if (opts.json) {
            printJson(report);
            return 0;
          }
          const lines = formatEvidenceLines(evidence, deck, names);
          for (const warning of report.warnings) lines.push(`  NOTE: ${warning}`);
          print(lines.join('\n'));
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}
