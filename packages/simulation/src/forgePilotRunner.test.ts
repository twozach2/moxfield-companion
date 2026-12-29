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

const PIN_BUILD_STAMP = '2026-12-28 18:15:08';
const PIN_LABEL = '2.0.17-SNAPSHOT-12.28';
const LAUNCHER_FREEZE_DATE = '2026-12-28T18:15:10Z';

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
  it('pins the replacement Forge candidate and launcher freeze identity', () => {
    expect(runnerScript).toContain(`build_stamp='${PIN_BUILD_STAMP}'`);
    expect(runnerScript).toContain(`pin_label='${PIN_LABEL}'`);
    expect(runnerScript).toContain(`launcher_freeze_date='${LAUNCHER_FREEZE_DATE}'`);
    // The TS adapter pins the same build stamp, so runner and worker lanes
    // cannot drift apart.
    expect(adapterSource).toContain(`'${PIN_BUILD_STAMP}'`);
    expect(adapterSource).toContain('2.0.17-SNAPSHOT-12.28 build');
  });

  it('fails closed on a wrong pinned build and reports the block machine-readably', () => {
    const home = makeFakeForgeHome('2026-12-27 18:13:59', true);
    try {
      const outcome = runRunner(['--fixtures', 'stock-first'], home);
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain('INFRASTRUCTURE_BLOCKED');
      expect(outcome.stderr).toContain('not the pinned 2.0.17-SNAPSHOT-12.28 build');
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

  it.each([undefined, ''])('reports missing Forge configuration (%j) as blocked', (forgeHome) => {
    const outcome = runRunner(['--fixtures', 'stock-first'], forgeHome);
    expect(outcome.status).toBe(2);
    expect(outcome.stderr).toContain('set FORGE_HOME to the pinned');
    expect(outcome.result).toMatchObject({ status: 'blocked', stage: 'pin', results: [] });
  });

  it('rejects unknown arguments with the usage exit code', () => {
    const outcome = runRunner(['--bogus'], 'E:/nonexistent-forge-home');
    expect(outcome.status).toBe(2);
    expect(outcome.stderr).toContain('Usage:');
    expect(outcome.result).toBeNull();
  });

  /** Terminal fixtures the runner's finite capability mapping claims. */
  function runnerTerminalFixtures(): string[] {
    const names: string[] = [];
    const terminalRe = /'([^\n]+?)'\) terminal=yes ;;/g;
    let match: RegExpExecArray | null;
    while ((match = terminalRe.exec(runnerScript)) !== null) {
      names.push((match[1] ?? '').replace(/'\\''/g, "'"));
    }
    return names;
  }

  /** The runner's frozen expected-observation text for one fixture name. */
  function expectedObservation(name: string): string {
    const shName = name.replace(/'/g, `'\\''`);
    const needle = `'${shName}') printf '%s' '`;
    const start = runnerScript.indexOf(needle);
    expect(start, `expected observation recorded for ${name}`).toBeGreaterThan(0);
    const rest = runnerScript.slice(start + needle.length);
    const end = rest.indexOf("' ;;");
    expect(end, `expected observation terminated for ${name}`).toBeGreaterThan(0);
    return rest.slice(0, end).replace(/'\\''/g, "'");
  }

  /**
   * Fixture names the launcher segment between two PASS prints actually
   * classifies: a segment asserts a Forge-credited focal win exactly when it
   * contains a positive `.focalWin`/`.oracleWin` require (or the shared
   * `requireRecastFinish` helper, which asserts `position.focalWin`), scoped
   * to a single scenario when the assertion sits inside an
   * `if (scenario.equals("..."))` guard.
   */
  function launcherAssertedWinFixtures(): { win: string[]; nonwin: string[] } {
    const helperStart = launcherJava.indexOf('private static void requireRecastFinish');
    expect(helperStart, 'requireRecastFinish helper present').toBeGreaterThan(0);
    const helperEnd = launcherJava.indexOf('\n    }\n', helperStart);
    expect(helperEnd, 'requireRecastFinish definition closed').toBeGreaterThan(helperStart);
    const helperSpan = '\n    }\n'.length;
    const source = launcherJava.slice(0, helperStart) + launcherJava.slice(helperEnd + helperSpan);
    const printRe = /System\.out\.print(?:ln|f)\(\s*"PASS/g;
    const marks: number[] = [];
    let found: RegExpExecArray | null;
    while ((found = printRe.exec(source)) !== null) marks.push(found.index);
    const win = new Set<string>();
    const nonwin = new Set<string>();
    const winMarker = /(?<![!\w])[A-Za-z_$][\w$]*\.(?:focalWin|oracleWin)\b/g;
    for (let index = 0; index < marks.length; index++) {
      // A segment runs from just after the previous PASS print (so the
      // previous print's own text cannot classify this segment) to this print.
      const from = index === 0 ? 0 : source.indexOf('\n', marks[index - 1]) + 1;
      const body = source.slice(from, marks[index]);
      const printLine = source.slice(marks[index], source.indexOf('\n', marks[index]));
      const names = segmentFixtureNames(printLine, body);
      if (names.length === 0) continue;
      const guards: Array<{ start: number; end: number; name: string }> = [];
      const guardRe = /if\s*\(\s*scenario\.equals\(\s*"([^"]+)"\s*\)\s*\)\s*\{/g;
      let guard: RegExpExecArray | null;
      while ((guard = guardRe.exec(body)) !== null) {
        const open = guard.index + guard[0].length - 1;
        let depth = 0;
        let close = -1;
        for (let at = open; at < body.length; at++) {
          if (body[at] === '{') depth++;
          else if (body[at] === '}') {
            depth--;
            if (depth === 0) {
              close = at;
              break;
            }
          }
        }
        if (close > open) guards.push({ start: open, end: close, name: guard[1]! });
      }
      const claimed = new Set<string>();
      let marker: RegExpExecArray | null;
      winMarker.lastIndex = 0;
      while ((marker = winMarker.exec(body)) !== null) {
        const scoped = guards.find((g) => marker!.index > g.start && marker!.index < g.end);
        if (scoped) claimed.add(scoped.name);
        else for (const name of names) claimed.add(name);
      }
      if (body.includes('requireRecastFinish(')) {
        for (const name of names) claimed.add(name);
      }
      for (const name of names) (claimed.has(name) ? win : nonwin).add(name);
    }
    return { win: [...win], nonwin: [...nonwin] };
  }

  /** Fixture names the PASS print ending one launcher segment reports. */
  function segmentFixtureNames(printLine: string, body: string): string[] {
    const nameMatch = /"PASS([^"]*)"/.exec(printLine);
    if (!nameMatch) return [];
    const tail = nameMatch[1] ?? '';
    const rest = printLine.slice(nameMatch.index + nameMatch[0].length).trimStart();
    if (tail.includes('%d')) {
      // Keep the prefix's trailing space: it separates the seat number.
      const prefix = tail.replace(/^\s/, '').replace(/%d\)\s*%n\s*$/, '');
      return [1, 2, 3, 4].map((seat) => `${prefix}${seat})`);
    }
    if (rest.startsWith('+')) {
      if (tail.includes('(Oracle win:')) return ['stock control (Oracle win: false)'];
      const loops = [...body.matchAll(/for\s*\(\s*String\s+scenario\s*:\s*List\.of\(([^)]*)\)/g)];
      const last = loops.at(-1);
      if (!last) return [];
      return (last[1] ?? '')
        .split(',')
        .map((element) => element.trim().replace(/^"|"$/g, ''))
        .filter((name) => name !== '');
    }
    return [tail.trim()];
  }

  function toPosixPath(p: string): string {
    const forward = p.replace(/\\/g, '/');
    const drive = /^([A-Za-z]):(\/.*)$/.exec(forward);
    return drive ? `/${drive[1]!.toLowerCase()}${drive[2]}` : forward;
  }

  /**
   * Executable shims for javac/jar/java so the suite-processing and dispatch
   * behavior of the real runner script is exercised without the pinned
   * engine. MSYS2 always resolves /usr/bin (sha256sum, timeout, ...) ahead of
   * PATH shims, so those are left real; the java shim records the parent
   * process name instead, which proves whether the suite timeout wrapper was
   * used. The jar shim can be told to produce a directory where the staged
   * launcher jar belongs, making the runner's digest step genuinely fail.
   */
  const SHIM_SCRIPTS: Record<string, string> = {
    javac: [
      'dir=',
      'prev=',
      'for argument in "$@"; do',
      '  if [ "$prev" = "-d" ]; then dir=$argument; fi',
      '  prev=$argument',
      'done',
      '[ -n "$dir" ] && mkdir -p "$dir"',
      'exit 0',
    ].join('\n'),
    jar: [
      'out=',
      'prev=',
      'for argument in "$@"; do',
      '  if [ "$prev" = "--file" ]; then out=$argument; fi',
      '  prev=$argument',
      'done',
      'if [ -n "$out" ]; then',
      '  if [ "${FAKE_JAR_DIRECTORY:-}" = "1" ]; then mkdir -p "$out"; else printf "stub-launcher\\n" >"$out"; fi',
      'fi',
      'exit 0',
    ].join('\n'),
    java: [
      'log="${FAKE_JAVA_LOG:-}"',
      'if [ -n "$log" ]; then',
      '  printf \'JAVA\' >>"$log"',
      '  for argument in "$@"; do printf \' %s\' "$argument" >>"$log"; done',
      '  printf \'\\n\' >>"$log"',
      '  parent_row=$(ps -ef | awk -v ppid="$PPID" \'$2 == ppid { print; exit }\' 2>/dev/null)',
      '  printf \'PARENT %s\\n\' "$parent_row" >>"$log"',
      'fi',
      'for argument in "$@"; do',
      '  case "$argument" in',
      '    -version)',
      '      printf \'openjdk version "21.0.9" 2025-10-21 LTS\\n\'',
      '      for flag in "$@"; do',
      '        case "$flag" in -XshowSettings:*) printf \' java.home = /shim/jdk\\n\' ;; esac',
      '      done',
      '      exit 0',
      '      ;;',
      '  esac',
      'done',
      'if [ -n "${FAKE_STDOUT:-}" ]; then printf \'%b\' "$FAKE_STDOUT"; fi',
      'if [ -n "${FAKE_STDERR:-}" ]; then printf \'%b\' "$FAKE_STDERR" >&2; fi',
      'exit "${FAKE_JVM_EXIT:-0}"',
    ].join('\n'),
  };

  interface ShimOutcome {
    status: number;
    result: Record<string, unknown> | null;
    stdout: string;
    stderr: string;
    javaLog: string[];
  }

  function runRunnerWithShims(
    args: string[],
    forgeHome: string,
    driver: { stdout?: string; stderr?: string; exit?: number },
    options: { directoryLauncherJar?: boolean } = {},
  ): ShimOutcome {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-forge-shim-'));
    try {
      for (const [name, body] of Object.entries(SHIM_SCRIPTS)) {
        fs.writeFileSync(path.join(shimDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }
      const logPath = path.join(shimDir, 'invocations.log');
      const env: NodeJS.ProcessEnv = { ...process.env };
      env.FORGE_HOME = forgeHome;
      env.FORGE_PILOT_RESULTS = path.join(shimDir, 'results.json');
      env.FAKE_JAVA_LOG = logPath;
      env.FAKE_STDOUT = driver.stdout ?? '';
      env.FAKE_STDERR = driver.stderr ?? '';
      env.FAKE_JVM_EXIT = String(driver.exit ?? 0);
      env.FAKE_JAR_DIRECTORY = options.directoryLauncherJar === true ? '1' : '';
      env.PATH = `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`;
      // stdin is closed on purpose: the runner must never block on or read
      // stdin, and failure reasons must come from the captured stderr file.
      const outcome = spawnSync(shPath, [runnerPath, ...args], {
        env,
        encoding: 'utf8',
        timeout: 45_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let result: Record<string, unknown> | null = null;
      const marker = 'PILOT_SUITE_RESULT ';
      const line = (outcome.stdout ?? '')
        .split('\n')
        .find((candidate) => candidate.startsWith(marker));
      if (line) {
        try {
          result = JSON.parse(line.slice(marker.length)) as Record<string, unknown>;
        } catch {
          result = null;
        }
      }
      const javaLog = fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, 'utf8')
            .split('\n')
            .filter((entry) => entry !== '')
        : [];
      return {
        status: outcome.status ?? -1,
        result,
        stdout: outcome.stdout ?? '',
        stderr: outcome.stderr ?? '',
        javaLog,
      };
    } finally {
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
  }

  function resultRows(outcome: ShimOutcome): Array<Record<string, unknown>> {
    const rows = outcome.result?.results;
    expect(Array.isArray(rows), 'suite result rows present').toBe(true);
    return rows as Array<Record<string, unknown>>;
  }

  it('classifies terminal capability from asserted Forge wins, not win/draw prose', () => {
    const terminal = runnerTerminalFixtures();
    const catalog = runnerCatalog('default');
    const catalogSet = new Set(catalog);
    for (const name of terminal) {
      expect(catalogSet.has(name), `terminal fixture ${name} is cataloged`).toBe(true);
    }
    // The finite mapping must equal the launcher's actual assertions in both
    // directions: prose-derived terminal claims are gone, and every catalog
    // fixture is classified exactly once.
    const derived = launcherAssertedWinFixtures();
    expect(new Set(derived.win)).toEqual(new Set(terminal));
    expect(new Set([...derived.win, ...derived.nonwin])).toEqual(catalogSet);
    expect(terminal.length).toBe(54);
    // Scrutiny round 1 named these prose false positives: non-winning
    // persist/ETB controls, the prohibited draw activation, the two Staff
    // card-draw fixtures, the nonwinning copy variants, the single-seat
    // bounded eliminations and the stock control.
    for (const name of [
      'native-etb-persist',
      'native-etb-blink',
      'persist-draw-blocked',
      'persist-unicorn',
      'persist-giada',
      'persist-ranger',
      'persist-assembly',
      'native-staff-defenders',
      'native-staff-elves',
      'native-copy-flicker',
      'native-copy-epiphany',
      'mana-counter-untap-mill',
      'recast-life-payoff',
      'tutor-for-later',
      'assembly-recover-gadgeteer-payoff',
      'coordinator-recover-payoff-ruins',
      'stock control (Oracle win: false)',
    ]) {
      expect(terminal.includes(name), `${name} stays nonterminal`).toBe(false);
    }
    // Scrutiny round 1 named these false negatives: the mana-counter full-pod
    // win assertions and other terminal claims without win prose.
    for (const name of [
      'mana-counter-funded-pod',
      'mana-counter-full-life-pod',
      'mana-counter-low-yield-pod',
      'coordinator-mana-tutor-chain',
      'coordinator-recast-tutor-chain',
      'coordinator-mana-execution-chain',
      'coordinator-legal-mana-payoff',
      'coordinator-recover-engine-and-payoff',
      'native-grave-drain',
      'native-combat-mana',
      'native-token-combat',
      'native-token-mana',
      'native-evolve-drain',
      'native-persist-damage',
      'native-copy-twinflame',
      'standalone Reservoir lets stock answer threats, then finishes on a payable last piece',
    ]) {
      expect(terminal.includes(name), `${name} asserts a Forge-credited pod win`).toBe(true);
    }
    // The twinflame-only win expectation is no longer copied onto the
    // nonwinning copy variants.
    expect(expectedObservation('native-copy-twinflame')).toContain(
      'convert hasty spell-copy tokens into a native combat win:',
    );
    for (const name of ['native-copy-flicker', 'native-copy-epiphany']) {
      expect(expectedObservation(name)).toBe(
        'respond to the starter and resolve three or more legal copies:',
      );
    }
    // The harness boundary stays explicit: assertion aborts carry
    // PILOT_ASSERTION_ABORT, infrastructure aborts PILOT_INFRASTRUCTURE_ABORT,
    // and the runner never infers terminality from words.
    expect(launcherJava).toContain('PILOT_ASSERTION_ABORT');
    expect(launcherJava).toContain('PILOT_INFRASTRUCTURE_ABORT');
    expect(launcherJava).toContain('System.exit(reported instanceof AssertionError ? 1 : 3);');
    // Exit 1 alone proves nothing: only the harness's assertion marker may
    // label a fixture failed (unmarked exit 1 is blocked infrastructure).
    expect(runnerScript).toContain('PILOT_ASSERTION_ABORT');
  });

  it('records asserted terminal capability per fixture in machine-readable results', () => {
    const home = makeFakeForgeHome(PIN_BUILD_STAMP, true);
    try {
      const catalog = runnerCatalog('stock-first');
      const terminal = new Set(runnerTerminalFixtures());
      const passes = `${catalog.map((name) => `PASS ${name}`).join('\\n')}\\n`;
      const outcome = runRunnerWithShims(['--fixtures', 'stock-first'], home, {
        stdout: passes,
        exit: 0,
      });
      expect(outcome.status).toBe(0);
      expect(outcome.result?.status).toBe('passed');
      // Suite mode wraps the JVM in the runner-owned watchdog; the dispatch
      // paths must not.
      expect(
        outcome.javaLog.some((entry) => entry.startsWith('PARENT ') && entry.includes('timeout')),
      ).toBe(true);
      expect(outcome.result?.counts).toEqual({
        catalog: catalog.length,
        passed: catalog.length,
        failed: 0,
        unverified: 0,
        extra: 0,
      });
      const rows = resultRows(outcome);
      expect(rows).toHaveLength(catalog.length);
      for (const row of rows) {
        expect(row.terminal).toBe(terminal.has(row.fixture as string));
        expect(row.status).toBe('passed');
      }
      expect(
        rows.find(
          (row) =>
            row.fixture ===
            'return swing holds back for visible lethality, preserves kills and forced attacks, and values an untapped tax',
        )?.terminal,
      ).toBe(false);
      expect(
        rows.find(
          (row) =>
            row.fixture ===
            'stock-first Thrasios delegates speculative tutors and native recovery, resolves funded Ballista and Oracle finishes',
        )?.terminal,
      ).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it('marks only the identified fixture failed and keeps the rest unverified after an assertion abort', () => {
    const home = makeFakeForgeHome(PIN_BUILD_STAMP, true);
    try {
      const catalog = runnerCatalog('stock-first');
      const passes = `${catalog
        .slice(0, 3)
        .map((name) => `PASS ${name}`)
        .join('\\n')}\\n`;
      const outcome = runRunnerWithShims(['--fixtures', 'stock-first'], home, {
        stdout: passes,
        // The real launcher prints this marker for a thrown AssertionError
        // before the stack trace and exit 1; the shim mirrors it.
        stderr:
          'PILOT_ASSERTION_ABORT java.lang.AssertionError: expected both casts and one name decision: []\n\tat deep.stack\n',
        exit: 1,
      });
      expect(outcome.status).toBe(1);
      expect(outcome.result?.status).toBe('failed');
      expect(outcome.result?.exitCode).toBe(1);
      expect(outcome.result?.counts).toEqual({
        catalog: catalog.length,
        passed: 3,
        failed: 1,
        unverified: catalog.length - 4,
        extra: 0,
      });
      const rows = resultRows(outcome);
      expect(rows).toHaveLength(catalog.length);
      for (let index = 0; index < 3; index++) {
        expect(rows[index]?.status, `case ${index} passed`).toBe('passed');
      }
      expect(rows[3]?.fixture).toBe(catalog[3]);
      expect(rows[3]?.status).toBe('failed');
      expect(String(rows[3]?.reason)).toContain('PILOT_ASSERTION_ABORT');
      expect(String(rows[3]?.reason)).toContain('expected both casts and one name decision');
      expect(Number(rows[3]?.durationMs)).toBeGreaterThanOrEqual(0);
      for (let index = 4; index < catalog.length; index++) {
        expect(rows[index]?.status, `case ${index} stays unverified`).toBe('unverified');
      }
      expect(String(outcome.result?.reason)).toContain('PILOT_ASSERTION_ABORT');
      expect(String(outcome.result?.reason)).toContain('expected both casts and one name decision');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it('reports launcher infrastructure aborts as blocked, not assertion failures', () => {
    const home = makeFakeForgeHome(PIN_BUILD_STAMP, true);
    try {
      const catalog = runnerCatalog('stock-first');
      const passes = `${catalog
        .slice(0, 3)
        .map((name) => `PASS ${name}`)
        .join('\\n')}\\n`;
      const outcome = runRunnerWithShims(['--fixtures', 'stock-first'], home, {
        stdout: passes,
        stderr:
          'PILOT_INFRASTRUCTURE_ABORT java.util.concurrent.TimeoutException\n\tat companion.forgepilot.PilotFixtures.main\n',
        exit: 3,
      });
      expect(outcome.status).toBe(2);
      expect(outcome.result?.status).toBe('blocked');
      expect(outcome.result?.stage).toBe('launcher');
      expect(outcome.result?.exitCode).toBe(2);
      expect(outcome.result?.jvm).toEqual({ exitCode: 3 });
      expect(String(outcome.result?.reason)).toContain('PILOT_INFRASTRUCTURE_ABORT');
      expect(outcome.result?.counts).toEqual({
        catalog: catalog.length,
        passed: 3,
        failed: 0,
        unverified: catalog.length - 3,
        extra: 0,
      });
      const rows = resultRows(outcome);
      for (const row of rows) {
        expect(row.status).not.toBe('failed');
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it('treats an unmarked JVM exit 1 as blocked infrastructure, never an assertion failure', () => {
    const home = makeFakeForgeHome(PIN_BUILD_STAMP, true);
    try {
      const catalog = runnerCatalog('stock-first');
      // A pre-main JVM/startup failure exits 1 before PilotFixtures.main can
      // classify anything: no PILOT_ASSERTION_ABORT marker, no PASS lines.
      // The runner must never fabricate a pilot assertion failure from it.
      const outcome = runRunnerWithShims(['--fixtures', 'stock-first'], home, {
        stdout: '',
        stderr:
          'Error: Could not find or load main class companion.forgepilot.PilotFixtures\n' +
          'Caused by: java.lang.ClassNotFoundException: companion.forgepilot.PilotFixtures\n',
        exit: 1,
      });
      expect(outcome.status).toBe(2);
      expect(outcome.result?.status).toBe('blocked');
      expect(outcome.result?.stage).toBe('launcher');
      expect(outcome.result?.ok).toBe(false);
      expect(outcome.result?.exitCode).toBe(2);
      expect(outcome.result?.jvm).toEqual({ exitCode: 1 });
      // The captured stderr reason survives the block.
      expect(String(outcome.result?.reason)).toContain('Could not find or load main class');
      expect(outcome.result?.counts).toEqual({
        catalog: catalog.length,
        passed: 0,
        failed: 0,
        unverified: catalog.length,
        extra: 0,
      });
      const rows = resultRows(outcome);
      expect(rows).toHaveLength(catalog.length);
      for (const row of rows) {
        expect(row.status).toBe('unverified');
        expect(row.reason).toBeNull();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it('dispatches --game outside the suite path without suite timeout or qualification reports', () => {
    const home = makeFakeForgeHome(PIN_BUILD_STAMP, true);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-forge-game-'));
    try {
      const decks = [1, 2, 3, 4].map((seat) => {
        const deck = path.join(work, `deck-${seat}.txt`);
        fs.writeFileSync(deck, 'Island\n');
        return toPosixPath(deck);
      });
      const success = runRunnerWithShims(['--game', 'custom', '0', ...decks], home, {
        stdout: 'game ran\n',
        exit: 0,
      });
      expect(success.status).toBe(0);
      expect(success.stdout).toContain('game ran');
      expect(success.stdout).not.toContain('PILOT_SUITE_RESULT');
      expect(success.result).toBeNull();
      // The log records the full JVM command plus the parent process name:
      // the game path runs the JVM directly, without the suite timeout.
      expect(success.javaLog.filter((entry) => entry.startsWith('JAVA'))).toHaveLength(1);
      const javaLine = success.javaLog.find((entry) => entry.startsWith('JAVA'))!;
      expect(javaLine).toContain('companion.forgepilot.PilotMatch custom 0');
      expect(javaLine.endsWith(decks.join(' '))).toBe(true);
      expect(success.javaLog).not.toContain('PARENT timeout');
      const failed = runRunnerWithShims(['--game', 'custom', '0', ...decks], home, {
        stderr: 'boom\n',
        exit: 4,
      });
      expect(failed.status).toBe(4);
      expect(failed.result).toBeNull();
      expect(failed.stdout).not.toContain('PILOT_SUITE_RESULT');
      // Relative deck paths keep their usage rejection.
      const usage = runRunnerWithShims(['--game', 'custom', '0', 'deck.txt', 'a', 'b', 'c'], home, {
        exit: 0,
      });
      expect(usage.status).toBe(2);
      expect(usage.stderr).toContain('absolute paths');
      expect(usage.result).toBeNull();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);

  it('dispatches --check-decks and --check-recipes independently of the suite', () => {
    const home = makeFakeForgeHome(PIN_BUILD_STAMP, true);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-forge-check-'));
    try {
      const deck = path.join(work, 'deck.txt');
      fs.writeFileSync(deck, 'Island\n');
      const recipes = path.join(work, 'recipes.tsv');
      fs.writeFileSync(recipes, 'fixture:x\tIsland\n');
      const deckPosix = toPosixPath(deck);
      const recipesPosix = toPosixPath(recipes);
      const decksCheck = runRunnerWithShims(['--check-decks', deckPosix], home, { exit: 0 });
      expect(decksCheck.status).toBe(0);
      expect(decksCheck.result).toBeNull();
      expect(decksCheck.stdout).not.toContain('PILOT_SUITE_RESULT');
      expect(decksCheck.javaLog.filter((entry) => entry.startsWith('JAVA'))).toHaveLength(1);
      const decksLine = decksCheck.javaLog.find((entry) => entry.startsWith('JAVA'))!;
      expect(decksLine).toContain('companion.forgepilot.PilotMatch --check-decks');
      expect(decksLine.endsWith(deckPosix)).toBe(true);
      expect(
        decksCheck.javaLog.some(
          (entry) => entry.startsWith('PARENT ') && entry.includes('timeout'),
        ),
      ).toBe(false);
      const recipesCheck = runRunnerWithShims(['--check-recipes', recipesPosix, deckPosix], home, {
        exit: 0,
      });
      expect(recipesCheck.status).toBe(0);
      expect(recipesCheck.result).toBeNull();
      expect(recipesCheck.javaLog.filter((entry) => entry.startsWith('JAVA'))).toHaveLength(1);
      const recipesLine = recipesCheck.javaLog.find((entry) => entry.startsWith('JAVA'))!;
      expect(recipesLine).toContain('companion.forgepilot.PilotMatch --check-recipes');
      expect(recipesLine.endsWith(`${recipesPosix} ${deckPosix}`)).toBe(true);
      expect(
        recipesCheck.javaLog.some(
          (entry) => entry.startsWith('PARENT ') && entry.includes('timeout'),
        ),
      ).toBe(false);
      const failedCheck = runRunnerWithShims(['--check-decks', deckPosix], home, {
        stderr: 'invalid deck\n',
        exit: 3,
      });
      expect(failedCheck.status).toBe(3);
      expect(failedCheck.result).toBeNull();
      expect(failedCheck.stdout).not.toContain('PILOT_SUITE_RESULT');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);

  it('keeps provenance digests portable and fails closed when hashing fails', () => {
    // dash rejects Bash's `read -d ''`; portable newline iteration must be
    // used instead so no platform silently publishes empty-stream digests.
    // Comments are stripped: they document the restriction without using it.
    const commands = runnerScript.replace(/^[ \t]*#.*$/gm, '');
    expect(commands).not.toMatch(/read\s+(?:-[a-zA-Z]+\s+)*-d/);
    // An empty listing is a staging failure, never a digest, and every digest
    // call site propagates hashing failures into a blocked result.
    expect(runnerScript).toMatch(/\[ -s "\$scratch\/digest\.lines" \] \|\| return 1/);
    expect(runnerScript).toMatch(/\[ -s "\$scratch\/recipe\.lines" \] \|\| return 1/);
    expect(runnerScript).toContain("blocked_exit prepare 'cannot digest the staged launcher jar'");
    expect(runnerScript).toContain("blocked_exit prepare 'cannot digest the pinned engine jar'");
    expect(runnerScript).toContain("blocked_exit prepare 'cannot digest the frozen fixtures'");
    expect(runnerScript).toContain("blocked_exit prepare 'cannot digest the frozen recipes'");
    const home = makeFakeForgeHome(PIN_BUILD_STAMP, true);
    try {
      // A staged launcher jar that cannot be hashed makes the digest step
      // genuinely fail: the run blocks with a machine-readable result instead
      // of publishing a suite (or a collapsed digest) as if nothing happened.
      const outcome = runRunnerWithShims(
        ['--fixtures', 'stock-first'],
        home,
        { exit: 0 },
        {
          directoryLauncherJar: true,
        },
      );
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).toContain('INFRASTRUCTURE_BLOCKED [prepare]');
      expect(outcome.stderr).toContain('cannot digest the staged launcher jar');
      expect(outcome.result?.status).toBe('blocked');
      expect(outcome.result?.stage).toBe('prepare');
      expect(outcome.result?.results).toEqual([]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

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
