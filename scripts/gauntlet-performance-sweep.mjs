#!/usr/bin/env node
/**
 * Phase C performance sweep for the durable Gauntlet worker (ADR-0009).
 *
 * Runs a controlled matrix of {parallel, batchSize} cells against the built
 * CLI (`apps/cli/dist/index.js`), sampling engine-process RSS and CPU while
 * each cell drains a small disposable experiment, then prints one markdown
 * row per cell:
 *
 *   parallel | batch | slots | wall_s | slots/h | jvm_boots | boot_s/slot | peak_rss_mb | java_cpu_s
 *
 * Methodology constraints (GAUNTLET remediation brief §Phase C):
 * - The engine lane must be idle: the sweep aborts if any worker lease is
 *   active or any benchmark run is in flight, and it pauses every active
 *   experiment except its own disposable ones (restoring them after).
 * - Sweep subjects are the two machinery decks already enqueued under
 *   explicit eligibility overrides (The Emperor of Palamecia, Auntie
 *   Ool, Cursewretch); their experiments are canceled after the sweep so
 *   their trials never aggregate into inference-grade standings.
 * - Each cell uses a fresh target raise (extend) so its slots are new; the
 *   prior cell's resolved slots are excluded from that cell's rate by
 *   measuring only slots resolved during the cell's wall window.
 * - Wall-clock timing is CPU-contention-sensitive: do not run anything
 *   else while the sweep runs.
 *
 * Usage: node scripts/gauntlet-performance-sweep.mjs [--cells parallel:batch,...] [--yes]
 */

import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const REPO = new URL('..', import.meta.url).pathname;
const CLI = new URL('../apps/cli/dist/index.js', import.meta.url).pathname;
const DB = `${REPO}data/companion.sqlite`;

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? '') : undefined;
};
const has = (name) => args.includes(name);
if (!has('--yes')) {
  console.error('refusing to run without --yes (this pauses experiments and launches engines)');
  process.exit(2);
}

const cli = (jsonArgs) =>
  JSON.parse(execFileSync('node', [CLI, 'gauntlet', ...jsonArgs], { encoding: 'utf8' }));
const cliText = (jsonArgs) =>
  execFileSync('node', [CLI, 'gauntlet', ...jsonArgs], { encoding: 'utf8' });

const sh = (cmd) => execFileSync('/bin/bash', ['-c', cmd], { encoding: 'utf8' }).trim();

const MACHINERY_DECKS = [
  'e0bedc53-d0ce-495f-a773-29ac3f8fac55', // The Emperor of Palamecia
  '9518d391-2bcc-41c1-a16b-37a5dd4ade52', // Auntie Ool, Cursewretch
];

const defaultCells = ['2:4', '2:12', '4:4', '4:12', '6:4', '6:12', '8:4', '8:12'];
const cells = (flag('--cells') ?? defaultCells.join(',')).split(',');

function laneBusy() {
  // A lease row whose TTL has already passed is stale (its worker died
  // without a reap); it is not a live engine. Compare the newest expiry
  // against the wall clock in JS to avoid SQLite ISO-format pitfalls.
  const newestExpiry = sh(
    `sqlite3 ${DB} "SELECT COALESCE(MAX(expires_at), '') FROM gauntlet_batch_leases WHERE state='active';"`,
  );
  const leasesLive = newestExpiry !== '' && Date.parse(newestExpiry) > Date.now() ? 1 : 0;
  const runs = Number(
    sh(`sqlite3 ${DB} "SELECT COUNT(*) FROM gauntlet_runs WHERE status='running';"`),
  );
  return { leases: leasesLive, runs };
}

function javaSample() {
  // RSS in KB, cumulative CPU seconds, per live java process.
  const out = sh(`ps -axo pid=,rss=,cputime=,comm= | awk '$4 ~ /java$/ {print $2, $3}'`);
  let rssKb = 0;
  let cpuS = 0;
  let procs = 0;
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [rss, cpu] = line.split(/\s+/);
    rssKb += Number(rss) || 0;
    // ps cputime is MM:SS below one hour and H:MM:SS above it.
    const parts = String(cpu).split(':').map(Number);
    const seconds =
      parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
    cpuS += seconds || 0;
    procs += 1;
  }
  return { rssKb, cpuS, procs };
}

function slotCounts() {
  const out = sh(
    `sqlite3 ${DB} "SELECT state, COUNT(*) FROM gauntlet_experiment_slots GROUP BY state;"`,
  );
  const counts = { pending: 0, leased: 0, resolved: 0, failed: 0 };
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [state, n] = line.split('|');
    counts[state] = Number(n);
  }
  return counts;
}

function experimentIds() {
  return MACHINERY_DECKS.map(
    (deckId) =>
      sh(
        `sqlite3 ${DB} "SELECT id FROM gauntlet_experiments WHERE focal_deck_id='${deckId}';"`,
      ).split('\n')[0],
  ).filter(Boolean);
}

const experiments = experimentIds();
if (experiments.length === 0) {
  console.error('no machinery experiments found; enqueue them first');
  process.exit(2);
}

const busy = laneBusy();
if (busy.leases > 0 || busy.runs > 0) {
  console.error(
    `engine lane busy (active leases: ${busy.leases}, running runs: ${busy.runs}); aborting`,
  );
  process.exit(3);
}

// Pause everything else so cells measure their own slots only. The status
// list prints 8-char id prefixes; resolve them to full ids before calling
// commands that require exact ids. This runs inside the try below so any
// crash still resumes what was paused.
const allIds = sh(`sqlite3 ${DB} "SELECT id FROM gauntlet_experiments;"`)
  .split('\n')
  .filter((line) => line.trim() !== '');
