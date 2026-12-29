import type { DatabaseHandle, DeckRow } from '@moxfield-companion/storage';
import { catalogStatus, getDeckMetadata } from '@moxfield-companion/storage';
import { estimateDeckBracket } from '@moxfield-companion/analysis';
import { auditDeckRow, type DeckAuditOutcome } from './commands/audit.js';
import type { LoadedRuleset } from './rulesets.js';

/** Label marking a deck as benchmark instrumentation rather than a subject. */
const BENCHMARK_REFERENCE_LABEL = 'benchmark-reference';

export interface DeckEligibilityDecision {
  deckId: string;
  deckName: string;
  ok: boolean;
  /** Why the deck was excluded (audit, bracket, lifecycle, or label). */
  reason: string | null;
  /**
   * Non-gating bracket observations (numeric-estimate skew warnings for
   * unlabeled decks). Enqueue prints them as stderr diagnostics; the run
   * preview surfaces them in its warnings so a collection's bracket
   * assumptions are inspectable before work commits.
   */
  warnings: string[];
}

/** Human-readable audit findings for a failed audit, deterministic order. */
function auditFindings(report: NonNullable<DeckAuditOutcome['report']>): string[] {
  const findings: string[] = [];
  if (report.deckSize.outcome !== 'pass') {
    findings.push(
      `deck-size ${report.deckSize.outcome} (${report.deckSize.count}/${report.deckSize.expected} cards)`,
    );
  }
  if (report.singletonViolations.length > 0) {
    findings.push(`${String(report.singletonViolations.length)} singleton violation(s)`);
  }
  if (report.banViolations.length > 0) {
    findings.push(`${String(report.banViolations.length)} ban violation(s)`);
  }
  if (report.formatLegality !== 'pass') {
    findings.push(`legality ${report.formatLegality}`);
  }
  if (report.companionIssue !== null) {
    findings.push(`companion: ${report.companionIssue.message}`);
  }
  if (report.colorIdentity.violations.length > 0) {
    findings.push(`${String(report.colorIdentity.violations.length)} color-identity violation(s)`);
  }
  if (report.numericBracketFit.outcome === 'fail') {
    findings.push(
      `bracket ${report.numericBracketFit.bracket}: ${report.numericBracketFit.reasons.join('; ')}`,
    );
  }
  if (report.unresolvedCards.length > 0) {
    findings.push(
      `${String(report.unresolvedCards.length)} unresolved card(s): ${report.unresolvedCards
        .slice(0, 5)
        .map((card) => card.rawName)
        .join(', ')}`,
    );
  }
  return findings;
}

/**
 * Shared eligibility preflight for collection enqueue and the run preview:
 * ruleset audit (fail closed), bracket-label gate (hard mismatch refuses;
 * unlabeled decks warn and run on their numeric estimate), lifecycle and
 * benchmark-instrumentation exclusions. Mirrors the cycle driver's ledger
 * semantics so enqueued collections refuse exactly what it refuses.
 */
export function evaluateDeckEligibility(
  handle: DatabaseHandle,
  deckRow: DeckRow,
  loaded: LoadedRuleset,
  packBracket: number | null,
  options: { allowDraft: boolean; allowBracketMismatch: boolean; packId: string },
): DeckEligibilityDecision {
  const warnings: string[] = [];
  const refuse = (reason: string): DeckEligibilityDecision => ({
    deckId: deckRow.id,
    deckName: deckRow.name,
    ok: false,
    reason,
    warnings,
  });
  if (deckRow.status !== 'active') {
    return refuse(`deck status is "${deckRow.status}", not active`);
  }
  const metadata = getDeckMetadata(handle.db, deckRow.id);
  const labels = JSON.parse(metadata?.labelsJson ?? '[]') as string[];
  if (labels.includes(BENCHMARK_REFERENCE_LABEL)) {
    return refuse('deck is benchmark instrumentation (labeled benchmark-reference), not a subject');
  }
  const catalogVersion = catalogStatus(handle.db).activeVersion?.id ?? null;
  const audit: DeckAuditOutcome = auditDeckRow(handle, deckRow, loaded, null, catalogVersion);
  if (audit.report === null) {
    return refuse(`deck cannot be audited: ${audit.skippedReason}`);
  }
  if (!audit.report.ok) {
    const detail = auditFindings(audit.report);
    return refuse(
      `deck fails its ruleset audit${detail.length > 0 ? ` (${detail.join('; ')})` : ''}; ` +
        'fix the deck or pass --allow-draft deliberately',
    );
  }
  const mismatches: string[] = [];
  const label = audit.report.declaredBracket;
  if (label !== null && packBracket !== null && label !== packBracket) {
    mismatches.push(
      `deck is labeled bracket ${label} but pack "${options.packId}" is bracket ${packBracket}`,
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
      } else if (packBracket !== null && estimate.bracket !== packBracket) {
        warnings.push(
          `warning: deck "${deckRow.name}" estimates bracket ${estimate.bracket} against pack bracket ${packBracket} ` +
            `(${estimate.reasons.join('; ')}); results may be skewed — label the deck with ` +
            '`companion deck label --target-bracket` if this is wrong',
        );
      }
    }
  }
  if (mismatches.length > 0 && !options.allowBracketMismatch) {
    return refuse(
      `deck does not match the benchmark bracket: ${mismatches.join('; ')}; ` +
        'pass --allow-bracket-mismatch to run it anyway',
    );
  }
  return { deckId: deckRow.id, deckName: deckRow.name, ok: true, reason: null, warnings };
}
