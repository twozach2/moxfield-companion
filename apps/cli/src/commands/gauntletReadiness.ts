import type { Command } from 'commander';
import {
  GAUNTLET_PILOT_TAXONOMY_VERSION,
  GAUNTLET_REVIEW_PACKET_REPORT_VERSION,
  type DeckReadinessRecord,
  type GauntletReadinessReport,
  type GauntletReviewPacketReport,
} from '@moxfield-companion/contracts';
import { incompleteData, invalidInput } from '@moxfield-companion/domain';
import {
  closeDatabase,
  openDatabaseReadOnly,
  type DatabaseHandle,
} from '@moxfield-companion/storage';
import { loadConfig } from '../config.js';
import {
  assertDeckReportSelectors,
  loadDeckCandidateInventory,
  resolveDeckReportSelections,
  type DeckReportSelection,
} from '../deckCandidateInventory.js';
import { print, printJson, runCommand } from '../io.js';
import { buildReadinessReport } from '../readinessService.js';

/**
 * Read-only `gauntlet readiness` (qualification milestone): one deck's
 * exact revision or the all-deck inventory, with stable sorted human/JSON
 * output. Opens the archive through the genuine read-only boundary (no
 * creation, migration, journal change or backfill), never edits reviews or
 * recipes, never enqueues, and never starts Forge or any provider.
 */

const STATUS_LABELS: Record<DeckReadinessRecord['status'], string> = {
  unreviewed: 'no applicable explicit review covers this exact revision',
  unsupported: 'the reviewed plan cannot pilot a pod win',
  partial: 'a supported terminal route exists, but verification gaps remain',
  qualified: 'review, identities, real fixture evidence and pod conditions all hold',
  stock_reviewed: 'scoped non-combo (stock) strategy reviewed',
};

function formatCandidateLine(record: DeckReadinessRecord['candidates'][number]): string {
  const features = record.features
    .slice(0, 3)
    .map((feature) => feature.name)
    .join(', ');
  return (
    `  - ${record.variantId} [combo ${record.comboId}] ${record.matchState}` +
    ` — ${String(record.requiredCards.length)} card(s)` +
    (record.templates.length > 0 ? `, ${String(record.templates.length)} template slot(s)` : '') +
    (features === '' ? '' : ` · features: ${features}`) +
    (record.matchState === 'complete'
      ? ''
      : record.missing.length > 0
        ? ` · missing: ${record.missing.map((piece) => piece.name).join(', ')}`
        : '')
  );
}

function buildReviewPacket(
  handle: DatabaseHandle,
  { deck, requestedRevisionId }: DeckReportSelection,
): GauntletReviewPacketReport {
  const inventory = loadDeckCandidateInventory(handle, deck, requestedRevisionId);
  const { dataset, functionalHash, revisionId } = inventory;
  if (revisionId === null || functionalHash === null || dataset === null) {
    throw incompleteData(
      'a review packet requires an exact deck revision and an active combo dataset',
    );
  }
  const unresolvedPlayableSlots = inventory.slots.filter(
    (slot) => slot.oracleId === null && (slot.board === 'mainboard' || slot.board === 'commanders'),
  ).length;
  const proposedExclusions: GauntletReviewPacketReport['proposedExclusions'] = [];
  const needsReview: GauntletReviewPacketReport['needsReview'] = [];
  for (const candidate of inventory.candidates) {
    // An unresolved slot might have a different name from the absent Oracle identity.
    if (
      unresolvedPlayableSlots > 0 ||
      (candidate.matchState !== 'missing-one' && candidate.matchState !== 'missing-many')
    ) {
      needsReview.push(candidate);
      continue;
    }
    const missing = candidate.missing.map((piece) =>
      piece.mustBeCommander ? `${piece.name} (required as commander)` : piece.name,
    );
    proposedExclusions.push({
      variantId: candidate.variantId,
      role: 'excluded',
      reason: `Exact revision cannot supply the required card(s) in sufficient quantity or required commander role: ${missing.join('; ')}`,
    });
  }
  return {
    schemaVersion: GAUNTLET_REVIEW_PACKET_REPORT_VERSION,
    command: 'gauntlet-review-packet',
    target: { deckId: deck.id, revisionId, functionalHash },
    deckName: deck.name,
    datasetDigest: dataset.digest,
    taxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
    unresolvedPlayableSlots,
    proposedExclusions,
    needsReview,
  };
}

