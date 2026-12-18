import type { AuditOutcome, RulesetFile } from '@moxfield-companion/contracts';
import { auditDeck, type AuditDeckInput, type AuditRunOptions } from './audit.js';

/**
 * Numeric bracket estimation from the dated ruleset's official bracket rules
 * (GAUNTLET-PLAN.md §2.2). Bracket rules are upper bounds, so a deck's
 * numeric bracket is one plus the highest bracket whose numeric rules it
 * violates: a deck that breaks Bracket 3's limits plays at least at
 * Bracket 4 strength. This is a counts-based estimate only — cEDH intent
 * (speed, tutor density, win-line execution) is not countable and must come
 * from a human label (`deck_metadata.targetBracket`), which overrides the
 * estimate wherever it is set.
 */
export interface DeckBracketEstimate {
  /** 1-5; null when the numeric audit could not be completed. */
  bracket: number | null;
  /** Highest bracket (0-4) whose numeric rules the deck violates. */
  highestViolated: number;
  /** Numeric fit outcome per evaluated bracket (1-4), in order. */
  fits: Array<{ bracket: number; outcome: AuditOutcome; reasons: string[] }>;
  /** Human-readable justification for the returned bracket. */
  reasons: string[];
}

const HIGHEST_RULED_BRACKET = 4;

export function estimateDeckBracket(
  deck: AuditDeckInput,
  ruleset: RulesetFile,
): DeckBracketEstimate {
  const fits: DeckBracketEstimate['fits'] = [];
  for (let bracket = 1; bracket <= HIGHEST_RULED_BRACKET; bracket++) {
    const options: AuditRunOptions = {
      bracket,
      catalogVersion: null,
      rulesetId: ruleset.id,
      rulesetEffectiveDate: ruleset.effectiveDate,
      rulesetStatus: ruleset.status,
      rulesetDigest: ruleset.digest,
    };
    const result = auditDeck(deck, ruleset, options);
    fits.push({
      bracket,
      outcome: result.numericBracketFit.outcome,
      reasons: [...result.numericBracketFit.reasons],
    });
  }
  if (fits.some((fit) => fit.outcome === 'unknown')) {
    return {
      bracket: null,
      highestViolated: 0,
      fits,
      reasons: ['numeric fit could not be verified; the audit is incomplete for this deck'],
    };
  }
  const violated = fits.filter((fit) => fit.outcome === 'fail').map((fit) => fit.bracket);
  const highestViolated = violated.length > 0 ? Math.max(...violated) : 0;
  const bracket = Math.min(HIGHEST_RULED_BRACKET + 1, 1 + highestViolated);
  const reasons: string[] =
    highestViolated === 0
      ? [`violates no numeric rules through bracket ${HIGHEST_RULED_BRACKET}`]
      : [
          `exceeds bracket ${highestViolated} numeric rules: ${fits
            .filter((fit) => fit.bracket === highestViolated)
            .flatMap((fit) => fit.reasons)
            .join('; ')}`,
        ];
  return { bracket, highestViolated, fits, reasons };
}
