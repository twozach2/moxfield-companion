import type { Command } from 'commander';
import type { AuditCollectionReport, AuditReport } from '@moxfield-companion/contracts';
import type { AuditedCard, AuditedFace } from '@moxfield-companion/analysis';
import { auditDeck, type AuditDeckInput } from '@moxfield-companion/analysis';
import { invalidInput, type Board } from '@moxfield-companion/domain';
import {
  catalogStatus,
  getDeckMetadata,
  getRevision,
  getRevisionCards,
  listDecks,
  resolveCatalogCard,
  type DatabaseHandle,
  type DeckCardRow,
  type DeckRow,
  type ResolvedCatalogCard,
} from '@moxfield-companion/storage';
import { resolveDeckRow } from '@moxfield-companion/sync';
import { print, printJson, runCommand } from '../io.js';
import { withDatabase } from '../context.js';
import { loadRuleset, type LoadedRuleset } from '../rulesets.js';

/**
 * Audit command (PLAN.md §10.2, §13.1): `audit --all --ruleset <id>`.
 * Exit codes: 0 every audited deck passed; 3 the audit produced verdicts
 * with failures or incomplete audits; 2 invalid invocation (documented
 * separately from the generic taxonomy per §13.1).
 */

interface DeckAuditOutcome {
  deck: DeckRow;
  report: AuditReport | null;
  skippedReason: string | null;
  /**
   * The catalog-resolved deck input handed to the audit engine; callers that
   * need a second numeric pass (bracket estimation) reuse this instead of
   * re-resolving every card. Null exactly when report is null.
   */
  auditedDeck: AuditDeckInput | null;
}

/** Shared with the gauntlet command's benchmark eligibility gate. */
export { type DeckAuditOutcome, auditDeckRow };

function auditedFace(row: ResolvedCatalogCard['faces'][number]): AuditedFace {
  return {
    name: row.name,
    oracleId: row.oracleId,
    colorIdentity: row.colorIdentity,
    typeLine: row.typeLine,
  };
}

function auditedCardFromRow(row: DeckCardRow, resolved: ResolvedCatalogCard): AuditedCard {
  return {
    board: row.board as Board,
    quantity: row.quantity,
    rawName: row.rawName,
    name: resolved.name,
    oracleId: resolved.oracleId,
    colorIdentity: resolved.colorIdentity,
    typeLine: resolved.typeLine,
    layout: resolved.layout,
    oracleText: resolved.oracleText,
    faces: resolved.faces.map(auditedFace),
  };
}

function auditDeckRow(
  handle: DatabaseHandle,
  deck: DeckRow,
  loaded: LoadedRuleset,
  bracketOverride: number | null,
  catalogVersion: string | null,
): DeckAuditOutcome {
  if (deck.currentRevisionId === null) {
    return { deck, report: null, skippedReason: 'no committed revision yet', auditedDeck: null };
  }
  const revision = getRevision(handle.db, deck.currentRevisionId);
  if (!revision) {
    return {
      deck,
      report: null,
      skippedReason: `current revision ${deck.currentRevisionId} missing`,
      auditedDeck: null,
    };
  }
  const rows = getRevisionCards(handle.db, revision.id);
  const cards: AuditedCard[] = [];
  const mismatchWarnings: string[] = [];
  for (const row of rows) {
    const resolved = resolveCatalogCard(handle.db, {
      rawName: row.rawName,
      oracleId: row.oracleId,
      printingId: row.printingId,
      setCode: row.setCode,
      collectorNumber: row.collectorNumber,
      language: row.language,
    });
    // A source-provided oracle id that the catalog does not know falls back
    // to name resolution; surface the disagreement instead of hiding it.
    if (row.oracleId !== null && resolved.oracleId !== null && row.oracleId !== resolved.oracleId) {
      mismatchWarnings.push(
        `card "${row.rawName}": source oracle id ${row.oracleId} disagrees with catalog ${resolved.oracleId} (catalog wins)`,
      );
    }
    cards.push(auditedCardFromRow(row, resolved));
  }
  const metadata = getDeckMetadata(handle.db, deck.id);
  const deckInput: AuditDeckInput = {
    deckId: deck.id,
    deckName: deck.name,
    format: deck.format,
    revisionId: revision.id,
    revisionObservedAt: revision.observedAt,
    declaredBracket: metadata?.targetBracket ?? null,
    sourceBracketEstimate: null,
    cards,
  };
  const engineResult = auditDeck(deckInput, loaded.ruleset, {
    bracket: bracketOverride,
    catalogVersion,
    rulesetId: loaded.ruleset.id,
    rulesetEffectiveDate: loaded.ruleset.effectiveDate,
    rulesetStatus: loaded.ruleset.status,
    rulesetDigest: loaded.ruleset.digest,
  });
  const report: AuditReport = {
    schemaVersion: 1,
    command: 'audit',
    ...engineResult,
    warnings: [...engineResult.warnings, ...mismatchWarnings],
  };
  return { deck, report, skippedReason: null, auditedDeck: deckInput };
}

function summaryLine(report: AuditReport): string {
  const gc = `GC ${report.gameChangers.count}/${report.gameChangers.permanentFastManaCount} fast`;
  const bracket =
    report.numericBracketFit.bracket === null
      ? 'no bracket'
      : `B${report.numericBracketFit.bracket} ${report.numericBracketFit.outcome}`;
  const flags =
    report.playPatternReview === 'required'
      ? ` · review: ${report.playPatternFlags.map((flag) => flag.pattern).join(', ')}`
      : '';
  return (
    `${report.deckName}: ${report.ok ? 'PASS' : 'FAIL'}` +
    ` · ${report.deckSize.count}/${report.deckSize.expected} · ${gc} · ${bracket}` +
    ` · confidence ${report.confidence}${flags}`
  );
}

