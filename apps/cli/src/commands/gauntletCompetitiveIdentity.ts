import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { computeGauntletCompetitiveIdentity } from '@moxfield-companion/analysis';
import {
  gauntletCompetitiveManifestSchema,
  gauntletCompetitiveMatchReportSchema,
} from '@moxfield-companion/contracts';
import { invalidInput, providerBlocked } from '@moxfield-companion/domain';
import { runCompetitiveGame } from '@moxfield-companion/simulation';
import { admitCompetitiveMatch } from '../competitiveMatchService.js';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';

function readManifest(file: string) {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw invalidInput(`cannot read competitive manifest: ${(error as Error).message}`);
  }
  const result = gauntletCompetitiveManifestSchema.safeParse(value);
  if (!result.success) {
    throw invalidInput(
      `invalid competitive manifest: ${result.error.issues.map(({ path, message }) => `${path.join('.') || 'manifest'}: ${message}`).join('; ')}`,
    );
  }
  return result.data;
}

export function registerGauntletCompetitiveCommands(program: Command, gauntlet: Command): void {
  gauntlet
    .command('competitive-identity')
    .description('Fingerprint a proposed four-seat competitive match; does not qualify or run it')
    .argument('<manifest>', 'path to a competitive match JSON manifest')
    .option('--json', 'machine-readable report on stdout', false)
    .action((file: string, opts: { json: boolean }) =>
      runCommand(() => {
        const report = computeGauntletCompetitiveIdentity(readManifest(file));
        if (opts.json) printJson(report);
        else {
          print(
            [
              `Competitive match proposal: ${report.matchKey}`,
              'Not runnable or qualified; deck revisions, reviews and runtime bytes are not verified here.',
              ...report.manifest.seats.map(
                ({ seat, deckId, revisionId, pilot }) =>
                  `  Seat ${seat}: ${deckId} @ ${revisionId} · ${pilot.arm} ${pilot.policyId}/${pilot.monteCarlo}`,
              ),
            ].join('\n'),
          );
        }
        return 0;
      }),
    );

  gauntlet
    .command('competitive-match')
    .description(
      'Run one game with four independently reviewed pilots, outside the reference ledger',
    )
    .argument('<manifest>', 'path to a competitive match JSON manifest')
    .requiredOption('--launcher <jar>', 'compiled competitive Forge launcher')
    .option('--recipes-dir <directory>', 'directory of exact recipes named <sha256>.tsv')
    .option('--json', 'machine-readable report on stdout', false)
    .action((file: string, opts: { launcher: string; recipesDir?: string; json: boolean }) =>
      runCommand(async () => {
        const config = loadConfig(program.opts<{ db?: string }>().db);
        if (!config.gauntlet.enabled) {
          throw providerBlocked(
            'GAUNTLET_ENABLED=false: set GAUNTLET_ENABLED=true to run a competitive match',
          );
        }
        const { manifest, matchKey } = computeGauntletCompetitiveIdentity(readManifest(file));
        const { decks, recipes } = admitCompetitiveMatch(
          manifest,
          config,
          opts.launcher,
          opts.recipesDir,
        );
        const outcome = await runCompetitiveGame({
          manifest,
          decks,
          recipes,
          forgeHome: config.gauntlet.forgeHome || undefined,
          forgeJar: config.gauntlet.forgeJar || undefined,
          launcherJar: opts.launcher,
          memoryMb: config.gauntlet.memoryMb,
          activeProcessors: config.gauntlet.forgeActiveProcessors || 2,
        });
        const report = gauntletCompetitiveMatchReportSchema.parse({
          schemaVersion: 1,
          command: 'gauntlet-competitive-match',
          league: 'competitive',
          matchKey,
          manifest,
          ok: outcome.endReason === 'natural',
          ...outcome,
        });
        if (opts.json) printJson(report);
        else if (report.endReason === 'watchdog')
          print(`Competitive match ${matchKey}: watchdog; no outcome`);
        else {
          const seat = manifest.seats.find((entry) => entry.seat === report.result.winnerSeat);
          const winner =
            seat === undefined
              ? 'draw'
              : `seat ${seat.seat} (${seat.deckId} @ ${seat.revisionId}) won`;
          print(`Competitive match ${matchKey}: ${winner} after ${report.result.turns} turns`);
        }
        return report.ok ? 0 : 3;
      }),
    );
}
