import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  gauntletCompetitiveIdentityReportSchema,
  type GauntletCompetitiveManifest,
} from '@moxfield-companion/contracts';
import { cleanTempDirs, makeTempDir, runCli, stubHermeticGateDefaults } from './testSupport.js';

const digest = (digit: string) => digit.repeat(64);

function manifest(): GauntletCompetitiveManifest {
  return {
    schemaVersion: 1,
    league: 'competitive',
    rules: { rulesetId: 'reviewed-rules', rulesetDigest: digest('a') },
    runtime: {
      adapterVersion: 'proposed-per-seat-v1',
      engineJarSha256: digest('b'),
      launcherSha256: digest('c'),
      resourcesSha256: digest('d'),
      timeLimitPerGameMs: 120_000,
    },
    seats: [1, 2, 3, 4].map((seat) => ({
      seat,
      deckId: `deck-${seat}`,
      revisionId: `revision-${seat}`,
      functionalHash: digest(String(seat)),
      pilot:
        seat === 1
          ? { arm: 'stock', policyId: 'Default', monteCarlo: 'off', reviewSha256: digest('e') }
          : {
              arm: 'custom',
              policyId: 'reviewed-combo',
              monteCarlo: 'off',
              reviewSha256: digest('f'),
              recipesSha256: digest(String(seat + 4)),
            },
    })),
  };
}

function fixture() {
  const dir = makeTempDir('mfc-m09-');
  const file = path.join(dir, 'field.json');
  const db = path.join(dir, 'missing.sqlite');
  return {
    dir,
    file,
    db,
    async run(value: unknown) {
      fs.writeFileSync(file, JSON.stringify(value));
      return runCli(db, ['gauntlet', 'competitive-identity', file, '--json']);
    },
  };
}

beforeEach(() => {
  stubHermeticGateDefaults();
  vi.stubEnv('GAUNTLET_ENABLED', 'false');
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanTempDirs();
});

describe('gauntlet competitive-identity (M09)', () => {
  it('pins every seat, pilot and runtime without treating input order as table position', async () => {
    const f = fixture();
    async function identity(value: GauntletCompetitiveManifest) {
      const result = await f.run(value);
      expect(result.exitCode, result.err).toBe(0);
      return gauntletCompetitiveIdentityReportSchema.parse(JSON.parse(result.out));
    }
    const first = await identity(manifest());
    expect(first).toMatchObject({ league: 'competitive', runnable: false });
    const reordered = manifest();
    reordered.seats.reverse();
    expect(await identity(reordered)).toEqual(first);
    const moved = manifest();
    moved.seats[0]!.seat = 4;
    moved.seats[3]!.seat = 1;
    expect((await identity(moved)).matchKey).not.toBe(first.matchKey);
    for (const index of [0, 1, 2, 3]) {
      const edited = manifest();
      edited.seats[index]!.revisionId += '-edited';
      expect((await identity(edited)).matchKey).not.toBe(first.matchKey);
      const repiloted = manifest();
      repiloted.seats[index]!.pilot.policyId += '-edited';
      expect((await identity(repiloted)).matchKey).not.toBe(first.matchKey);
    }
    const candidate = manifest();
    const pilot = candidate.seats[1]!.pilot;
    if (pilot.arm !== 'custom') throw new Error('test fixture must use a custom arm');
    pilot.recipesSha256 = null;
    expect((await identity(candidate)).matchKey).not.toBe(first.matchKey);
    candidate.runtime.launcherSha256 = digest('0');
    expect((await identity(candidate)).matchKey).not.toBe(
      (await identity({ ...candidate, runtime: manifest().runtime })).matchKey,
    );
    expect(fs.existsSync(f.db)).toBe(false);
  });

  it('permits explicit mirrors and refuses missing, duplicated or contradictory assignments', async () => {
    const f = fixture();
    const mirrored = manifest();
    mirrored.seats[3] = { ...mirrored.seats[0]!, seat: 4 };
    expect((await f.run(mirrored)).exitCode).toBe(0);
    const duplicate = manifest();
    duplicate.seats[3]!.seat = 1;
    const missing = manifest();
    missing.seats.pop();
    const conflict = structuredClone(mirrored);
    conflict.seats[3]!.functionalHash = digest('9');
    const noReview = manifest();
    noReview.seats[1]!.pilot.reviewSha256 = '';
    const noPolicy = manifest();
    noPolicy.seats[2]!.pilot.policyId = '';
    const recipeFixture = manifest();
    const noRecipeBinding = {
      ...recipeFixture,
      seats: recipeFixture.seats.map((seat) =>
        seat.seat === 2 ? { ...seat, pilot: { ...seat.pilot, recipesSha256: undefined } } : seat,
      ),
    };
    for (const [value, message] of [
      [duplicate, 'duplicate seat number'],
      [missing, 'seats'],
      [conflict, 'conflicting snapshot'],
      [noReview, 'pilot.reviewSha256'],
      [noPolicy, 'pilot.policyId'],
      [noRecipeBinding, 'pilot.recipesSha256'],
      [{ ...manifest(), league: 'reference' }, 'league'],
    ] as const) {
      const result = await f.run(value);
      expect(result.exitCode).toBe(2);
      expect(result.err).toContain(message);
      expect(result.out).toBe('');
    }
  });

  it('keeps the engine disabled for competitive matches unless explicitly enabled', async () => {
    const f = fixture();
    fs.writeFileSync(f.file, JSON.stringify(manifest()));
    const result = await runCli(f.db, [
      'gauntlet',
      'competitive-match',
      f.file,
      '--launcher',
      'missing.jar',
      '--json',
    ]);
    expect(result).toMatchObject({ exitCode: 4, out: '' });
    expect(result.err).toContain('GAUNTLET_ENABLED=false');
    expect(fs.existsSync(f.db)).toBe(false);
  });

  it('refuses to schedule an otherwise valid competitive manifest as a reference pack', async () => {
    const f = fixture();
    vi.stubEnv('GAUNTLET_ENABLED', 'true');
    vi.stubEnv('GAUNTLET_PACKS_DIR', f.dir);
    expect((await f.run(manifest())).exitCode).toBe(0);
    for (const command of ['preview', 'enqueue']) {
      const result = await runCli(f.db, [
        'gauntlet',
        command,
        '--all',
        '--pack',
        'field',
        '--games',
        '24',
        '--mode',
        'exploratory',
        '--json',
      ]);
      expect(result.exitCode).toBe(2);
      expect(result.err).toContain('competitive match manifests are not runnable reference packs');
      expect(result.out).toBe('');
    }
    expect(fs.existsSync(f.db)).toBe(false);
  });
});
