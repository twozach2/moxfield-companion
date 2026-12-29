import type { Command } from 'commander';
import type { BindingDecisionRecord, GauntletProposalsReport } from '@moxfield-companion/contracts';
import { invalidInput } from '@moxfield-companion/domain';
import { closeDatabase, openDatabaseReadOnly } from '@moxfield-companion/storage';
import { loadConfig } from '../config.js';
import {
  assertDeckReportSelectors,
  resolveDeckReportSelections,
} from '../deckCandidateInventory.js';
import { print, printJson, runCommand } from '../io.js';
import { buildProposalsReport } from '../proposalsService.js';

/**
 * Read-only `gauntlet proposals` (qualification milestone): inspectable
 * binding proposals from the one typed allowlisted mana-loop-to-funded-
 * counter-damage family, over the same genuine read-only database boundary
 * readiness uses. Never writes a recipe, never changes review, never
 * starts Forge or a provider, and never enqueues: generated output stays
 * proposed/unreviewed and is never executable or qualified.
 */

function formatRoleLine(record: BindingDecisionRecord): string[] {
  const proposal = record.proposal;
  if (proposal === null) {
    return [];
  }
  const roles = proposal.roles
    .map((role) => `${role.role} ${role.name} (${role.board} ×${String(role.quantity)})`)
    .join(' · ');
  return [
    `    roles: ${roles}`,
    `    funding: ${proposal.resources.funding.status} · evidence: ${proposal.evidenceState}` +
      (proposal.evidenceState === 'recorded'
        ? ` (${proposal.fixtureEvidence.map((row) => row.fixture).join(', ')})`
        : ''),
  ];
}

function formatDecisionLine(record: BindingDecisionRecord): string[] {
  const labels = record.classification.labels.map((label) => label.id).join(', ');
  const unknown = record.classification.unclassifiedFeatures
    .map((feature) => `${String(feature.featureId)}:${feature.name}`)
    .join(', ');
  const lines = [
    `  - ${record.variantId} [combo ${record.comboId}] ${record.decision}` +
      (labels === '' ? '' : ` · labels: ${labels}`) +
      (unknown === '' ? '' : ` · unclassified features: ${unknown}`),
  ];
  if (record.proposal !== null) {
    lines.push(
      `    proposal: ${record.proposal.familyId} (${record.proposal.handlerFamily}, ${record.proposal.loopFamily} → ${record.proposal.payoffFamily})` +
        ' — proposed/unreviewed, never executable or qualified',
    );
    lines.push(...formatRoleLine(record));
  }
  for (const reason of record.reasons) {
    lines.push(`    reason [${reason.code}]: ${reason.detail}`);
  }
  for (const warning of record.proposal?.warnings ?? []) {
    lines.push(`    NOTE: ${warning}`);
  }
  return lines;
}

function formatDeckLines(record: GauntletProposalsReport['decks'][number]): string[] {
  const lines = [
    `${record.deckName} (${record.deckId}) — revision ${record.revisionId ?? '(none)'}` +
      (record.functionalHash === null ? '' : ` · hash ${record.functionalHash.slice(0, 12)}…`),
  ];
  lines.push(
    record.dataset === null
      ? '  dataset: none active (candidate knowledge unknown)'
      : `  dataset: ${record.dataset.datasetId} (v${record.dataset.version}, ${String(record.dataset.variantCount)} variants)`,
  );
  if (record.candidates.length === 0) {
    lines.push(
      '  candidates: zero matched (no proposal without a candidate; never implies stock competence)',
    );
  } else {
    lines.push(`  candidates (${String(record.candidates.length)}):`);
    for (const candidate of record.candidates) {
      lines.push(...formatDecisionLine(candidate));
    }
  }
  for (const warning of record.warnings) {
    lines.push(`  NOTE: ${warning}`);
  }
  return lines;
}

export function registerGauntletProposals(program: Command, gauntlet: Command): void {
  gauntlet
    .command('proposals')
    .description(
      'Read-only inspectable binding proposals for an exact deck revision: deterministic\n' +
        'feature-ID classification plus the one typed allowlisted mana-loop-to-funded-counter-\n' +
        'damage family (existing Java/strict-TSV handlers). Output is proposed/unreviewed and\n' +
        'never executable or qualified: no recipe is written, review is unchanged, no engine\n' +
        'or provider starts, nothing is enqueued',
    )
    .option('--deck <id>', 'deck id (or external id) to inspect; selects its current revision')
    .option('--revision <id>', 'exact revision id to inspect (requires --deck; must own it)')
    .option('--all', 'inspect every deck at its current revision (deterministic order)', false)
    .option('--variant <id>', 'restrict the report to one candidate variant (requires --deck)')
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as {
          deck?: string;
          revision?: string;
          all: boolean;
          variant?: string;
          json: boolean;
        };
        if (opts.variant !== undefined && opts.deck === undefined) {
          throw invalidInput(
            '--variant requires --deck; a variant is always read through its owning deck',
          );
        }
        assertDeckReportSelectors(opts);
        if (opts.variant !== undefined && opts.all) {
          throw invalidInput('--variant and --all are conflicting selectors; pass one scope');
        }
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          const selections = resolveDeckReportSelections(handle, opts);
          const report: GauntletProposalsReport = buildProposalsReport(
            handle,
            selections,
            { evidencePath: config.gauntlet.readinessEvidencePath },
            opts.all ? 'all' : 'deck',
            opts.variant ?? null,
          );
          if (opts.json) {
            printJson(report);
            return 0;
          }
          const lines = [
            `gauntlet proposals — family ${report.familyId}` +
              ` (allowlist v${String(report.allowlistVersion)}, taxonomy ${report.taxonomyVersion})` +
              (opts.all ? ` — ${String(report.decks.length)} deck(s)` : ''),
          ];
          for (const warning of report.warnings) {
            lines.push(`NOTE: ${warning}`);
          }
          for (const record of report.decks) {
            lines.push('', ...formatDeckLines(record));
          }
          lines.push(
            '',
            'All proposals are proposed/unreviewed: never executable, never qualified, and they never change review, recipes or the archive.',
          );
          print(lines.join('\n'));
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}
