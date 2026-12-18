import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { providerBlocked, invalidInput } from '@moxfield-companion/domain';
import type {
  GauntletBenchmarkReport,
  GauntletOutcome,
  GauntletPackManifest,
  GauntletPacksListReport,
  GauntletDoctorReport,
  GauntletPackSummary,
  GauntletStandingsReport,
} from '@moxfield-companion/contracts';
import { gauntletPackManifestSchema } from '@moxfield-companion/contracts';
import {
  ForgeSimAdapter,
  loadGauntletDeck,
  packManifestDigest,
  runBenchmark,
} from '@moxfield-companion/simulation';
import {
  closeDatabase,
  openDatabase,
  catalogStatus,
  getBenchmarkPack,
  listBenchmarkPacks,
  listDecks,
  listGauntletTrialJoins,
} from '@moxfield-companion/storage';
import { computeStandings } from '@moxfield-companion/analysis';
import { loadConfig } from '../config.js';
import { diagnostic, print, printJson, runCommand } from '../io.js';
import { loadRuleset } from '../rulesets.js';
import { estimateDeckBracket } from '@moxfield-companion/analysis';
import { auditDeckRow, type DeckAuditOutcome } from './audit.js';
import { resolveDeckRow } from '@moxfield-companion/sync';

/** Read and validate one pack manifest file; returns parse errors as text. */
function readPackManifest(
  filePath: string,
): { manifest: GauntletPackManifest; digest: string } | { error: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    return { error: `cannot read manifest ${(error as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { error: `manifest is not valid JSON: ${(error as Error).message}` };
  }
  const check = gauntletPackManifestSchema.safeParse(parsed);
  if (!check.success) {
    return {
      error: `manifest fails schema: ${check.error.issues.map((i) => i.path.join('.')).join(', ') || check.error.message}`,
    };
  }
  return { manifest: check.data, digest: packManifestDigest(raw) };
}

function listPackManifests(
  packsDir: string,
): Array<
  { file: string; manifest: GauntletPackManifest; digest: string } | { file: string; error: string }
> {
  const results: Array<
    | { file: string; manifest: GauntletPackManifest; digest: string }
    | { file: string; error: string }
  > = [];
  let entries: string[] = [];
  if (fs.existsSync(packsDir)) {
    entries = fs.readdirSync(packsDir).filter((name) => name.endsWith('.json'));
  }
  for (const name of entries) {
    const filePath = path.join(packsDir, name);
    const outcome = readPackManifest(filePath);
    if ('error' in outcome) {
      results.push({ file: filePath, error: outcome.error });
    } else {
      results.push({ file: filePath, ...outcome });
    }
  }
  return results;
}

export function formatGauntletDoctorReport(report: GauntletDoctorReport): string {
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
    .description('Per-deck W/L/D across all recorded trials, split by evidence class and pack')
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as { json: boolean };
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabase(config.databasePath);
        try {
          const rows = listGauntletTrialJoins(handle.db).filter((row) => row.focalDeckId !== null);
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
            })),
          ).map((standing) => ({
            ...standing,
            deckName: names.get(standing.deckId) ?? standing.deckId,
          }));
          const legacyTrials = rows.filter((row) => row.scheduleVersion === null).length;
          const certifiedTrials = rows.length - legacyTrials;
          const suspectTrials = rows.filter((row) =>
            (row.qualityFlags ?? '').includes('suspect_engine_clock'),
          ).length;
          const report: GauntletStandingsReport = {
            schemaVersion: 1,
            command: 'gauntlet-standings',
            ok: true,
            standings,
            warnings: [],
          };
          if (opts.json) {
            printJson({ ...report, legacyTrials, certifiedTrials, suspectTrials });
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
              lines.push(
                `  ${standing.deckName}\n` +
                  `    as focal:    ${standing.focal.wins}W/${standing.focal.losses}L/${standing.focal.draws}D` +
                  ` (${rate(standing.focal)}) · ${standing.focal.timeouts} timeouts · ${standing.focal.errors} errors\n` +
                  `    as opponent: ${standing.opponent.wins}W/${standing.opponent.losses}L/${standing.opponent.draws}D` +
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

export function registerGauntlet(program: Command): void {
  const gauntlet = program
    .command('gauntlet')
    .description('Commander Gauntlet simulation benchmarks (GAUNTLET-PLAN.md)');
  registerGauntletDoctor(program, gauntlet);
  registerGauntletPacks(program, gauntlet);
  registerGauntletBenchmark(program, gauntlet);
  registerGauntletStandings(program, gauntlet);
}
