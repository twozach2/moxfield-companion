import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stableStringify } from '@moxfield-companion/domain';

export const ENGINE_VERSION = '2.0.17-SNAPSHOT';
export const ENGINE_BUILD = '2026-12-28 18:15:08';

export const GC_ORACLES = [
  'a0000000-0000-4000-8000-000000000001',
  'a0000000-0000-4000-8000-000000000002',
  'a0000000-0000-4000-8000-000000000003',
] as const;
const BANNED_ORACLE = 'a0000000-0000-4000-8000-0000000000ff';

export function makeFakeForgeHome(dir: string): string {
  const home = path.join(dir, 'forge-home');
  fs.mkdirSync(path.join(home, 'res', 'cardsfolder'), { recursive: true });
  fs.mkdirSync(path.join(home, 'res', 'editions'), { recursive: true });
  fs.writeFileSync(path.join(home, 'build.txt'), `${ENGINE_BUILD}\n`);
  fs.writeFileSync(
    path.join(home, `forge-gui-desktop-${ENGINE_VERSION}-jar-with-dependencies.jar`),
    'fake desktop jar bytes',
  );
  return home;
}

export function syntheticVerifiedRuleset(dir: string): string {
  const ruleset = {
    schemaVersion: 1,
    id: 'synthetic-verified',
    format: 'commander',
    effectiveDate: '2026-12-01',
    status: 'reviewed',
    sources: ['https://synthetic.invalid/rules'],
    reviewer: 'synthetic reviewer',
    reviewedAt: '2026-12-02T00:00:00.000Z',
    brackets: Object.fromEntries(
      ['1', '2', '3', '4', '5'].map((bracket) => [
        bracket,
        {
          name: `Bracket ${bracket}`,
          maxGameChangers: 5,
          maxPermanentFastManaGameChangers: 1,
          twoCardCombos: 'allowed',
          extraTurns: 'allowed',
          massLandDenial: 'allowed',
        },
      ]),
    ),
    gameChangers: GC_ORACLES.map((oracleId, index) => ({
      name: `Game Changer ${index + 1}`,
      oracleId,
      category: null,
    })),
    banned: [{ name: 'Banned Synthetic Card', oracleId: BANNED_ORACLE, scope: 'everywhere' }],
    companionOnlyBans: [],
    categoryBans: [],
    quantityExceptions: [],
    playPatterns: { extraTurns: [], massLandDenial: [], twoCardCombos: [] },
    manualReviewRequired: false,
    notes: 'synthetic verified ruleset for CLI admission fixtures',
    digest: '',
  };
  ruleset.digest = createHash('sha256')
    .update(stableStringify({ ...ruleset, digest: '' }), 'utf8')
    .digest('hex');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${ruleset.id}.json`);
  fs.writeFileSync(file, JSON.stringify(ruleset, null, 2));
  return ruleset.id;
}
