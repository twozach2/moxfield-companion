import path from 'node:path';
import type { Command } from 'commander';
import { providerBlocked, invalidInput } from '@moxfield-companion/domain';
import type {
  GauntletBenchmarkReport,
  GauntletStatusDetailReport,
  GauntletStatusListReport,
  GauntletOutcome,
  GauntletPacksListReport,
  GauntletDoctorReport,
  GauntletPackSummary,
  GauntletStandingsReport,
} from '@moxfield-companion/contracts';
import {
  GAUNTLET_STANDINGS_REPORT_VERSION,
  GAUNTLET_STATUS_LIST_REPORT_VERSION,
  GAUNTLET_STATUS_REPORT_VERSION,
} from '@moxfield-companion/contracts';
import { computeGauntletExperimentKey, nextSeatCycleCount } from '@moxfield-companion/domain';
import {
  ForgeFocalAdapter,
  ForgeSimAdapter,
  loadGauntletDeck,
  runBenchmark,
  runExperimentWorker,
  SIMULATION_ADAPTER_VERSION,
} from '@moxfield-companion/simulation';
import {
  closeDatabase,
  deriveEffectiveGauntletEvidence,
  effectiveCollectionMode,
  openDatabase,
  openDatabaseReadOnly,
  catalogStatus,
  countPilotMismatchedExperiments,
  ensureExperimentSlots,
  findOrCreateExperiment,
  getBenchmarkPack,
  getExperiment,
  experimentProgress,
  listBenchmarkPacks,
  listBenchmarkScenarios,
  listDecks,
  listExperiments,
  listGauntletTrialJoins,
  listGauntletSlotJoins,
  prioritizeExperiment,
  registerBenchmarkPack,
  setExperimentStatus,
  setExperimentTarget,
} from '@moxfield-companion/storage';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import { computeStandings } from '@moxfield-companion/analysis';
import { loadConfig } from '../config.js';
import { diagnostic, print, printJson, runCommand } from '../io.js';
import { listPackManifests, readPackManifest } from '../packManifest.js';
import { evaluateDeckEligibility } from '../deckEligibility.js';
import {
  buildPodContext,
  evaluateDeckCollectionAdmission,
  loadAdmissionInputs,
  loadRequestedPilotRecipes,
  pilotRecipesRefusal,
  resolveRequestedRuntimeIdentities,
} from '../runAdmission.js';
import { loadRuleset } from '../rulesets.js';
import { estimateDeckBracket } from '@moxfield-companion/analysis';
import { auditDeckRow, type DeckAuditOutcome } from './audit.js';
import { registerGauntletCompare } from './gauntletCompare.js';
import { registerGauntletDiagnostics } from './gauntletDiagnostics.js';
import { registerGauntletEvidence } from './gauntletEvidence.js';
import { registerGauntletPreview } from './gauntletPreview.js';
import { registerGauntletProposals } from './gauntletProposals.js';
import { registerGauntletReadiness } from './gauntletReadiness.js';
import { formatCoverageLines, verifiedExperimentPlan } from './gauntletCoverage.js';
import { resolveDeckRow } from '@moxfield-companion/sync';

function formatGauntletDoctorReport(report: GauntletDoctorReport): string {
  const lines: string[] = [
    `Gauntlet doctor — engine ${report.engine.probe}${report.engine.build ? ` (${report.engine.build})` : ''}`,
  ];
  if (report.engine.home !== null) {
    lines.push(`Engine home: ${report.engine.home}`);
    if (report.engine.cardFiles !== null) {
      lines.push(`Card database files: ${report.engine.cardFiles}`);
    }
    if (report.engine.detail !== null) {
      lines.push(`Probe: ${report.engine.detail}`);
    }
  } else {
    lines.push('Engine: not configured (set FORGE_HOME to the pinned Forge install)');
  }
  lines.push(
    `Gate: ${report.enabled ? 'GAUNTLET_ENABLED=true (benchmark allowed)' : 'GAUNTLET_ENABLED=false (benchmark refused)'}`,
  );
  lines.push(`Packs dir: ${report.packsDir} · registered packs: ${report.registeredPacks}`);
  for (const warning of report.warnings) {
    lines.push(`warning: ${warning}`);
  }
  return lines.join('\n');
}

