import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { rulesetFileSchema, type RulesetFile } from '@moxfield-companion/contracts';
import { isVerifiedRuleset, validateRuleset } from './ruleset.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function loadRuleset(id: string): RulesetFile {
  const file = `${REPO_ROOT}/rulesets/${id}.json`;
  return rulesetFileSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

describe('ruleset semantic validation (PLAN.md §10.1)', () => {
  it('the generated rulesets pass validation and carry complete bracket data', () => {
    for (const id of ['commander-2026-12-14', 'commander-2026-02-09']) {
      const ruleset = loadRuleset(id);
      expect(validateRuleset(ruleset)).toEqual([]);
      expect(Object.keys(ruleset.brackets).sort()).toEqual(['1', '2', '3', '4', '5']);
      // Every entry carries a resolvable Oracle ID.
      for (const entry of [...ruleset.gameChangers, ...ruleset.banned]) {
        expect(entry.oracleId).toMatch(/^[0-9a-f-]{36}$/);
      }
    }
  });

  it('the December 2026 ruleset carries the five official categories with correct sizes', () => {
    const ruleset = loadRuleset('commander-2026-12-14');
    const sizes: Record<string, number> = {};
    for (const entry of ruleset.gameChangers) {
      if (entry.category === null) continue;
      sizes[entry.category] = (sizes[entry.category] ?? 0) + 1;
    }
    expect(sizes).toEqual({
      disruption: 17,
      tutors: 15,
      resource_advantage: 11,
      permanent_fast_mana: 12,
      combo_pieces: 4,
    });
    expect(ruleset.gameChangers).toHaveLength(59);
    expect(ruleset.banned).toHaveLength(40);
    expect(ruleset.companionOnlyBans.map((entry) => entry.name)).toEqual([
      'Lutri, the Spellchaser',
    ]);
    expect(ruleset.brackets[3]).toMatchObject({
      maxGameChangers: 3,
      maxPermanentFastManaGameChangers: 0,
      twoCardCombos: 'barred',
      massLandDenial: 'barred',
    });
    expect(ruleset.brackets[4]).toMatchObject({
      maxGameChangers: 6,
      maxPermanentFastManaGameChangers: 3,
      twoCardCombos: 'allowed',
      massLandDenial: 'barred',
    });
  });

  it('draft rulesets are not verified for audit output', () => {
    const ruleset = loadRuleset('commander-2026-12-14');
    expect(ruleset.status).toBe('draft');
    expect(ruleset.manualReviewRequired).toBe(true);
    expect(isVerifiedRuleset(ruleset)).toBe(false);
  });

  it('rejects rulesets with missing brackets, overlapping GC/bans, or reviewed-without-reviewer', () => {
    const base = loadRuleset('commander-2026-12-14');
    const bracketsWithoutThree = Object.fromEntries(
      Object.entries(base.brackets).filter(([key]) => key !== '3'),
    );
    const missingBracket = { ...base, brackets: bracketsWithoutThree } as unknown as RulesetFile;
    const codes = (ruleset: RulesetFile) => validateRuleset(ruleset).map((issue) => issue.code);

    expect(codes(missingBracket)).toContain('missing_brackets');

    const overlapRuleset = {
      ...base,
      banned: [...base.banned, { ...base.gameChangers[0], scope: 'everywhere' }],
    } as unknown as RulesetFile;
    expect(codes(overlapRuleset)).toContain('game_changer_and_banned');

    const reviewedNoReviewer = { ...base, status: 'reviewed' } as unknown as RulesetFile;
    expect(codes(reviewedNoReviewer)).toContain('missing_reviewer');

    const reviewed = {
      ...base,
      status: 'reviewed',
      reviewer: 'human',
      reviewedAt: '2026-12-17T00:00:00.000Z',
      manualReviewRequired: false,
    } as unknown as RulesetFile;
    expect(validateRuleset(reviewed)).toEqual([]);
    expect(isVerifiedRuleset(reviewed)).toBe(true);
  });
});
