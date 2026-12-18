import type { Command } from 'commander';
import { BOARD_ORDER, invalidInput, notFound, type Board } from '@moxfield-companion/domain';
import type { DeckDiffReport, DeckShowReport, DeckSummary } from '@moxfield-companion/contracts';
import { diffRevisionSlots, printingLabel } from '@moxfield-companion/analysis';
import {
  boardTotals,
  getDeckDetail,
  getDeckSummary,
  resolveDeckRow,
  resolveRevisionRef,
} from '@moxfield-companion/sync';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  findPreviousRevisionId,
  getDeckMetadata,
  getRevision,
  getRevisionCards,
  listRevisionsChronologically,
  upsertDeckMetadata,
} from '@moxfield-companion/storage';
import type { NormalizedCardSlot } from '@moxfield-companion/domain';
import { print, printJson, runCommand } from '../io.js';
import { withDatabase } from '../context.js';

const BOARD_TITLES: Record<Board, string> = {
  commanders: 'Commanders',
  companions: 'Companions',
  mainboard: 'Mainboard',
  sideboard: 'Sideboard',
  maybeboard: 'Maybeboard',
  other: 'Other',
};

function deckLine(summary: DeckSummary): string {
  const bracket =
    summary.targetBracket === null ? '' : ` · target bracket ${summary.targetBracket}`;
  return (
    `${summary.name} (import:${summary.externalId})\n` +
    `format ${summary.format ?? '(none)'} · visibility ${summary.visibility} · status ${summary.status}` +
    ` · build ${summary.buildStatus}${bracket}`
  );
}

function cardLine(card: {
  quantity: number;
  rawName: string;
  setCode: string | null;
  collectorNumber: string | null;
  finish: string;
  language: string | null;
  oracleId: string | null;
}): string {
  const printing = printingLabel({
    setCode: card.setCode,
    collectorNumber: card.collectorNumber,
    finish: card.finish as NormalizedCardSlot['finish'],
    language: card.language,
  });
  const unresolved = card.oracleId === null ? '  [unresolved]' : '';
  return `  ${card.quantity}x ${card.rawName}  ${printing}${unresolved}`;
}

