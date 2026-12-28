import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const runnerPath = path.join(repoRoot, 'scripts', 'test-forge-pilot.sh');
const launcherJava = fs.readFileSync(
  path.join(repoRoot, 'tools', 'forge-pilot', 'PilotFixtures.java'),
  'utf8',
);
const runnerScript = fs.readFileSync(runnerPath, 'utf8');
const adapterSource = fs.readFileSync(
  path.join(repoRoot, 'packages', 'simulation', 'src', 'focalAdapter.ts'),
  'utf8',
);

const shPath = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\sh.exe' : 'sh';

const PIN_BUILD_STAMP = '2026-12-27 18:13:59';
const PIN_LABEL = '2.0.17-SNAPSHOT-12.27';
const LAUNCHER_FREEZE_DATE = '2026-12-27T18:14:00Z';

function makeFakeForgeHome(buildStamp: string | null, withJar: boolean): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-forge-fake-'));
  fs.mkdirSync(path.join(home, 'res', 'cardsfolder'), { recursive: true });
  fs.writeFileSync(path.join(home, 'res', 'cardsfolder', 'cardsfolder.zip'), 'cards');
  if (buildStamp !== null) fs.writeFileSync(path.join(home, 'build.txt'), `${buildStamp}\n`);
  if (withJar) {
    fs.writeFileSync(
      path.join(home, 'forge-gui-desktop-2.0.17-SNAPSHOT-jar-with-dependencies.jar'),
      'engine',
    );
  }
  return home;
}

interface SuiteOutcome {
  status: number;
  result: Record<string, unknown> | null;
  stderr: string;
}