export function registerAudit(program: Command): void {
  program
    .command('audit')
    .description('Audit decks against a reviewed dated ruleset (PLAN.md §10.2)')
    .option('--all', 'audit every stored deck with a committed revision', false)
    .option('--deck <id>', 'audit one deck (deck id, "import:<localKey>", or local key)')
    .option('--ruleset <id>', 'ruleset id under the rulesets directory (default from RULESET_ID)')
    .option('--bracket <1-5>', 'override the numeric bracket for this audit run')
    .option(
      '--allow-draft',
      'run against a draft ruleset; output is explicitly not verified (PLAN.md §10.1)',
      false,
    )
    .option('--json', 'machine-readable output on stdout', false)
    .action((options) =>
      runCommand(() =>
        withDatabase(program, (handle, config) => {
          const opts = options as {
            all: boolean;
            deck?: string;
            ruleset?: string;
            bracket?: string;
            allowDraft: boolean;
            json: boolean;
          };
          if (!opts.all && !opts.deck) {
            throw invalidInput('audit requires --all or --deck <id>');
          }
          if (opts.all && opts.deck) {
            throw invalidInput('audit accepts either --all or --deck <id>, not both');
          }
          let bracketOverride: number | null = null;
          if (opts.bracket !== undefined) {
            const parsed = Number.parseInt(opts.bracket, 10);
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
              throw invalidInput(`--bracket must be an integer 1-5, got "${opts.bracket}"`);
            }
            bracketOverride = parsed;
          }
          const loaded = loadRuleset(config.rulesetsDir, opts.ruleset ?? config.rulesetId);
          if (!loaded.verified && !opts.allowDraft) {
            throw invalidInput(
              `ruleset "${loaded.ruleset.id}" is a ${loaded.ruleset.status} ruleset awaiting human review; ` +
                'pass --allow-draft to run it anyway (results are not verified)',
            );
          }
          const catalogVersion = catalogStatus(handle.db).activeVersion?.id ?? null;

          const decks = opts.all
            ? listDecks(handle.db)
            : [resolveDeckRow(handle, opts.deck as string)].filter(
                (row): row is DeckRow => row !== undefined,
              );
          if (!opts.all && decks.length === 0) {
            throw invalidInput(`deck not found: ${opts.deck}`);
          }

          const outcomes = decks.map((deck) =>
            auditDeckRow(handle, deck, loaded, bracketOverride, catalogVersion),
          );
          const reports = outcomes
            .filter(
              (outcome): outcome is DeckAuditOutcome & { report: AuditReport } =>
                outcome.report !== null,
            )
            .map((outcome) => outcome.report);
          const skipped = outcomes.filter((outcome) => outcome.skippedReason !== null);
          const warnings: string[] = skipped.map(
            (outcome) => `skipped "${outcome.deck.name}": ${outcome.skippedReason}`,
          );
          if (!loaded.verified) {
            warnings.push(
              `ruleset "${loaded.ruleset.id}" is a draft (${loaded.ruleset.status}); these results are not verified`,
            );
          }
          const okCount = reports.filter((report) => report.ok).length;
          const flaggedCount = reports.filter(
            (report) => !report.ok || report.playPatternReview === 'required',
          ).length;
          const collection: AuditCollectionReport = {
            schemaVersion: 1,
            command: 'audit-all',
            ok: reports.length > 0 && okCount === reports.length,
            rulesetId: loaded.ruleset.id,
            rulesetStatus: loaded.ruleset.status,
            bracket: bracketOverride,
            deckCount: reports.length,
            okCount,
            flaggedCount,
            skippedCount: skipped.length,
            decks: reports,
            warnings,
          };
          if (opts.json) {
            printJson(collection);
            return collection.ok ? 0 : 3;
          }
          const lines: string[] = [
            `Ruleset ${loaded.ruleset.id} (${loaded.ruleset.effectiveDate}, ${loaded.verified ? 'verified' : 'not verified'})`,
            `Decks audited: ${reports.length} · pass ${okCount} · flagged ${flaggedCount} · skipped ${skipped.length}`,
          ];
          for (const report of reports) lines.push(`  ${summaryLine(report)}`);
          for (const report of reports) {
            for (const violation of report.banViolations) lines.push(`  ban: ${violation.message}`);
            for (const violation of report.singletonViolations)
              lines.push(`  singleton: ${violation.message}`);
            for (const violation of report.colorIdentity.violations) {
              lines.push(
                `  color: ${violation.card.name ?? violation.card.rawName} (${violation.cardColors.join('')}) outside identity (${violation.identityColors.join('')})`,
              );
            }
            if (report.commanders.length === 0) lines.push('  commander: none identified');
            for (const commander of report.commanders) {
              for (const issue of commander.issues) lines.push(`  commander: ${issue.message}`);
            }
            for (const reason of report.numericBracketFit.reasons)
              lines.push(`  bracket: ${reason}`);
            for (const flag of report.playPatternFlags) lines.push(`  review: ${flag.detail}`);
          }
          for (const warning of warnings) lines.push(`warning: ${warning}`);
          print(lines.join('\n'));
          return collection.ok ? 0 : 3;
        }),
      ),
    );
}