function registerGauntletDoctor(program: Command, gauntlet: Command): void {
  gauntlet
    .command('doctor')
    .description('Probe the pinned simulation engine and gauntlet environment')
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(async () => {
        const opts = options as { json: boolean };
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const gauntlet = config.gauntlet;
        const warnings: string[] = [];
        let engine: GauntletDoctorReport['engine'] = {
          home: null,
          jar: null,
          build: null,
          probe: 'unavailable',
          detail: 'FORGE_HOME is not configured',
          cardFiles: null,
        };
        if (gauntlet.forgeHome !== '' || gauntlet.forgeJar !== '') {
          try {
            const adapter = new ForgeSimAdapter({
              forgeHome: gauntlet.forgeHome || undefined,
              forgeJar: gauntlet.forgeJar || undefined,
              memoryMb: gauntlet.memoryMb,
              activeProcessors: gauntlet.forgeActiveProcessors || undefined,
              aiProfile: gauntlet.aiProfile || undefined,
              aiMonteCarlo: gauntlet.aiMonteCarlo,
            });
            const probe = await adapter.probe();
            engine = {
              home: probe.home,
              jar: probe.jar,
              build: probe.build,
              probe: probe.ok ? 'ok' : 'failed',
              detail: probe.detail,
              cardFiles: probe.cardFiles,
            };
          } catch (error) {
            engine = {
              home: gauntlet.forgeHome || null,
              jar: gauntlet.forgeJar || null,
              build: null,
              probe: 'failed',
              detail: (error as Error).message,
              cardFiles: null,
            };
          }
        } else {
          warnings.push('no engine configured: doctor cannot probe Forge');
        }
        const handle = openDatabase(config.databasePath);
        try {
          const report: GauntletDoctorReport = {
            schemaVersion: 1,
            command: 'gauntlet-doctor',
            ok: engine.probe === 'ok',
            enabled: gauntlet.enabled,
            engine,
            packsDir: gauntlet.packsDir,
            registeredPacks: listBenchmarkPacks(handle.db).length,
            warnings,
          };
          if (opts.json) {
            printJson(report);
          } else {
            print(formatGauntletDoctorReport(report));
          }
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}

function registerGauntletPacks(program: Command, gauntlet: Command): void {
  const packs = gauntlet.command('packs').description('Benchmark pack operations');
  packs
    .command('list')
    .description('List gauntlet benchmark packs (manifests on disk and registered packs)')
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as { json: boolean };
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const manifests = listPackManifests(config.gauntlet.packsDir);
        const warnings: string[] = [];
        for (const entry of manifests) {
          if ('error' in entry) {
            warnings.push(`${entry.file}: ${entry.error}`);
          }
        }
        const handle = openDatabase(config.databasePath);
        try {
          const registeredRows = listBenchmarkPacks(handle.db);
          const registeredById = new Map(registeredRows.map((row) => [row.id, row]));
          const summaries: GauntletPackSummary[] = [];
          for (const entry of manifests) {
            if ('error' in entry) {
              continue;
            }
            const registered = registeredById.get(entry.manifest.packId);
            const row = registered ?? getBenchmarkPack(handle.db, entry.manifest.packId);
            summaries.push({
              packId: entry.manifest.packId,
              name: entry.manifest.name,
              digest: entry.digest,
              scenarioCount: entry.manifest.scenarios.length,
              seatPolicy: entry.manifest.seatPolicy,
              bracket: entry.manifest.bracket,
              createdAt: row?.createdAt ?? new Date().toISOString(),
              registered: row !== undefined,
            });
          }
          for (const row of registeredRows) {
            if (!summaries.some((summary) => summary.packId === row.id)) {
              summaries.push({
                packId: row.id,
                name: row.name,
                digest: row.digest,
                scenarioCount: row.scenarioCount,
                seatPolicy: row.seatPolicy as GauntletPackSummary['seatPolicy'],
                bracket: null,
                createdAt: row.createdAt,
                registered: true,
              });
            }
          }
          const report: GauntletPacksListReport = {
            schemaVersion: 1,
            command: 'gauntlet-packs-list',
            ok: warnings.length === 0,
            packs: summaries,
            warnings,
          };
          if (opts.json) {
            printJson(report);
          } else {
            const lines = [`Packs: ${summaries.length}`];
            for (const pack of summaries) {
              const bracket = pack.bracket === null ? 'no bracket' : `bracket ${pack.bracket}`;
              lines.push(
                `  ${pack.packId} — ${pack.name} · ${pack.scenarioCount} scenarios · ` +
                  `${bracket} · ${pack.seatPolicy} · ${pack.registered ? 'registered' : 'manifest only'}`,
              );
            }
            for (const warning of warnings) {
              lines.push(`warning: ${warning}`);
            }
            print(lines.join('\n'));
          }
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}

function formatBenchmarkReport(report: GauntletBenchmarkReport): string {
  const lines: string[] = [
    `Benchmark ${report.status} · run ${report.runId.slice(0, 8)} · pack ${report.packId}`,
    `Focal ${report.focalDeckId} · engine ${report.engineBuild} · config ${report.configDigest.slice(0, 12)}`,
    `Wall: ${(report.wallMs / 1000).toFixed(1)}s`,
  ];
  for (const archetype of report.archetypes) {
    const coverage =
      archetype.requested === 0 ? 0 : Math.round((archetype.resolved / archetype.requested) * 100);
    lines.push(
      `  ${archetype.archetype}: ${archetype.wins}W ${archetype.losses}L ${archetype.draws}D ` +
        `${archetype.timeouts}TO ${archetype.errors}E · coverage ${coverage}% of ${archetype.requested}`,
    );
  }
  for (const warning of report.warnings) {
    lines.push(`warning: ${warning}`);
  }
  return lines.join('\n');
}

const BENCHMARK_EXIT: Record<GauntletBenchmarkReport['status'], number> = {
  complete: 0,
  partial: 3,
  failed: 5,
};

function registerGauntletBenchmark(program: Command, gauntlet: Command): void {
  gauntlet
    .command('benchmark')
    .description('Run the focal deck against benchmark archetype opponents in the pinned engine')
    .requiredOption('--deck <id>', 'focal deck (deck id, "import:<localKey>", or local key)')
    .requiredOption('--pack <packId>', 'benchmark pack id (manifest in the packs directory)')
    .option('--games <n>', 'games per archetype for this run (default 20)')
    .option(
      '--parallel <n>',
      'max concurrent engine processes for this run (default GAUNTLET_MAX_PARALLEL_BATCHES, itself default 1)',
    )
    .option(
      '--allow-bracket-mismatch',
      'run even when the deck and the pack target different Commander brackets',
      false,
    )
    .option('--allow-draft', 'accept a draft-ruleset audit for eligibility', false)
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(async () => {
        const opts = options as {
          deck: string;
          pack: string;
          games?: string;
          parallel?: string;
          allowBracketMismatch: boolean;
          allowDraft: boolean;
          json: boolean;
        };
        const config = loadConfig(program.opts<{ db?: string }>().db);
        if (!config.gauntlet.enabled) {
          throw providerBlocked(
            'GAUNTLET_ENABLED=false: simulation runs the pinned engine locally; set GAUNTLET_ENABLED=true to allow it',
          );
        }
        let gamesPerArchetype = 20;
        if (opts.games !== undefined) {
          const parsed = Number.parseInt(opts.games, 10);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw invalidInput(`--games must be a positive integer, got "${opts.games}"`);
          }
          gamesPerArchetype = parsed;
        }
        let maxParallelBatches = config.gauntlet.maxParallelBatches;
        if (opts.parallel !== undefined) {
          const parsedParallel = Number.parseInt(opts.parallel, 10);
          if (!Number.isInteger(parsedParallel) || parsedParallel <= 0) {
            throw invalidInput(`--parallel must be a positive integer, got "${opts.parallel}"`);
          }
          maxParallelBatches = parsedParallel;
        }
        const manifestPath = path.join(config.gauntlet.packsDir, `${opts.pack}.json`);
        const manifestOutcome = readPackManifest(manifestPath);
        if ('error' in manifestOutcome) {
          throw invalidInput(`pack "${opts.pack}": ${manifestOutcome.error}`);
        }

        const handle = openDatabase(config.databasePath);
        try {
          // Eligibility gate: the focal deck must pass its ruleset audit
          // before any simulated games run against it.
          const loaded = loadRuleset(config.rulesetsDir, config.rulesetId);
          if (!loaded.verified && !opts.allowDraft) {
            throw invalidInput(
              `ruleset "${loaded.ruleset.id}" is a ${loaded.ruleset.status} ruleset awaiting human review; pass --allow-draft to proceed anyway`,
            );
          }
          const deckRow = resolveDeckRow(handle, opts.deck);
          if (!deckRow) {
            throw invalidInput(`deck not found: ${opts.deck}`);
          }
          const catalogVersion = catalogStatus(handle.db).activeVersion?.id ?? null;
          const packBracket = manifestOutcome.manifest.bracket;
          // Eligibility audit with no bracket override: the audit's hard
          // verdicts fold numeric bracket-fit failures in, and the user
          // decided unlabeled decks warn and run — so the fit must aim at
          // the deck's own label (or stay unknown), never the pack's.
          const audit: DeckAuditOutcome = auditDeckRow(
            handle,
            deckRow,
            loaded,
            null,
            catalogVersion,
          );
          if (audit.report === null) {
            throw invalidInput(`deck "${deckRow.name}" cannot be audited: ${audit.skippedReason}`);
          }
          if (!audit.report.ok) {
            throw invalidInput(
              `deck "${deckRow.name}" fails its ruleset audit; fix the deck or pass --allow-draft deliberately`,
            );
          }
          // Bracket gate: a deck measured against a pod outside its bracket
          // produces inflated results that say nothing about the deck (a
          // Bracket 3 deck loses to a cEDH pod nearly every game). A human
          // label (deck_metadata.targetBracket) is authoritative and is the
          // only hard gate; for unlabeled decks the numeric estimate is a
          // floor, not a placement, so it draws a warning, never a block.
          const mismatches: string[] = [];
          const label = audit.report.declaredBracket;
          if (label !== null && label !== packBracket) {
            mismatches.push(
              `deck is labeled bracket ${label} but pack "${opts.pack}" is bracket ${packBracket}`,
            );
          }
          if (label === null) {
            if (audit.auditedDeck === null) {
              mismatches.push('deck bracket could not be evaluated');
            } else {
              const estimate = estimateDeckBracket(audit.auditedDeck, loaded.ruleset);
              if (estimate.bracket === null) {
                mismatches.push(
                  'deck bracket could not be estimated (numeric audit incomplete); label the deck with `companion deck label --target-bracket`',
                );
              } else if (estimate.bracket !== packBracket) {
                diagnostic(
                  `warning: deck "${deckRow.name}" estimates bracket ${estimate.bracket} against pack bracket ${packBracket} ` +
                    `(${estimate.reasons.join('; ')}); results may be skewed — label the deck with ` +
                    '`companion deck label --target-bracket` if this is wrong',
                );
              }
            }
          }
          if (mismatches.length > 0 && !opts.allowBracketMismatch) {
            throw invalidInput(
              `deck "${deckRow.name}" does not match the benchmark bracket: ${mismatches.join('; ')}; ` +
                'pass --allow-bracket-mismatch to run it anyway',
            );
          }

          const focal = loadGauntletDeck(handle.db, deckRow.id);
          const opponentDecks = new Map<string, Awaited<ReturnType<typeof loadGauntletDeck>>>();
          for (const scenario of manifestOutcome.manifest.scenarios) {
            for (const ref of scenario.opponents) {
              if (opponentDecks.has(ref.deckId)) {
                const existing = opponentDecks.get(ref.deckId);
                if (existing && existing.revisionId !== ref.revisionId) {
                  throw invalidInput(
                    `pack pins deck ${ref.deckId} at two different revisions; recreate the pack`,
                  );
                }
                continue;
              }
              opponentDecks.set(
                ref.deckId,
                loadGauntletDeck(handle.db, ref.deckId, ref.revisionId),
              );
            }
          }

          const adapter = new ForgeSimAdapter({
            forgeHome: config.gauntlet.forgeHome || undefined,
            forgeJar: config.gauntlet.forgeJar || undefined,
            memoryMb: config.gauntlet.memoryMb,
            activeProcessors: config.gauntlet.forgeActiveProcessors || undefined,
            aiProfile: config.gauntlet.aiProfile || undefined,
            aiMonteCarlo: config.gauntlet.aiMonteCarlo,
          });
          const result = await runBenchmark(handle, adapter, {
            pack: manifestOutcome.manifest,
            packDigest: manifestOutcome.digest,
            focal,
            opponentDecks,
            gamesPerArchetype,
            gamesPerBatch: config.gauntlet.gamesPerBatch,
            timeLimitPerGameMs: config.gauntlet.timeLimitPerGameMs,
            maxParallelBatches,
            rulesProfile: {
              rulesetId: loaded.ruleset.id,
              rulesetDigest: loaded.ruleset.digest,
              rulesetStatus: loaded.ruleset.status,
              allowDraft: opts.allowDraft,
            },
            runDir: config.gauntlet.runsDir,
          });
          if (opts.json) {
            printJson(result.report);
          } else {
            print(formatBenchmarkReport(result.report));
          }
          return BENCHMARK_EXIT[result.status];
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}

function registerGauntletStandings(program: Command, gauntlet: Command): void {
  gauntlet
    .command('standings')
    .description(
      'Per-deck focal W/L/D plus opponent-seat appearances across all recorded trials, partitioned by full producing-cohort provenance',
    )
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as { json: boolean };
        const config = loadConfig(program.opts<{ db?: string }>().db);
        // Genuine read-only open: no creation, journal change, migration or
        // classification backfill; legacy labels derive nonmutatively.
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          // Union both evidence streams: benchmark-CLI trials (gauntlet_runs/
          // gauntlet_trials) and worker-recorded experiment slots. Each row
          // carries its own compatibility key and evidence class so the
          // aggregation never merges incompatible evidence.
          const rows = [
            ...listGauntletTrialJoins(handle.db).map((row) => ({
              packId: row.packId,
              focalDeckId: row.focalDeckId,
              seatsJson: row.seatsJson,
              outcome: row.outcome,
              focalOutcome: row.focalOutcome,
              focalSeat: row.focalSeat,
              scheduleVersion: row.scheduleVersion,
              endReason: row.endReason,
              experimentKey: row.experimentKey,
              effective: deriveEffectiveGauntletEvidence({
                scheduleVersion: row.scheduleVersion,
                qualityFlags: row.qualityFlags,
                evidenceClass: row.evidenceClass,
                experimentKey: row.experimentKey,
                outcome: row.outcome,
                durationMs: row.durationMs,
              }),
              focalRevisionId: row.focalRevisionId,
              focalFunctionalHash: row.focalFunctionalHash,
              engineBuild: row.engineBuild,
              adapterVersion: null,
              pilotProfile: null,
              pilotMc: null,
              winnerSeat: row.winnerSeat,
            })),
            ...listGauntletSlotJoins(handle.db).map((slot) => ({
              packId: slot.packId,
              focalDeckId: slot.focalDeckId,
              seatsJson: slot.seatsJson,
              outcome: slot.outcome,
              focalOutcome: slot.focalOutcome,
              focalSeat: slot.focalSeat,
              scheduleVersion: slot.scheduleVersion,
              endReason: slot.endReason,
              experimentKey: slot.experimentKey,
              effective: deriveEffectiveGauntletEvidence({
                scheduleVersion: slot.scheduleVersion,
                qualityFlags: slot.qualityFlags,
                evidenceClass: slot.evidenceClass,
                experimentKey: slot.experimentKey,
                outcome: slot.outcome,
                durationMs: slot.durationMs,
              }),
              focalRevisionId: slot.focalRevisionId,
              focalFunctionalHash: slot.focalFunctionalHash,
              engineBuild: slot.engineBuild,
              adapterVersion: slot.adapterVersion,
              pilotProfile: slot.pilotProfile,
              pilotMc: slot.pilotMc,
              winnerSeat: slot.winnerSeat,
            })),
          ].filter((row) => row.focalDeckId !== null);
          const names = new Map(listDecks(handle.db).map((deck) => [deck.id, deck.name]));
          const standings = computeStandings(
            rows.map((row) => ({
              runId: '',
              packId: row.packId,
              focalDeckId: row.focalDeckId as string,
              seats: JSON.parse(row.seatsJson) as Array<{ deckId: string }>,
              winnerSeat: row.winnerSeat,
              outcome: row.outcome as GauntletOutcome,
              focalOutcome: (row.focalOutcome ?? null) as GauntletOutcome | null,
              focalSeat: row.focalSeat,
              scheduleVersion: row.scheduleVersion,
              endReason: row.endReason,
              qualityFlags: row.effective.qualityFlags,
              compatibilityKey: row.experimentKey,
              evidenceClass: row.effective.evidenceClass,
              focalRevisionId: row.focalRevisionId,
              focalFunctionalHash: row.focalFunctionalHash,
              engineBuild: row.engineBuild,
              adapterVersion: row.adapterVersion,
              pilotProfile: row.pilotProfile,
              pilotMc: row.pilotMc,
            })),
          ).map((standing) => ({
            ...standing,
            deckName: names.get(standing.deckId) ?? standing.deckId,
          }));
          // A deck with more than one provenance partition under the same
          // pack carries incompatible evidence; tag each row so readers
          // never sum them.
          const partitionsPerDeck = new Map<string, number>();
          for (const standing of standings) {
            const key = `${standing.packId}\u0000${standing.deckId}`;
            partitionsPerDeck.set(key, (partitionsPerDeck.get(key) ?? 0) + 1);
          }
          const legacyTrials = rows.filter((row) => row.scheduleVersion === null).length;
          const certifiedTrials = rows.length - legacyTrials;
          const suspectTrials = rows.filter((row) =>
            (row.effective.qualityFlags ?? '').includes('suspect_engine_clock'),
          ).length;
          const report: GauntletStandingsReport = {
            schemaVersion: GAUNTLET_STANDINGS_REPORT_VERSION,
            command: 'gauntlet-standings',
            ok: true,
            standings,
            warnings: [],
            legacyTrials,
            certifiedTrials,
            suspectTrials,
          };
          if (opts.json) {
            printJson(report);
          } else {
            const lines: string[] = [
              `Decks with recorded evidence: ${standings.length}`,
              `Evidence: ${certifiedTrials} certified (trial-balanced-24-v2) · ` +
                `${legacyTrials} legacy pilot · ${suspectTrials} suspect engine-clock`,
            ];
            if (certifiedTrials === 0 && legacyTrials > 0) {
              lines.push(
                '  NOTE: all evidence below is historical pilot data — unbalanced seat',
                '  rotation (focal pinned to seat 1) and pre-classification clock handling.',
                '  Treat rankings as screening signals, not certified measurements.',
              );
            }
            if (standings.some((standing) => standing.opponent.games > 0)) {
              lines.push(
                '  NOTE: provenance labels (class · key · tested revision · runtime · pilot era)',
                '  identify the producing focal cohort that played each game. An opponent',
                "  deck's appearances never carry its own revision as a tested identity.",
              );
            }
            let currentPack = '';
            for (const standing of standings) {
              if (standing.packId !== currentPack) {
                currentPack = standing.packId;
                lines.push(`\nPack ${currentPack}:`);
              }
              const rate = (tally: { wins: number; losses: number; draws: number }): string => {
                const resolved = tally.wins + tally.losses + tally.draws;
                return resolved === 0
                  ? '  —'
                  : `${((tally.wins / resolved) * 100).toFixed(0)}% of ${resolved}`;
              };
              // A deck with more than one provenance partition under the
              // same pack carries incompatible evidence; tag each row so
              // readers never sum across them.
              const split =
                (partitionsPerDeck.get(`${standing.packId}\u0000${standing.deckId}`) ?? 0) > 1;
              const tag = split
                ? ` [${standing.evidenceClass ?? 'legacy'}${
                    standing.compatibilityKey === null
                      ? ''
                      : ` · key …${standing.compatibilityKey.slice(-6)}`
                  }${
                    standing.focalRevisionId === null
                      ? ''
                      : ` · tested rev ${standing.focalRevisionId.slice(0, 8)}`
                  }]`
                : '';
              lines.push(
                `  ${standing.deckName}${tag}\n` +
                  `    as focal:    ${standing.focal.wins}W/${standing.focal.losses}L/${standing.focal.draws}D` +
                  ` (${rate(standing.focal)}) · ${standing.focal.timeouts} timeouts · ${standing.focal.errors} errors\n` +
                  `    as opponent (appearances, not focal games): ` +
                  `${standing.opponent.wins}W/${standing.opponent.losses}L/${standing.opponent.draws}D` +
                  ` (${rate(standing.opponent)})`,
              );
            }
            print(lines.join('\n'));
          }
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}

function registerGauntletExperimentCommands(program: Command, gauntlet: Command): void {
  type FocalFlags = { focalArm?: string; focalLauncher?: string; focalRecipes?: string };
  const withFocalOptions = (command: Command): Command =>
    command
      .option('--focal-arm <arm>', 'use the isolated focal launcher: stock or custom')
      .option(
        '--focal-launcher <jar>',
        'compiled companion launcher jar (required with --focal-arm)',
      )
      .option('--focal-recipes <tsv>', 'frozen reviewed recipe file (custom arm only)');

  const configureAdapter = (config: ReturnType<typeof loadConfig>, opts: FocalFlags) => {
    const base = {
      forgeHome: config.gauntlet.forgeHome || undefined,
      forgeJar: config.gauntlet.forgeJar || undefined,
      memoryMb: config.gauntlet.memoryMb,
      activeProcessors: config.gauntlet.forgeActiveProcessors || undefined,
      aiProfile: config.gauntlet.aiProfile || undefined,
      aiMonteCarlo: config.gauntlet.aiMonteCarlo,
    };
    if (
      opts.focalArm === undefined &&
      opts.focalLauncher === undefined &&
      opts.focalRecipes === undefined
    ) {
      return { adapter: new ForgeSimAdapter(base), focal: undefined };
    }
    if (
      (opts.focalArm !== 'stock' && opts.focalArm !== 'custom') ||
      opts.focalLauncher === undefined
    ) {
      throw invalidInput(
        'focal execution requires --focal-arm stock|custom and --focal-launcher <jar>',
      );
    }
    const focal = new ForgeFocalAdapter({
      ...base,
      arm: opts.focalArm,
      launcherJar: opts.focalLauncher,
      recipeFile: opts.focalRecipes,
    });
    return { adapter: focal, focal };
  };

  withFocalOptions(
    gauntlet
      .command('enqueue')
      .description(
        'Create or extend durable experiments (slot ledger; the worker pool executes them).\n' +
          'Explicit collection mode: qualified admission runs the readiness/preflight gates and\n' +
          'refuses before any work commits; exploratory enqueues visibly preliminary work that is\n' +
          'never qualification evidence',
      )
      .option('--all', 'enqueue every eligible personal deck in the archive', false)
      .option('--deck <id>', 'enqueue one deck (deck id, "import:<localKey>", or local key)')
      .requiredOption('--pack <packId>', 'benchmark pack id (manifest in the packs directory)')
      .requiredOption('--games <n>', 'target games per archetype (allocation; extendable later)')
      .requiredOption(
        '--mode <mode>',
        "explicit collection mode: 'qualified' (readiness/preflight gates) or 'exploratory' (visibly preliminary)",
      )
      .option(
        '--allow-bracket-mismatch',
        'enqueue decks whose label mismatches the pack bracket (exploratory only)',
        false,
      )
      .option(
        '--allow-draft',
        'accept a draft-ruleset audit for eligibility (exploratory only)',
        false,
      )
      .option('--json', 'machine-readable report on stdout', false),
  ).action((options) =>
    runCommand(() => {
      const opts = options as FocalFlags & {
        all: boolean;
        deck?: string;
        pack: string;
        games: string;
        mode: string;
        allowBracketMismatch: boolean;
        allowDraft: boolean;
        json: boolean;
      };
      const mode = opts.mode;
      if (mode !== 'qualified' && mode !== 'exploratory') {
        throw invalidInput(`--mode must be "qualified" or "exploratory", got "${opts.mode}"`);
      }
      if (mode === 'qualified' && (opts.allowDraft || opts.allowBracketMismatch)) {
        throw invalidInput(
          '--allow-draft/--allow-bracket-mismatch are exploratory fences; a qualified collection requires verified legality and a matching bracket',
        );
      }
      if (!opts.all && opts.deck === undefined) {
        throw invalidInput('enqueue needs --all or --deck <id>');
      }
      if (
        opts.all &&
        (opts.focalArm !== undefined ||
          opts.focalLauncher !== undefined ||
          opts.focalRecipes !== undefined)
      ) {
        throw invalidInput('focal launcher enqueue requires one explicit --deck, not --all');
      }
      const requestedGames = Number.parseInt(opts.games, 10);
      if (!Number.isInteger(requestedGames) || requestedGames <= 0) {
        throw invalidInput(`--games must be a positive integer, got "${opts.games}"`);
      }
      // Ragged seat-cycle groups produce tiny engine batches whose per-batch
      // JVM boot cost dominates wall time; align the allocation to the
      // 24-permutation cycle and say so.
      const targetGames = nextSeatCycleCount(requestedGames);
      if (targetGames !== requestedGames) {
        diagnostic(
          `--games ${String(requestedGames)} rounded up to ${String(targetGames)} per archetype: a multiple of the 24-seat permutation cycle keeps engine batches full`,
        );
      }
      const config = loadConfig(program.opts<{ db?: string }>().db);
      if (!config.gauntlet.enabled) {
        throw providerBlocked(
          'GAUNTLET_ENABLED=false: simulation runs the pinned engine locally; set GAUNTLET_ENABLED=true to allow it',
        );
      }
      const manifestPath = path.join(config.gauntlet.packsDir, `${opts.pack}.json`);
      const manifestOutcome = readPackManifest(manifestPath);
      if ('error' in manifestOutcome) {
        throw invalidInput(`pack "${opts.pack}": ${manifestOutcome.error}`);
      }
      if (manifestOutcome.manifest.seatPolicy !== 'trial-balanced-24-v2') {
        throw invalidInput(
          `pack "${opts.pack}" uses legacy seat policy "${manifestOutcome.manifest.seatPolicy}"; enqueue needs a trial-balanced-24-v2 pack`,
        );
      }
      const loaded = loadRuleset(config.rulesetsDir, config.rulesetId);
      // Custom-binding syntax is validated before ANY handle is opened, in
      // both modes: a garbage recipe TSV must refuse at enqueue time, never
      // materialize work whose rejection waits for Java worker startup
      // (QUAL-SCR-014).
      const requestedRecipes = loadRequestedPilotRecipes(
        (opts.focalArm as 'stock' | 'custom' | undefined) ?? null,
        opts.focalRecipes ?? null,
      );
      if (mode === 'qualified') {
        if (!loaded.verified) {
          throw invalidInput(
            `qualified collection requires a verified ruleset; "${loaded.ruleset.id}" is a ${loaded.ruleset.status} ruleset awaiting human review`,
          );
        }
        // Qualified admission runs entirely on the genuine read-only
        // boundary: eligibility, exact-revision readiness, the actual pod
        // and the requested runtime/binding identities are all checked
        // BEFORE any write handle is opened, so a refused request commits
        // no pack registration, experiment or slot.
        const readOnly = openDatabaseReadOnly(config.databasePath);
        let admissionSummaries: string[] = [];
        try {
          const focalArm = opts.focalArm as 'stock' | 'custom' | undefined;
          // One identity resolution for the whole invocation: the requested
          // install's actual bytes are bound before any deck is evaluated
          // and before any write handle is opened, so a refusal commits
          // nothing and no fresh ledger identity can repair the fence.
          const requested = resolveRequestedRuntimeIdentities({
            forgeHome: config.gauntlet.forgeHome || undefined,
            forgeJar: config.gauntlet.forgeJar || undefined,
            focalArm: focalArm ?? null,
            launcherJar: opts.focalLauncher ?? null,
            recipesDigest: requestedRecipes?.digest ?? null,
            bindQualifiedIdentities: true,
          });
          const deckNames = new Map(listDecks(readOnly.db).map((deck) => [deck.id, deck.name]));
          const pod = buildPodContext(readOnly, manifestOutcome.manifest, deckNames);
          const inputs = loadAdmissionInputs(
            config.gauntlet.reviewsDir,
            config.gauntlet.readinessEvidencePath,
          );
          const candidateRows = opts.all
            ? listDecks(readOnly.db).filter((deck) => deck.currentRevisionId !== null)
            : [resolveDeckRow(readOnly, opts.deck ?? '')].filter(
                (row): row is NonNullable<typeof row> => row !== null,
              );
          if (candidateRows.length === 0) {
            throw invalidInput(`deck not found: ${opts.deck ?? '(no candidates)'}`);
          }
          const refusals: string[] = [];
          for (const deckRow of candidateRows) {
            const evaluated = evaluateDeckCollectionAdmission(readOnly, deckRow, pod, inputs, {
              mode: 'qualified',
              loaded,
              manifest: manifestOutcome.manifest,
              packDigest: manifestOutcome.digest,
              allowDraft: false,
              allowBracketMismatch: false,
              focalArm: focalArm ?? null,
              requestedLauncherSha256: requested.launcherSha256,
              requestedRecipesDigest: requested.recipesDigest,
              requestedEngineJarSha256: requested.engineJarSha256,
              requestedResourcesDigest: requested.resourcesDigest,
              requestedAdapterVersion: requested.adapterVersion,
              requestedEngineBuildMatchesPin: requested.engineBuildMatchesPin,
            });
            admissionSummaries = [
              ...admissionSummaries,
              `${deckRow.name}: ${evaluated.admission.admitted ? 'admitted' : 'refused'} ` +
                `(readiness ${evaluated.readiness.status}, pod-resolved ${evaluated.admission.effectiveStatus})`,
            ];
            if (!evaluated.eligibility.ok) {
              refusals.push(`${deckRow.name}: ${evaluated.eligibility.reason ?? 'ineligible'}`);
            }
            if (!evaluated.admission.admitted) {
              for (const blocker of evaluated.admission.blockers) {
                refusals.push(`${deckRow.name}: [${blocker.code}] ${blocker.detail}`);
              }
            }
            // Focal applicability of the requested custom binding, checked
            // on the read-only open like every other qualified gate: a
            // focal-unmatched TSV refuses here instead of materializing
            // slots the Java worker would reject at startup.
            if (requestedRecipes !== null) {
              const focalDeck = loadGauntletDeck(readOnly.db, deckRow.id);
              const refusal = pilotRecipesRefusal(requestedRecipes, focalDeck);
              if (refusal !== null) {
                refusals.push(`${deckRow.name}: ${refusal}`);
              }
            }
          }
          for (const warning of pod.snapshotWarnings) {
            refusals.push(warning);
          }
          if (refusals.length > 0) {
            throw invalidInput(
              `qualified collection refused before any work committed (${String(refusals.length)} gate failure(s); no pack, experiment or slot was written):\n` +
                refusals.map((refusal) => `  - ${refusal}`).join('\n'),
            );
          }
        } finally {
          closeDatabase(readOnly);
        }
        if (!opts.json) {
          for (const summary of admissionSummaries) {
            print(`  admission: ${summary}`);
          }
        }
      } else if (!loaded.verified && !opts.allowDraft) {
        throw invalidInput(
          `ruleset "${loaded.ruleset.id}" is a ${loaded.ruleset.status} ruleset awaiting human review; pass --allow-draft to proceed anyway`,
        );
      }
      const { adapter, focal: focalAdapter } = configureAdapter(config, opts);
      const binding = focalAdapter?.focalExecution;
      if (
        requestedRecipes !== null &&
        binding?.pilotProfile !== `focal:custom:${requestedRecipes.digest}`
      ) {
        throw invalidInput(
          'the focal recipe file changed after validation; retry with a stable file',
        );
      }
      const handle = openDatabase(config.databasePath);
      try {
        const adapterVersion = binding?.adapterVersion ?? SIMULATION_ADAPTER_VERSION;
        const pilotProfile = binding?.pilotProfile ?? (config.gauntlet.aiProfile || 'default');
        const candidates = opts.all
          ? listDecks(handle.db).filter((deck) => deck.currentRevisionId !== null)
          : [resolveDeckRow(handle, opts.deck ?? '')].filter(
              (row): row is NonNullable<typeof row> => row !== null,
            );
        if (candidates.length === 0) {
          throw invalidInput(`deck not found: ${opts.deck ?? '(no candidates)'}`);
        }
        // Exploratory enqueues get the same pre-write custom-binding check:
        // the refusal lands before any pack/experiment/slot write, so no
        // slots exist whose rejection waits for Java worker startup.
        if (requestedRecipes !== null) {
          for (const deckRow of candidates) {
            const focalDeck = loadGauntletDeck(handle.db, deckRow.id);
            const refusal = pilotRecipesRefusal(requestedRecipes, focalDeck);
            if (refusal !== null) {
              throw invalidInput(
                `custom focal collection refused before any work committed (${deckRow.name}: ${refusal})`,
              );
            }
          }
        }
        registerBenchmarkPack(handle.db, {
          id: manifestOutcome.manifest.packId,
          name: manifestOutcome.manifest.name,
          digest: manifestOutcome.digest,
          seatPolicy: manifestOutcome.manifest.seatPolicy,
          createdAt: new Date().toISOString(),
          scenarios: manifestOutcome.manifest.scenarios.map((scenario) => ({
            slug: scenario.slug,
            archetype: scenario.archetype,
            opponentDeckIds: scenario.opponents.map((ref) => ref.deckId),
            opponents: scenario.opponents.map((ref) => ({
              deckId: ref.deckId,
              revisionId: ref.revisionId,
              functionalHash: ref.functionalHash,
            })),
          })),
        });
        const scenarios = listBenchmarkScenarios(handle.db, manifestOutcome.manifest.packId);
        const now = new Date().toISOString();
        const rulesProfile = {
          rulesetId: loaded.ruleset.id,
          rulesetDigest: loaded.ruleset.digest,
          rulesetStatus: loaded.ruleset.status,
          allowDraft: opts.allowDraft,
        };
        const enqueued: Array<Record<string, unknown>> = [];
        const skipped: Array<Record<string, unknown>> = [];
        for (const deckRow of candidates) {
          const decision = evaluateDeckEligibility(
            handle,
            deckRow,
            loaded,
            manifestOutcome.manifest.bracket,
            {
              allowDraft: opts.allowDraft,
              allowBracketMismatch: opts.allowBracketMismatch,
              packId: opts.pack,
            },
          );
          for (const warning of decision.warnings) {
            diagnostic(warning);
          }
          if (!decision.ok) {
            skipped.push({ deckId: deckRow.id, name: deckRow.name, reason: decision.reason });
            continue;
          }
          const focal = loadGauntletDeck(handle.db, deckRow.id);
          const experimentKey = computeGauntletExperimentKey({
            packId: manifestOutcome.manifest.packId,
            packDigest: manifestOutcome.digest,
            focalFunctionalHash: focal.functionalHash,
            engineBuild: adapter.engineLocation.jarVersion ?? 'unknown',
            seatPolicy: manifestOutcome.manifest.seatPolicy,
            timeLimitPerGameMs: config.gauntlet.timeLimitPerGameMs,
            rulesProfile,
            adapterVersion,
            pilotProfile,
            pilotMonteCarlo: config.gauntlet.aiMonteCarlo,
            collectionMode: mode,
            // Qualified collections freeze the exact owned subject even on
            // the default arm: a same-hash deck must never extend another
            // frozen experiment (QUAL-SCR-016). Focal launcher eras keep
            // their v4-era subject binding; exploratory keys are unchanged.
            ...(mode === 'qualified' || binding !== undefined
              ? { focalIdentity: { deckId: focal.deckId, revisionId: focal.revisionId } }
              : {}),
          });
          const { experiment, created } = findOrCreateExperiment(handle.db, {
            packId: manifestOutcome.manifest.packId,
            packDigest: manifestOutcome.digest,
            focalDeckId: deckRow.id,
            focalRevisionId: focal.revisionId,
            focalFunctionalHash: focal.functionalHash,
            engineBuild: adapter.engineLocation.jarVersion ?? 'unknown',
            engineHome: adapter.engineLocation.home,
            seatPolicy: manifestOutcome.manifest.seatPolicy,
            timeLimitPerGameMs: config.gauntlet.timeLimitPerGameMs,
            rulesProfile,
            adapterVersion,
            pilotProfile,
            pilotMc: config.gauntlet.aiMonteCarlo,
            collectionMode: mode,
            experimentKey,
            targetGamesPerArchetype: targetGames,
            now,
          });
          const slotsInserted = ensureExperimentSlots(handle.db, experiment, scenarios, now);
          enqueued.push({
            experimentId: experiment.id,
            deckId: deckRow.id,
            deckName: deckRow.name,
            created,
            targetGamesPerArchetype: experiment.targetGamesPerArchetype,
            slotsInserted,
          });
        }
        const summary = {
          schemaVersion: 1,
          command: 'gauntlet-enqueue',
          ok: true,
          packId: manifestOutcome.manifest.packId,
          // The explicit collection mode travels with the request, the
          // experiment key and the persisted row: exploratory work can
          // never be silently relabeled qualified.
          mode,
          targetGamesPerArchetype: targetGames,
          enqueued,
          skipped,
        };
        if (opts.json) {
          printJson(summary);
        } else {
          const lines = [
            `Pack ${summary.packId}: target ${String(targetGames)} games/archetype · mode ${mode}` +
              (mode === 'exploratory' ? ' (preliminary; never qualification evidence)' : ''),
            ...enqueued.map(
              (row) =>
                `  ✓ ${String(row.deckName)} — experiment ${String(row.experimentId).slice(0, 8)} ` +
                `(target ${String(row.targetGamesPerArchetype)}/archetype, +${String(row.slotsInserted)} slots${row.created ? ', created' : ', extended'})`,
            ),
            ...skipped.map((row) => `  ✗ ${String(row.name)} — ${String(row.reason)}`),
          ];
          print(lines.join('\n'));
        }
        return 0;
      } finally {
        closeDatabase(handle);
      }
    }),
  );

  withFocalOptions(
    gauntlet
      .command('worker')
      .description('Run the global experiment worker pool (drains the slot queue, then exits)')
      .option('--parallel <n>', 'engine-process cap (default GAUNTLET_MAX_PARALLEL_BATCHES)')
      .option('--batch-size <n>', 'max slots per engine batch (default GAUNTLET_GAMES_PER_BATCH)')
      .option('--poll <ms>', 'poll interval when the queue is empty (default 5000)')
      .option('--no-drain', 'keep polling forever instead of exiting on an empty queue')
      .option('--json', 'machine-readable report on stdout', false),
  ).action((options) =>
    runCommand(async () => {
      const opts = options as FocalFlags & {
        parallel?: string;
        batchSize?: string;
        poll?: string;
        drain: boolean;
        json: boolean;
      };
      const config = loadConfig(program.opts<{ db?: string }>().db);
      if (!config.gauntlet.enabled) {
        throw providerBlocked(
          'GAUNTLET_ENABLED=false: simulation runs the pinned engine locally; set GAUNTLET_ENABLED=true to allow it',
        );
      }
      let parallel = config.gauntlet.maxParallelBatches;
      if (opts.parallel !== undefined) {
        const parsed = Number.parseInt(opts.parallel, 10);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw invalidInput(`--parallel must be a positive integer, got "${opts.parallel}"`);
        }
        parallel = parsed;
      }
      let batchSize = config.gauntlet.gamesPerBatch;
      if (opts.batchSize !== undefined) {
        const parsed = Number.parseInt(opts.batchSize, 10);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw invalidInput(`--batch-size must be a positive integer, got "${opts.batchSize}"`);
        }
        batchSize = parsed;
      }
      let pollIntervalMs = 5_000;
      if (opts.poll !== undefined) {
        const parsed = Number.parseInt(opts.poll, 10);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw invalidInput(`--poll must be a positive integer, got "${opts.poll}"`);
        }
        pollIntervalMs = parsed;
      }
      const handle = openDatabase(config.databasePath);
      try {
        const { adapter, focal } = configureAdapter(config, opts);
        if (focal !== undefined) {
          if (opts.batchSize !== undefined && batchSize !== 1) {
            throw invalidInput('the focal launcher needs --batch-size 1');
          }
          batchSize = 1;
        }
        const controller = new AbortController();
        let interrupted = false;
        const onSignal = (): void => {
          if (interrupted) {
            process.exit(130);
          }
          interrupted = true;
          controller.abort();
        };
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
        try {
          const pilotProfile =
            focal?.focalExecution.pilotProfile ?? (config.gauntlet.aiProfile || 'default');
          const pilotMc = config.gauntlet.aiMonteCarlo;
          const mismatched = countPilotMismatchedExperiments(handle.db, {
            profile: pilotProfile,
            mc: pilotMc,
            ...(focal === undefined ? {} : { adapterVersion: focal.focalExecution.adapterVersion }),
          });
          if (mismatched > 0) {
            diagnostic(
              `warning: ${mismatched} active experiment(s) belong to a different AI pilot era ` +
                `(worker pilot ${pilotProfile}, Monte Carlo ${pilotMc}); ` +
                'this worker will not drain them',
            );
          }
          focal?.prepare();
          const result = await runExperimentWorker(handle, adapter, {
            parallel,
            batchSize,
            drain: opts.drain,
            signal: controller.signal,
            runDir: config.gauntlet.runsDir,
            pollIntervalMs,
            pilotProfile,
            pilotMc,
            onWarning: diagnostic,
          });
          if (opts.json) {
            printJson({ schemaVersion: 1, command: 'gauntlet-worker', ok: true, ...result });
          } else {
            print(
              `worker finished (${result.stoppedBecause}): ${String(result.batchesRun)} batches, ` +
                `${String(result.slotsRecorded)} slots recorded, ` +
                `${String(result.slotsRequeued)} requeued, ${String(result.slotsFailed)} failed`,
            );
          }
          return 0;
        } finally {
          process.off('SIGINT', onSignal);
          process.off('SIGTERM', onSignal);
          focal?.dispose();
        }
      } finally {
        closeDatabase(handle);
      }
    }),
  );

  const requireExperiment = (handle: DatabaseHandle, id: string) => {
    const experiment = getExperiment(handle.db, id);
    if (experiment === undefined) {
      throw invalidInput(`experiment not found: ${id}`);
    }
    return experiment;
  };

  gauntlet
    .command('status')
    .description(
      'Experiment progress: verified planned-versus-natural coverage, materialized ledger counts, focal-perspective outcomes, throughput, ETA',
    )
    .argument('[experiment-id]', 'experiment id (omit for a list of all experiments)')
    .option('--json', 'machine-readable report on stdout', false)
    .action((experimentIdArg, options) =>
      runCommand(() => {
        const opts = options as { json: boolean };
        const experimentId = (experimentIdArg ?? '') as string;
        const config = loadConfig(program.opts<{ db?: string }>().db);
        // Genuine read-only open: no creation, journal change, migration or
        // classification backfill.
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          if (experimentId === undefined || experimentId === '') {
            const experiments = listExperiments(handle.db);
            const names = new Map(listDecks(handle.db).map((deck) => [deck.id, deck.name]));
            const rows = experiments.map((experiment) => {
              const progress = experimentProgress(handle.db, experiment.id);
              return {
                experimentId: experiment.id,
                deckName: names.get(experiment.focalDeckId ?? '') ?? experiment.focalDeckId,
                packId: experiment.packId,
                status: experiment.status,
                collectionMode: effectiveCollectionMode(experiment.collectionMode),
                priority: experiment.priority,
                target: experiment.targetGamesPerArchetype,
                resolved: progress?.slots.resolved ?? 0,
                pending: progress?.slots.pending ?? 0,
                failed: progress?.slots.failed ?? 0,
              };
            });
            if (opts.json) {
              const report: GauntletStatusListReport = {
                schemaVersion: GAUNTLET_STATUS_LIST_REPORT_VERSION,
                command: 'gauntlet-status',
                ok: true,
                experiments: rows,
                warnings: [],
              };
              printJson(report);
            } else {
              print(
                rows
                  .map(
                    (row) =>
                      `${row.experimentId.slice(0, 8)} ${String(row.deckName)} [${row.status}] ` +
                      `mode:${row.collectionMode} p${String(row.priority)} — ` +
                      `${String(row.resolved)}/${String(row.target)} resolved/archetype ` +
                      `(+${String(row.pending)} pending, ${String(row.failed)} failed)`,
                  )
                  .join('\n'),
              );
            }
            return 0;
          }
          const progress = experimentProgress(handle.db, experimentId);
          if (progress === null) {
            throw invalidInput(`experiment not found: ${experimentId}`);
          }
          // Planned allocation comes from the persisted registered pack and
          // scenario metadata, verified against the recorded digest/seat
          // policy — never from rounding materialized rows over the target.
          const plan = verifiedExperimentPlan(handle.db, progress.experiment);
          const warnings: string[] = [];
          if (plan.coverage === null) {
            warnings.push(
              `planned allocation unknown: ${plan.unknownReason ?? 'unverified'}; ` +
                'the scenario count is not guessed from materialized rows',
            );
          }
          const etaHours =
            progress.resolvedLastHour > 0
              ? Math.round((progress.slots.pending / progress.resolvedLastHour) * 10) / 10
              : null;
          const collectionMode = effectiveCollectionMode(progress.experiment.collectionMode);
          const report: GauntletStatusDetailReport = {
            schemaVersion: GAUNTLET_STATUS_REPORT_VERSION,
            command: 'gauntlet-status',
            ok: true,
            experimentId: progress.experiment.id,
            deckId: progress.experiment.focalDeckId,
            packId: progress.experiment.packId,
            experimentKey: progress.experiment.experimentKey,
            status: progress.experiment.status,
            collectionMode,
            targetGamesPerArchetype: progress.experiment.targetGamesPerArchetype,
            scenarios: plan.scenarioCount,
            slots: progress.slots,
            coverage: plan.coverage,
            outcomes: progress.outcomes,
            seatCoverage: progress.seatCoverage,
            resolvedLastHour: progress.resolvedLastHour,
            etaHours,
            warnings,
          };
          if (opts.json) {
            printJson(report);
          } else {
            const lines = [
              `experiment ${progress.experiment.id.slice(0, 8)} [${progress.experiment.status}]`,
              `  collection mode: ${collectionMode}` +
                (collectionMode === 'exploratory'
                  ? ' — preliminary work; results are never qualification evidence'
                  : collectionMode === 'qualified'
                    ? ' — admitted under the readiness/preflight gates at enqueue'
                    : collectionMode === 'ledger-era'
                      ? ' — created before collection modes existed; ledger-era labels are history, not pilot qualification'
                      : ' — recorded mode is unrecognized; treated as unknown, never as qualification'),
            ];
            if (plan.coverage === null || plan.scenarioCount === null) {
              lines.push(
                '  planned allocation: unknown — ' +
                  (plan.unknownReason ?? 'unverified') +
                  '; the scenario count is not guessed from materialized rows',
              );
            } else {
              lines.push(
                `  planned allocation: ${String(plan.coverage.totals.planned)} planned slots` +
                  ` over ${String(plan.scenarioCount)} registered scenario(s),` +
                  ' verified against the pack digest/seat policy',
              );
              lines.push(...formatCoverageLines(plan.coverage, '  '));
            }
            lines.push(
              `  materialized ledger rows: ${String(progress.slots.total)}` +
                ` (${String(progress.slots.resolved)} resolved, ${String(progress.slots.pending)} pending,` +
                ` ${String(progress.slots.leased)} leased, ${String(progress.slots.failed)} failed)` +
                ' — materialized rows are never called planned work',
            );
            lines.push(
              `  outcomes (focal perspective): ${String(progress.outcomes.wins)}W/${String(progress.outcomes.losses)}L/${String(progress.outcomes.draws)}D` +
                ` · ${String(progress.outcomes.timeouts)} timeouts · ${String(progress.outcomes.errors)} errors\n` +
                `  throughput: ${String(progress.resolvedLastHour)} resolved/hour` +
                (etaHours === null
                  ? ' (no recent throughput; ETA unknown)'
                  : ` · ETA ~${String(etaHours)}h`),
            );
            for (const warning of report.warnings) lines.push(`  NOTE: ${warning}`);
            print(lines.join('\n'));
          }
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );

  gauntlet
    .command('pause')
    .description('Pause an experiment (workers stop claiming its slots; active batches finish)')
    .argument('<experiment-id>')
    .action((experimentIdArg) =>
      runCommand(() => {
        const experimentId = experimentIdArg as string;
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabase(config.databasePath);
        try {
          requireExperiment(handle, experimentId);
          setExperimentStatus(handle.db, experimentId, 'paused', new Date().toISOString());
          print(`paused experiment ${experimentId.slice(0, 8)}`);
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );

  gauntlet
    .command('resume')
    .description('Resume a paused experiment')
    .argument('<experiment-id>')
    .action((experimentIdArg) =>
      runCommand(() => {
        const experimentId = experimentIdArg as string;
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabase(config.databasePath);
        try {
          requireExperiment(handle, experimentId);
          setExperimentStatus(handle.db, experimentId, 'active', new Date().toISOString());
          print(`resumed experiment ${experimentId.slice(0, 8)}`);
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );

  gauntlet
    .command('cancel')
    .description('Cancel an experiment (resolved results are preserved; pending slots abandoned)')
    .argument('<experiment-id>')
    .action((experimentIdArg) =>
      runCommand(() => {
        const experimentId = experimentIdArg as string;
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabase(config.databasePath);
        try {
          requireExperiment(handle, experimentId);
          setExperimentStatus(handle.db, experimentId, 'canceled', new Date().toISOString());
          print(`canceled experiment ${experimentId.slice(0, 8)}`);
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );

  gauntlet
    .command('prioritize')
    .description('Bump an experiment so workers claim its slots first')
    .argument('<experiment-id>')
    .action((experimentIdArg) =>
      runCommand(() => {
        const experimentId = experimentIdArg as string;
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabase(config.databasePath);
        try {
          requireExperiment(handle, experimentId);
          prioritizeExperiment(handle.db, experimentId, new Date().toISOString());
          print(`prioritized experiment ${experimentId.slice(0, 8)}`);
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );

  gauntlet
    .command('extend')
    .description('Extend an experiment to a larger allocation (adds only missing slots)')
    .argument('<experiment-id>')
    .requiredOption('--games <n>', 'new target games per archetype')
    .action((experimentIdArg, options) =>
      runCommand(() => {
        const opts = options as { games: string };
        const experimentId = experimentIdArg as string;
        const requestedGames = Number.parseInt(opts.games, 10);
        if (!Number.isInteger(requestedGames) || requestedGames <= 0) {
          throw invalidInput(`--games must be a positive integer, got "${opts.games}"`);
        }
        // Ragged seat-cycle groups produce tiny engine batches whose per-batch
        // JVM boot cost dominates wall time; align the allocation to the
        // 24-permutation cycle and say so.
        const targetGames = nextSeatCycleCount(requestedGames);
        if (targetGames !== requestedGames) {
          diagnostic(
            `--games ${String(requestedGames)} rounded up to ${String(targetGames)} per archetype: a multiple of the 24-seat permutation cycle keeps engine batches full`,
          );
        }
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabase(config.databasePath);
        try {
          const experiment = requireExperiment(handle, experimentId);
          if (targetGames < experiment.targetGamesPerArchetype) {
            throw invalidInput(
              `experiment target is already ${String(experiment.targetGamesPerArchetype)}; extension only grows`,
            );
          }
          const scenarios = listBenchmarkScenarios(handle.db, experiment.packId);
          setExperimentTarget(handle.db, experiment.id, targetGames, new Date().toISOString());
          const inserted = ensureExperimentSlots(
            handle.db,
            { ...experiment, targetGamesPerArchetype: targetGames },
            scenarios,
            new Date().toISOString(),
          );
          print(
            `experiment ${experiment.id.slice(0, 8)} extended to ${String(targetGames)}/archetype (+${String(inserted)} slots)`,
          );
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}

export function registerGauntlet(program: Command): void {
  const gauntlet = program
    .command('gauntlet')
    .description('Commander Gauntlet simulation benchmarks (GAUNTLET-PLAN.md)');
  registerGauntletDoctor(program, gauntlet);
  registerGauntletPacks(program, gauntlet);
  registerGauntletBenchmark(program, gauntlet);
  registerGauntletStandings(program, gauntlet);
  registerGauntletEvidence(program, gauntlet);
  registerGauntletPreview(program, gauntlet);
  registerGauntletReadiness(program, gauntlet);
  registerGauntletProposals(program, gauntlet);
  registerGauntletCompare(program, gauntlet);
  registerGauntletDiagnostics(program, gauntlet);
  registerGauntletExperimentCommands(program, gauntlet);
}