const fullIdOf = (prefix) => allIds.find((id) => id.startsWith(prefix));
const paused = [];

const rows = [];
try {
  for (const line of cliText(['status']).split('\n')) {
    const m = line.match(/^([0-9a-f]{8}) (\S.+) \[(\w+)\]/);
    if (!m || m[3] !== 'active') continue;
    if (experiments.some((id) => id.startsWith(m[1]))) continue;
    const full = fullIdOf(m[1]);
    if (full === undefined) {
      throw new Error(`cannot resolve experiment id from prefix ${m[1]}`);
    }
    cliText(['pause', full]);
    paused.push(full);
  }
  console.error(`paused ${paused.length} non-sweep experiment(s)`);

  // Hard check: after pausing, every pending slot must belong to a sweep
  // experiment. Anything else means the pause step failed and cells would
  // drain the whole queue (observed live once; do not let it repeat).
  const machineryPrefixes = new Set(experiments.map((id) => id.slice(0, 8)));
  const stray = sh(
    `sqlite3 ${DB} "SELECT s.experiment_id, COUNT(*) FROM gauntlet_experiment_slots s WHERE s.state='pending' GROUP BY s.experiment_id;"`,
  );
  for (const line of stray.split('\n')) {
    if (!line.trim()) continue;
    const [experimentId, count] = line.split('|');
    const prefix = experimentId.slice(0, 8);
    if (machineryPrefixes.has(prefix)) continue;
    if (!paused.some((id) => id.startsWith(prefix))) {
      throw new Error(`experiment ${prefix} still has ${count} pending slots and was not paused`);
    }
  }
  console.error('pause check passed: only sweep experiments have pending slots');

  for (const cell of cells) {
    const [parallelStr, batchStr] = cell.split(':');
    const parallel = Number(parallelStr);
    const batchSize = Number(batchStr);

    // Fresh work per cell: raise each machinery experiment's target so new
    // slots appear. The worker report counts only slots this run recorded,
    // so accumulation across cells does not distort per-cell rates.
    for (const id of experiments) {
      const status = cli(['status', id, '--json']);
      const current = status.targetGamesPerArchetype;
      cliText(['extend', id, '--games', String(current + 2)]);
    }

    const t0 = Date.now();
    const child = spawn(
      'node',
      [
        CLI,
        'gauntlet',
        'worker',
        '--parallel',
        String(parallel),
        '--batch-size',
        String(batchSize),
        '--json',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let workerReport = null;
    child.stdout.on('data', (chunk) => {
      try {
        workerReport = JSON.parse(String(chunk));
      } catch {
        /* partial chunks; the final one parses */
      }
    });

    let peakRssKb = 0;
    let firstCpu = null;
    let lastCpu = null;
    let peakProcs = 0;
    while (child.exitCode === null && child.signalCode === null) {
      const sample = javaSample();
      peakRssKb = Math.max(peakRssKb, sample.rssKb);
      peakProcs = Math.max(peakProcs, sample.procs);
      if (sample.cpuS > 0) {
        if (firstCpu === null) firstCpu = sample.cpuS;
        lastCpu = sample.cpuS;
      }
      await sleep(2000);
    }
    // The loop condition already proves the child exited (exitCode or
    // signalCode is set, which only happens after the 'exit' event has
    // fired) — attaching a fresh 'exit' listener here would wait for an
    // event that can never re-fire. The worker writes its JSON report
    // with a synchronous fd write before exiting, so the data handler
    // holds the final report now.
    const wallS = Math.round((Date.now() - t0) / 1000);

    const after = slotCounts();
    const report = workerReport ?? { slotsRecorded: 0, batchesRun: 0 };
    const resolvedThisCell = report.slotsRecorded;
    const rate = wallS > 0 ? Math.round((resolvedThisCell * 3600) / wallS) : 0;
    const boots = report.batchesRun;
    rows.push({
      parallel,
      batchSize,
      slots: resolvedThisCell,
      requeued: report.slotsRequeued ?? 0,
      failed: report.slotsFailed ?? 0,
      wallS,
      slotsPerHour: rate,
      jvmBoots: boots,
      bootSecondsPerSlot:
        resolvedThisCell > 0 ? Math.round((wallS / resolvedThisCell) * 10) / 10 : null,
      peakRssMb: Math.round(peakRssKb / 1024),
      peakJavaProcs: peakProcs,
      javaCpuS: firstCpu !== null ? Math.round(lastCpu - firstCpu) : 0,
      pendingLeft: after.pending,
    });
    console.error(
      `cell ${parallel}:${batchSize} done — ${resolvedThisCell} slots in ${wallS}s (${rate}/h)`,
    );
  }
} finally {
  // Restore paused experiments and leave both machinery experiments canceled
  // so sweep trials never re-enter the active queue.
  for (const id of paused) {
    cliText(['resume', id]);
  }
  for (const id of experiments) {
    try {
      cliText(['cancel', id]);
    } catch {
      /* already canceled */
    }
  }
}

console.log(
  '| parallel | batch | slots | wall_s | slots/h | jvm_boots | boot_s/slot | peak_rss_mb | peak_java | java_cpu_s | requeued | failed |',
);
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  console.log(
    `| ${r.parallel} | ${r.batchSize} | ${r.slots} | ${r.wallS} | ${r.slotsPerHour} | ` +
      `${r.jvmBoots} | ${r.bootSecondsPerSlot ?? '-'} | ${r.peakRssMb} | ${r.peakJavaProcs} | ` +
      `${r.javaCpuS} | ${r.requeued} | ${r.failed} |`,
  );
}
