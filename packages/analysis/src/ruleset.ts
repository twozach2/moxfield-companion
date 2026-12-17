import type { RulesetFile } from '@moxfield-companion/contracts';
import { compareStrings } from '@moxfield-companion/domain';

/**
 * Semantic ruleset validation (PLAN.md §10.1): "Reject draft/empty/
 * inconsistent rulesets for verified audit output. Validate that all
 * fast-mana entries are also Game Changers."
 * Pure: takes a parsed ruleset, returns human-readable issues.
 */
export interface RulesetValidationIssue {
  code: string;
  message: string;
}

export function validateRuleset(ruleset: RulesetFile): RulesetValidationIssue[] {
  const issues: RulesetValidationIssue[] = [];
  const fail = (code: string, message: string): void => {
    issues.push({ code, message });
  };

  if (ruleset.gameChangers.length === 0) fail('ruleset_empty', 'ruleset has no Game Changers');
  if (ruleset.banned.length === 0 && ruleset.companionOnlyBans.length === 0) {
    fail('ruleset_empty', 'ruleset has no ban data');
  }

  const gcIds = new Set(ruleset.gameChangers.map((card) => card.oracleId));
  if (gcIds.size !== ruleset.gameChangers.length) {
    fail('duplicate_game_changers', 'game changer list contains duplicate oracle ids');
  }
  const gcNames = ruleset.gameChangers.map((card) => card.name).sort(compareStrings);
  if (new Set(gcNames).size !== gcNames.length) {
    fail('duplicate_game_changers', 'game changer list contains duplicate names');
  }

  // Fast-mana entries must be Game Changers by construction (they carry the
  // category), and Sol Ring's official exception is honored by its absence.
  // Category data only exists from the December 14, 2026 update onward;
  // historical snapshots legitimately have none.
  const fastMana = ruleset.gameChangers.filter((card) => card.category === 'permanent_fast_mana');
  if (
    ruleset.gameChangers.length > 0 &&
    ruleset.effectiveDate >= '2026-12-14' &&
    fastMana.length === 0
  ) {
    fail(
      'no_fast_mana_category',
      'game changers exist but none carry the permanent_fast_mana category',
    );
  }

  const bannedIds = new Set(ruleset.banned.map((card) => card.oracleId));
  if (bannedIds.size !== ruleset.banned.length) {
    fail('duplicate_bans', 'ban list contains duplicate oracle ids');
  }
  const overlap = ruleset.gameChangers.filter((card) => bannedIds.has(card.oracleId));
  if (overlap.length > 0) {
    fail(
      'game_changer_and_banned',
      `cards are both Game Changers and banned: ${overlap.map((c) => c.name).join(', ')}`,
    );
  }
  const bannedExceptions = ruleset.quantityExceptions.filter((e) => bannedIds.has(e.oracleId));
  if (bannedExceptions.length > 0) {
    fail(
      'banned_quantity_exception',
      `quantity exceptions for banned cards: ${bannedExceptions.map((c) => c.name).join(', ')}`,
    );
  }

  const bracketKeys = Object.keys(ruleset.brackets).sort(compareStrings);
  const expected = ['1', '2', '3', '4', '5'];
  if (bracketKeys.length !== 5 || bracketKeys.some((key, i) => key !== expected[i])) {
    fail('missing_brackets', 'all five brackets (1-5) must be defined');
  }
  for (const key of expected) {
    const rule = ruleset.brackets[key as '1' | '2' | '3' | '4' | '5'];
    if (!rule) continue;
    if (rule.maxGameChangers !== null && rule.maxPermanentFastManaGameChangers !== null) {
      if (rule.maxPermanentFastManaGameChangers > rule.maxGameChangers) {
        fail('inconsistent_bracket', `bracket ${key}: fast-mana cap exceeds the Game Changer cap`);
      }
    }
  }

  for (const combo of ruleset.playPatterns.twoCardCombos) {
    const [a, b] = combo.cards;
    if (a.oracleId === b.oracleId) {
      fail('inconsistent_combo', `two-card combo pairs the same card twice: ${a.name}`);
    }
  }

  if (ruleset.status === 'reviewed' && (ruleset.reviewer === null || ruleset.reviewedAt === null)) {
    fail('missing_reviewer', 'reviewed rulesets must record reviewer and reviewedAt');
  }

  return issues;
}

/**
 * A ruleset is usable as the authority for a *verified* audit only when no
 * semantic issues remain and its draft/reviewed status permits it.
 */
export function isVerifiedRuleset(ruleset: RulesetFile): boolean {
  return (
    ruleset.status === 'reviewed' &&
    !ruleset.manualReviewRequired &&
    validateRuleset(ruleset).length === 0
  );
}