function printReviewPacket(packet: GauntletReviewPacketReport, json: boolean): void {
  if (json) {
    printJson(packet);
    return;
  }
  const { target, proposedExclusions, needsReview, unresolvedPlayableSlots } = packet;
  print(
    [
      `Review packet (not approved) — ${packet.deckName} · ${target.revisionId} · ${target.functionalHash}`,
      `Dataset ${packet.datasetDigest} · ${packet.taxonomyVersion}`,
      `  ${String(proposedExclusions.length)} suggested exclusions · ${String(needsReview.length)} candidates need individual review`,
      ...(unresolvedPlayableSlots === 0
        ? []
        : [
            `  No exclusions proposed: ${String(unresolvedPlayableSlots)} unresolved mainboard or commander slot(s) may hide required cards.`,
          ]),
      ...needsReview.map(formatCandidateLine),
      'Use --json to copy accepted exclusions into an explicit review. This packet never qualifies a deck.',
    ].join('\n'),
  );
}

function formatDeckLines(record: DeckReadinessRecord): string[] {
  const lines = [
    `${record.deckName} (${record.deckId}) — revision ${record.revisionId ?? '(none)'}` +
      (record.functionalHash === null ? '' : ` · hash ${record.functionalHash.slice(0, 12)}…`) +
      `\n  status: ${record.status} — ${STATUS_LABELS[record.status]}`,
  ];
  lines.push(
    record.dataset === null
      ? '  dataset: none active (candidate knowledge unknown)'
      : `  dataset: ${record.dataset.datasetId} (v${record.dataset.version}, ${String(record.dataset.variantCount)} variants)`,
  );
  if (record.reviews.length === 0) {
    lines.push('  reviews: none on disk for this deck');
  } else {
    lines.push('  reviews:');
    for (const review of record.reviews) {
      lines.push(
        `  - ${review.reviewId} by ${review.reviewer} (${review.strategyIntent})` +
          (review.applied
            ? ' — applied'
            : review.rejected
              ? ` — rejected: ${review.reason ?? 'invalid'}`
              : ` — not applied: ${review.reason ?? 'out of scope'}`) +
          (review.targetRevisionId === null ? '' : ` [revision ${review.targetRevisionId}]`),
      );
    }
  }
  if (record.blockers.length > 0) {
    lines.push('  blockers:');
    for (const blocker of record.blockers) {
      lines.push(`  - [${blocker.code}] ${blocker.detail}`);
    }
  }
  if (record.podConditions.length > 0) {
    lines.push('  pod conditions:');
    for (const condition of record.podConditions) {
      lines.push(
        `  - ${condition.id} (${condition.kind} "${condition.name}", ${condition.scope}): ${condition.state} — ${condition.detail}`,
      );
    }
  }
  if (record.candidates.length === 0) {
    lines.push('  candidates: zero matched (a zero-candidate deck never implies stock competence)');
  } else {
    lines.push(`  candidates (${String(record.candidates.length)}):`);
    for (const candidate of record.candidates) {
      lines.push(formatCandidateLine(candidate));
    }
  }
  for (const warning of record.warnings) {
    lines.push(`  NOTE: ${warning}`);
  }
  return lines;
}

export function registerGauntletReadiness(program: Command, gauntlet: Command): void {
  gauntlet
    .command('readiness')
    .description(
      'Read-only readiness for an exact deck revision or every deck: rich local candidates,\n' +
        'explicit strategy/candidate review, real fixture evidence, identity staleness and pod\n' +
        'conditions. Never starts the engine, contacts providers, enqueues, or reviews anything',
    )
    .option('--deck <id>', 'deck id (or external id) to inspect; selects its current revision')
    .option('--revision <id>', 'exact revision id to inspect (requires --deck; must own it)')
    .option('--all', 'inspect every deck at its current revision (deterministic order)', false)
    .option(
      '--review-packet',
      'suggest exclusions for one exact deck without creating a review',
      false,
    )
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as {
          deck?: string;
          revision?: string;
          all: boolean;
          reviewPacket: boolean;
          json: boolean;
        };
        assertDeckReportSelectors(opts);
        if (opts.reviewPacket && opts.deck === undefined) {
          throw invalidInput('--review-packet requires --deck');
        }
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          const selections = resolveDeckReportSelections(handle, opts);
          const [selection] = selections;
          if (opts.reviewPacket && selection !== undefined) {
            printReviewPacket(buildReviewPacket(handle, selection), opts.json);
            return 0;
          }
          const report: GauntletReadinessReport = buildReadinessReport(
            handle,
            selections,
            {
              reviewsDir: config.gauntlet.reviewsDir,
              evidencePath: config.gauntlet.readinessEvidencePath,
            },
            opts.all ? 'all' : 'deck',
          );
          if (opts.json) {
            printJson(report);
            return 0;
          }
          const lines = [
            opts.all
              ? `gauntlet readiness — ${String(report.decks.length)} deck(s)`
              : 'gauntlet readiness — exact revision',
          ];
          for (const warning of report.warnings) {
            lines.push(`NOTE: ${warning}`);
          }
          for (const record of report.decks) {
            lines.push('', ...formatDeckLines(record));
          }
          print(lines.join('\n'));
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}
