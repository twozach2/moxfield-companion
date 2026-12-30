import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { computeGauntletCompetitiveIdentity } from '@moxfield-companion/analysis';
import { gauntletCompetitiveManifestSchema } from '@moxfield-companion/contracts';
import { invalidInput } from '@moxfield-companion/domain';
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

export function registerGauntletCompetitiveIdentity(gauntlet: Command): void {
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
}