export function registerDeck(program: Command): void {
  const deck = program.command('deck').description('Show or diff a single deck');

  deck
    .command('show')
    .description('Show a full normalized deck list with board sections')
    .requiredOption('--id <id>', 'deck id, "import:<localKey>", or local key')
    .option(
      '--revision <ref>',
      'revision id, unique id prefix, or 1-based ordinal (default: current)',
    )
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as { id: string; revision?: string; json: boolean };
        return withDatabase(program, (handle) => {
          const row = resolveDeckRow(handle, opts.id);
          if (row === undefined) {
            throw notFound(`deck not found: ${opts.id}`);
          }
          const detail = getDeckDetail(handle, row, opts.revision);
          const summary = getDeckSummary(handle, row.id);
          const revision = detail.revision;
          const totals = boardTotals(detail.cards);
          const report: DeckShowReport = {
            schemaVersion: 1,
            command: 'deck-show',
            ok: true,
            deck: summary,
            revision:
              revision === null
                ? null
                : {
                    revisionId: revision.id,
                    observedAt: revision.observedAt,
                    sourceUpdatedAt: revision.sourceUpdatedAt,
                    functionalHash: revision.functionalHash,
                    printingHash: revision.printingHash,
                    completeness: revision.completeness as 'complete' | 'partial',
                  },
            totals: totals.map((total) => ({ ...total, board: total.board as Board })),
            cards: detail.cards.map((card) => ({
              board: card.board as Board,
              quantity: card.quantity,
              rawName: card.rawName,
              setCode: card.setCode,
              collectorNumber: card.collectorNumber,
              finish: card.finish as DeckShowReport['cards'][number]['finish'],
              language: card.language,
              oracleId: card.oracleId,
              printingId: card.printingId,
              unresolved: card.oracleId === null,
            })),
            warnings: detail.warnings,
          };
          if (opts.json) {
            printJson(report);
            return 0;
          }
          const lines: string[] = [deckLine(summary)];
          if (revision === null) {
            lines.push('No revisions yet (placeholder deck: contents missing)');
          } else {
            const index = listRevisionOrdinal(handle, row.id, revision.id);
            lines.push(
              `Revision ${index} · observed ${revision.observedAt}` +
                (revision.sourceUpdatedAt === null
                  ? ''
                  : ` · source updated ${revision.sourceUpdatedAt}`),
            );
            lines.push(
              `functional ${revision.functionalHash.slice(0, 12)} · printing ${revision.printingHash.slice(0, 12)}`,
            );
          }
          for (const board of BOARD_ORDER) {
            const boardCards = detail.cards.filter((card) => card.board === board);
            if (boardCards.length === 0) {
              continue;
            }
            const quantity = boardCards.reduce((sum, card) => sum + card.quantity, 0);
            lines.push('');
            lines.push(`${BOARD_TITLES[board]} (${boardCards.length} card(s), ${quantity} copies)`);
            for (const card of boardCards) {
              lines.push(cardLine(card));
            }
          }
          const mainCount = summary.mainCount;
          lines.push('');
          lines.push(`Main count (commanders + mainboard): ${mainCount}`);
          const unresolved = detail.cards.filter((card) => card.oracleId === null).length;
          if (unresolved > 0) {
            lines.push(
              `Unresolved identities: ${unresolved} (cannot be treated as verified until catalog resolution lands in M2)`,
            );
          }
          for (const warning of detail.warnings) {
            lines.push(`warning: ${warning}`);
          }
          print(lines.join('\n'));
          return 0;
        });
      }),
    );

  deck
    .command('diff')
    .description('Diff two revisions of a deck (default: previous vs current)')
    .requiredOption('--id <id>', 'deck id, "import:<localKey>", or local key')
    .option(
      '--from <ref>',
      'from revision (id, prefix, or 1-based ordinal; default: previous revision)',
    )
    .option('--to <ref>', 'to revision (id, prefix, or 1-based ordinal; default: current revision)')
    .option('--functional-only', 'hide printing-only (cosmetic) changes', false)
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as {
          id: string;
          from?: string;
          to?: string;
          functionalOnly: boolean;
          json: boolean;
        };
        return withDatabase(program, (handle) => {
          const row = resolveDeckRow(handle, opts.id);
          if (row === undefined) {
            throw notFound(`deck not found: ${opts.id}`);
          }
          const current =
            row.currentRevisionId !== null
              ? getRevision(handle.db, row.currentRevisionId)
              : undefined;
          if (current === undefined) {
            throw notFound(`deck "${opts.id}" has no revisions yet; import a deck list first`);
          }
          const fromId =
            opts.from !== undefined
              ? resolveRevisionRef(handle, row.id, opts.from).id
              : findPreviousRevisionId(handle.db, row.id, current.id);
          if (fromId === undefined) {
            throw notFound('no previous revision found; pass --from <revision>');
          }
          const toId =
            opts.to !== undefined ? resolveRevisionRef(handle, row.id, opts.to).id : current.id;
          const fromRevision = getRevision(handle.db, fromId);
          const toRevision = getRevision(handle.db, toId);
          if (fromRevision === undefined || toRevision === undefined) {
            throw notFound('diff revisions could not be loaded');
          }
          const slotsFrom = getRevisionCards(handle.db, fromId).map(rowToSlot);
          const slotsTo = getRevisionCards(handle.db, toId).map(rowToSlot);
          const diff = diffRevisionSlots(slotsFrom, slotsTo);
          const ordinalFrom = listRevisionOrdinal(handle, row.id, fromId);
          const ordinalTo = listRevisionOrdinal(handle, row.id, toId);
          const report: DeckDiffReport = {
            schemaVersion: 1,
            command: 'deck-diff',
            ok: true,
            deckId: row.id,
            from: { revisionId: fromRevision.id, observedAt: fromRevision.observedAt },
            to: { revisionId: toRevision.id, observedAt: toRevision.observedAt },
            functional: diff.functional,
            printingChanges: diff.printingChanges,
            totalsBefore: diff.totalsBefore,
            totalsAfter: diff.totalsAfter,
            mainCountBefore: diff.mainCountBefore,
            mainCountAfter: diff.mainCountAfter,
            summary: diff.summary,
          };
          if (opts.json) {
            printJson(report);
            return 0;
          }
          const lines: string[] = [
            `Deck: ${row.name} (import:${row.externalId})`,
            `From: revision ${ordinalFrom} (${fromRevision.observedAt})`,
            `To:   revision ${ordinalTo} (${toRevision.observedAt})`,
            '',
          ];
          const { added, removed, quantityChanged } = diff.functional;
          lines.push(`Functional changes (${diff.summary.functionalChangeCount}):`);
          for (const change of added) {
            lines.push(
              `  + ${change.quantity}x ${change.rawName} on ${change.board}${change.unresolved ? ' [unresolved]' : ''}`,
            );
          }
          for (const change of removed) {
            lines.push(
              `  - ${change.quantity}x ${change.rawName} on ${change.board}${change.unresolved ? ' [unresolved]' : ''}`,
            );
          }
          for (const change of quantityChanged) {
            const printing =
              change.printingBefore !== null &&
              change.printingAfter !== null &&
              change.printingBefore === change.printingAfter
                ? ` (${change.printingBefore})`
                : '';
            lines.push(
              `  ~ ${change.rawName}: ${change.before} → ${change.after} on ${change.board}${printing}`,
            );
          }
          if (diff.summary.functionalChangeCount === 0) {
            lines.push('  (none)');
          }
          if (!opts.functionalOnly) {
            lines.push('');
            lines.push(`Printing-only changes (${diff.summary.cosmeticChangeCount}):`);
            for (const change of diff.printingChanges) {
              lines.push(
                `  * ${change.rawName}: ${change.before} → ${change.after} on ${change.board}`,
              );
            }
            if (diff.printingChanges.length === 0) {
              lines.push('  (none)');
            }
          }
          lines.push('');
          lines.push(
            `Main count (commanders + mainboard): ${diff.mainCountBefore} → ${diff.mainCountAfter}`,
          );
          print(lines.join('\n'));
          return 0;
        });
      }),
    );

  deck
    .command('label')
    .description('Set a deck user-declared metadata (target bracket) for benchmark gating')
    .requiredOption('--id <id>', 'deck id, "import:<localKey>", or local key')
    .option(
      '--target-bracket <1-5>',
      'official Commander bracket this deck is built and tuned for (GAUNTLET-PLAN.md §2.2)',
    )
    .action((options) =>
      runCommand(() => {
        const opts = options as { id: string; targetBracket?: string };
        let targetBracket: number | null = null;
        if (opts.targetBracket !== undefined) {
          const parsed = Number.parseInt(opts.targetBracket, 10);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
            throw invalidInput(
              `--target-bracket must be an integer 1-5, got "${opts.targetBracket}"`,
            );
          }
          targetBracket = parsed;
        }
        return withDatabase(program, (handle) => {
          const deckRow = resolveDeckRow(handle, opts.id);
          if (!deckRow) {
            throw notFound(`deck not found: ${opts.id}`);
          }
          const current = getDeckMetadata(handle.db, deckRow.id);
          upsertDeckMetadata(handle.db, deckRow.id, {
            familyId: current?.familyId ?? null,
            targetBracket,
            buildStatus: current?.buildStatus ?? 'unknown',
            budgetCents: current?.budgetCents ?? null,
            notes: current?.notes ?? null,
            labels: [],
          });
          print(
            `${deckRow.name}: target bracket ${targetBracket === null ? '(none)' : targetBracket}`,
          );
          return 0;
        });
      }),
    );
}

function rowToSlot(row: {
  board: string;
  quantity: number;
  rawName: string;
  canonicalName: string | null;
  oracleId: string | null;
  printingId: string | null;
  sourceCardId: string | null;
  setCode: string | null;
  collectorNumber: string | null;
  finish: string;
  language: string | null;
  tagsJson: string;
}): NormalizedCardSlot {
  let tags: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.tagsJson);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((tag): tag is string => typeof tag === 'string');
    }
  } catch {
    tags = [];
  }
  return {
    board: row.board as Board,
    quantity: row.quantity,
    rawName: row.rawName,
    canonicalName: row.canonicalName,
    oracleId: row.oracleId,
    printingId: row.printingId,
    sourceCardId: row.sourceCardId,
    setCode: row.setCode,
    collectorNumber: row.collectorNumber,
    finish: row.finish as NormalizedCardSlot['finish'],
    language: row.language,
    tags,
  };
}

function listRevisionOrdinal(handle: DatabaseHandle, deckId: string, revisionId: string): number {
  const revisions = listRevisionsChronologically(handle.db, deckId);
  const index = revisions.findIndex((revision) => revision.id === revisionId);
  return index === -1 ? 0 : index + 1;
}