function runRunner(args: string[], forgeHome: string | undefined): SuiteOutcome {
  const resultsPath = path.join(
    os.tmpdir(),
    `forge-pilot-results-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (forgeHome === undefined) delete env.FORGE_HOME;
  else env.FORGE_HOME = forgeHome;
  env.FORGE_PILOT_RESULTS = resultsPath;
  const outcome = spawnSync(shPath, [runnerPath, ...args], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  let result: Record<string, unknown> | null = null;
  const marker = 'PILOT_SUITE_RESULT ';
  const line = (outcome.stdout ?? '').split('\n').find((candidate) => candidate.startsWith(marker));
  if (line) {
    try {
      result = JSON.parse(line.slice(marker.length)) as Record<string, unknown>;
    } catch {
      result = null;
    }
  }
  fs.rmSync(resultsPath, { force: true });
  return { status: outcome.status ?? -1, result, stderr: outcome.stderr ?? '' };
}

/** Names the launcher itself prints: static literals, loop scenarios, seat variants. */
function launcherPassNames(): {
  staticNames: Set<string>;
  dynamicNames: Set<string>;
  prefixes: string[];
} {
  const staticNames = new Set<string>();
  const prefixes: string[] = [];
  const printRe = /System\.out\.print(?:ln|f)\(\s*"PASS([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = printRe.exec(launcherJava)) !== null) {
    const tail = match[1] ?? '';
    const content = tail.replace(/^\s/, '');
    const rest = launcherJava.slice(match.index + match[0].length);
    if (content === '') continue; // dynamic, handled below
    if (content.endsWith('%n')) {
      prefixes.push(
        content
          .replace(/%n$/, '')
          .replace(/%d\)\s*$/, '')
          .trimEnd(),
      );
      continue;
    }
    if (rest.trimStart().startsWith('+')) {
      prefixes.push(content.trimEnd() + ' ');
      continue;
    }
    staticNames.add(content);
  }
  const dynamicNames = new Set<string>();
  // Only the scenario-name loops produce PASS fixture names; other String
  // loops (blockers, pieces, reducers) iterate board content.
  const loopRe = /for\s*\(\s*String\s+scenario\s*:\s*List\.of\(([^)]*)\)\)/g;
  while ((match = loopRe.exec(launcherJava)) !== null) {
    for (const element of (match[1] ?? '').split(',')) {
      const name = element.trim().replace(/^"|"$/g, '');
      if (name !== '') dynamicNames.add(name);
    }
  }
  return { staticNames, dynamicNames, prefixes };
}

/** Ordered per-group catalogs frozen into the runner script. */
function runnerCatalog(group: string): string[] {
  const begin = `CATALOG_${group.toUpperCase().replace(/-/g, '_')}`;
  const header = runnerScript.indexOf(`cat <<'${begin}'`);
  expect(header, `catalog ${begin} present`).toBeGreaterThan(0);
  const terminator = runnerScript.indexOf(`\n${begin}`, header);
  expect(terminator, `catalog ${begin} terminated`).toBeGreaterThan(header);
  return runnerScript
    .slice(header + `cat <<'${begin}'`.length, terminator)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function expectedCaseNames(): Set<string> {
  const names = new Set<string>();
  const caseRe = /'(.+)'\) printf '%s' '/g;
  let match: RegExpExecArray | null;
  while ((match = caseRe.exec(runnerScript)) !== null) {
    names.add((match[1] ?? '').replace(/'\\''/g, "'"));
  }
  return names;
}

describe('forge pilot qualification runner', () => {
  it('pins the verified 12.27 candidate and launcher freeze identity', () => {
    expect(runnerScript).toContain(`build_stamp='${PIN_BUILD_STAMP}'`);
    expect(runnerScript).toContain(`pin_label='${PIN_LABEL}'`);
    expect(runnerScript).toContain(`launcher_freeze_date='${LAUNCHER_FREEZE_DATE}'`);
    // The TS adapter pins the same build stamp, so runner and worker lanes
    // cannot drift apart.
    expect(adapterSource).toContain(`'${PIN_BUILD_STAMP}'`);
    expect(adapterSource).toContain('2.0.17-SNAPSHOT-12.27 build');
  });

  it('fails closed on a wrong pinned build and reports the block machine-readably', () => {
    const home = makeFakeForgeHome('2026-12-17 18:13:41', true);
    try {
      const outcome = runRunner(['--fixtures', 'stock-first'], home);
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain('INFRASTRUCTURE_BLOCKED');
      expect(outcome.stderr).toContain('not the pinned 2.0.17-SNAPSHOT-12.27 build');
      expect(outcome.result).not.toBeNull();
      expect(outcome.result?.status).toBe('blocked');
      expect(outcome.result?.stage).toBe('pin');
      expect(outcome.result?.ok).toBe(false);
      expect(outcome.result?.exitCode).toBe(2);
      expect(outcome.result?.results).toEqual([]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('fails closed when the pinned engine is missing components', () => {
    const home = makeFakeForgeHome(PIN_BUILD_STAMP, false);
    try {
      const outcome = runRunner(['--fixtures', 'recast'], home);
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain('Forge jar, build stamp, or card database missing');
      expect(outcome.result?.status).toBe('blocked');
      expect(outcome.result?.stage).toBe('pin');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('never reaches a fixture run with an unconfigured engine', () => {
    const outcome = runRunner(['--fixtures', 'stock-first'], undefined);
    expect(outcome.status).toBe(1); // sh parameter-expansion failure, no engine touched
    expect(outcome.result).toBeNull();
  });

  it('rejects unknown arguments with the usage exit code', () => {
    const outcome = runRunner(['--bogus'], 'E:/nonexistent-forge-home');
    expect(outcome.status).toBe(2);
    expect(outcome.stderr).toContain('Usage:');
    expect(outcome.result).toBeNull();
  });

  it('keeps the frozen fixture catalog in step with the launcher PASS literals', () => {
    const { staticNames, dynamicNames, prefixes } = launcherPassNames();
    const catalog = runnerCatalog('default');
    const catalogSet = new Set(catalog);
    for (const name of staticNames) {
      expect(catalogSet.has(name), `catalog lists static fixture ${name}`).toBe(true);
    }
    for (const name of dynamicNames) {
      expect(catalogSet.has(name), `catalog lists loop fixture ${name}`).toBe(true);
    }
    for (const prefix of prefixes) {
      expect(
        catalog.some((name) => name.startsWith(prefix)),
        `catalog covers prefix fixtures "${prefix}*"`,
      ).toBe(true);
    }
    // Expected observations exist for every frozen catalog entry, and the
    // narrower groups are subsets of the full default suite.
    const expected = expectedCaseNames();
    for (const name of catalog) {
      expect(expected.has(name.replace(/'\\''/g, "'")), `expected observation for ${name}`).toBe(
        true,
      );
    }
    for (const group of ['stock-first', 'recast']) {
      for (const name of runnerCatalog(group)) {
        expect(
          catalogSet.has(name),
          `${group} fixture ${name} also runs in the default suite`,
        ).toBe(true);
      }
    }
    // The default catalog fully covers the frozen stock-first and recast groups.
    expect(catalog.length).toBeGreaterThan(runnerCatalog('stock-first').length);
  });
});
