import type { Command } from 'commander';
import type {
  GauntletCollectionMode,
  GauntletRunPreviewReport,
} from '@moxfield-companion/contracts';
import { invalidInput } from '@moxfield-companion/domain';
import { closeDatabase, listDecks, openDatabaseReadOnly } from '@moxfield-companion/storage';
import { resolveDeckRow } from '@moxfield-companion/sync';
import { loadConfig } from '../config.js';
import { print, printJson, runCommand } from '../io.js';
import { readPackManifest } from '../packManifest.js';
import { buildRunPreviewReport } from '../runPreviewService.js';
import { loadRuleset } from '../rulesets.js';

/**
 * Read-only `gauntlet preview` (qualification milestone): inspects the
 * exact work a collection would commit — focal/opponent exact identities,
 * pack, launcher/policy/recipe, plan lines, readiness blockers, mirror/
 * bracket/pod assumptions (requested-pod conditions rechecked against the
 * actual pinned pod), watchdog and requested allocation, with estimates
 * only when measured. Opens the archive through the genuine read-only
 * boundary (no creation, migration, journal change or backfill), never
 * enqueues, never reviews, never starts the engine.
 */

function shortDigest(digest: string): string {
  return `${digest.slice(0, 12)}…`;
}

type PreviewDeck = GauntletRunPreviewReport['decks'][number];
type PreviewPlanLine = PreviewDeck['planLines'][number];

const LINE_ROLE_LABELS: Record<PreviewPlanLine['role'], string> = {
  required: 'required',
  excluded: 'excluded',
  unreviewed: 'explicitly unreviewed',
  undecided: 'undecided (matched candidate the review does not decide)',
};

function formatPlanLine(line: PreviewPlanLine): string {
  const capability =
    line.capability === null
      ? ''
      : ` ${line.capability}` +
        (line.handlerFamily === null
          ? ''
          : ` (${line.handlerFamily} → ${line.payoffFamily ?? '?'})`);
  const ambiguity = line.ambiguous ? ' · template-ambiguous' : '';
  const match = line.matchState === null ? '' : ` · match ${line.matchState}`;
  const fixtures =
    line.citedFixtures === 0 ? '' : ` · ${String(line.citedFixtures)} cited fixture(s)`;
  return `  - ${line.variantId} ${LINE_ROLE_LABELS[line.role]}${capability}${ambiguity}${match}${fixtures}`;
}

function formatDeckSection(deck: PreviewDeck, plannedSlots: number): string[] {
  const lines: string[] = [
    `${deck.deckName} (${deck.deckId}) — revision ${deck.revisionId ?? '(none)'}` +
      (deck.functionalHash === null ? '' : ` · hash ${shortDigest(deck.functionalHash)}`),
  ];
  lines.push(
    deck.eligibility.ok
      ? '  eligibility: ok (ruleset audit, lifecycle, bracket)'
      : `  eligibility: REFUSED — ${deck.eligibility.reason ?? 'unknown reason'}`,
  );
  if (deck.warnings.length > 0) {
    lines.push('  warnings:');
    for (const warning of deck.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  lines.push(`  readiness: ${deck.readiness.status}`);
  if (deck.readiness.blockers.length > 0) {
    lines.push('  readiness blockers:');
    for (const blocker of deck.readiness.blockers) {
      lines.push(`  - [${blocker.code}] ${blocker.detail}`);
    }
  }
  if (deck.planLines.length === 0) {
    lines.push('  plan lines: none (zero matched candidates never implies stock competence)');
  } else {
    lines.push('  plan lines:');
    for (const line of deck.planLines) {
      lines.push(formatPlanLine(line));
    }
  }
  lines.push(
    deck.mirrorScenarios.length === 0
      ? '  mirrors: none (the pack never pins this deck against itself)'
      : `  mirrors: this deck is a pinned opponent in ${String(deck.mirrorScenarios.length)} scenario(s): ${deck.mirrorScenarios.join(', ')}`,
  );
  if (deck.admission.podConditions.length > 0) {
    lines.push('  pod conditions (rechecked against the actual pinned pod):');
    for (const condition of deck.admission.podConditions) {
      lines.push(
        `  - ${condition.id} (${condition.kind} "${condition.name}", ${condition.scope}): ${condition.state} — ${condition.detail}`,
      );
    }
  }
  lines.push(
    `  admission (${deck.admission.mode}): ` +
      (deck.admission.admitted
        ? `would be admitted (pod-resolved readiness ${deck.admission.status})`
        : `REFUSED (pod-resolved readiness ${deck.admission.status})`),
  );
  for (const blocker of deck.admission.blockers) {
    lines.push(`  - [${blocker.code}] ${blocker.detail}`);
  }
  // The combined verdict folds every enqueue refusal condition (gate,
  // eligibility, snapshot, binding, admission) into one displayed answer.
  lines.push(
    `  collection verdict (${deck.admission.mode}): ` +
      (deck.collection.enqueuesWork
        ? 'enqueue would commit work for this deck'
        : 'REFUSED — enqueue would commit no work for this deck'),
  );
  for (const reason of deck.collection.refusalReasons) {
    lines.push(`  - ${reason}`);
  }
  lines.push(
    deck.estimate.measured
      ? `  estimate (measured): ${deck.estimate.basis} · ETA ~${String(deck.estimate.etaHours)}h for ${String(plannedSlots)} planned slot(s)`
      : '  estimate: unavailable — no measured trailing-hour throughput for this deck and pack',
  );
  return lines;
}

function formatPreviewReport(report: GauntletRunPreviewReport): string {
  const lines: string[] = [
    `gauntlet preview — reference · ${report.mode} collection (${report.scope} scope)`,
    `Pack ${report.pack.packId} "${report.pack.name}" · digest ${shortDigest(report.pack.digest)} · ` +
      `bracket ${String(report.pack.bracket)} · ${report.pack.seatPolicy} · ${String(report.pack.scenarioCount)} scenario(s)`,
    `Allocation: ${String(report.allocation.requestedGamesPerArchetype)} requested → ${String(report.allocation.targetGamesPerArchetype)} target/archetype ` +
      `(24-seat cycle) × ${String(report.allocation.scenarios)} scenario(s) = ${String(report.allocation.plannedSlots)} planned slots` +
      (report.allocation.watchdogTimeLimitPerGameMs === null
        ? ''
        : ` · watchdog ${String(report.allocation.watchdogTimeLimitPerGameMs)} ms/game`),
  ];
  const pilot = report.pilot;
  const pilotParts = [`arm ${pilot.focalArm}`, `pilot ${pilot.pilotProfile}`];
  if (pilot.adapterVersion !== null) {
    pilotParts.push(`adapter ${pilot.adapterVersion}`);
  }
  if (pilot.launcherJar !== null) {
    pilotParts.push(
      `launcher ${pilot.launcherJar}` +
        (pilot.launcherSha256 === null
          ? ' (sha unavailable)'
          : ` (sha ${shortDigest(pilot.launcherSha256)})`),
    );
  }
  if (pilot.recipesFile !== null) {
    pilotParts.push(
      `recipes ${pilot.recipesFile}` +
        (pilot.recipesDigest === null
          ? ' (digest unavailable)'
          : ` (digest ${shortDigest(pilot.recipesDigest)})`),
    );
  }
  lines.push(
    `Pilot: ${pilotParts.join(' · ')} · engine ${pilot.engineVersion} (${pilot.engineBuild}) at ${pilot.engineHome}`,
  );
  lines.push(`Opponents (pinned snapshots): ${String(report.opponents.length)}`);
  for (const opponent of report.opponents) {
    lines.push(
      `  - ${opponent.deckName} (${opponent.deckId}) revision ${opponent.revisionId} · hash ${shortDigest(opponent.functionalHash)}`,
    );
  }
  for (const warning of report.warnings) {
    lines.push(`NOTE: ${warning}`);
  }
  for (const deck of report.decks) {
    lines.push('', ...formatDeckSection(deck, report.allocation.plannedSlots));
  }
  return lines.join('\n');
}

/** Raw commander option payload of `gauntlet preview`. */
interface PreviewOptions {
  deck?: string;
  all: boolean;
  pack: string;
  games: string;
  mode: string;
  focalArm?: 'stock' | 'custom';
  focalLauncher?: string;
  focalRecipes?: string;
  allowBracketMismatch: boolean;
  allowDraft: boolean;
  json: boolean;
}

/**
 * Validates the preview's explicit mode, scope selectors, exploratory-only
 * fences and focal-arm flag combinations, and parses the requested games.
 * Every fence violation refuses before the archive is even opened.
 */
function parsePreviewOptions(opts: PreviewOptions): {
  mode: GauntletCollectionMode;
  requestedGames: number;
} {
  const mode = opts.mode as GauntletCollectionMode;
  if (mode !== 'qualified' && mode !== 'exploratory') {
    throw invalidInput(`--mode must be "qualified" or "exploratory", got "${opts.mode}"`);
  }
  if (!opts.all && opts.deck === undefined) {
    throw invalidInput('preview needs --all or --deck <id>');
  }
  if (opts.all && opts.deck !== undefined) {
    throw invalidInput('--deck and --all are conflicting selectors; pass one scope');
  }
  if (mode === 'qualified' && (opts.allowDraft || opts.allowBracketMismatch)) {
    throw invalidInput(
      '--allow-draft/--allow-bracket-mismatch are exploratory fences; a qualified collection requires verified legality and a matching bracket',
    );
  }
  validatePreviewFocalArm(opts);
  const requestedGames = Number.parseInt(opts.games, 10);
  if (!Number.isInteger(requestedGames) || requestedGames <= 0) {
    throw invalidInput(`--games must be a positive integer, got "${opts.games}"`);
  }
  return { mode, requestedGames };
}

/** Focal-arm flag combinations: one explicit deck, launcher required, no recipes for stock. */
function validatePreviewFocalArm(opts: PreviewOptions): void {
  if (opts.focalArm !== undefined && opts.focalArm !== 'stock' && opts.focalArm !== 'custom') {
    throw invalidInput('--focal-arm must be "stock" or "custom"');
  }
  if (opts.focalArm !== undefined && opts.focalLauncher === undefined) {
    throw invalidInput('--focal-launcher is required with --focal-arm');
  }
  if (opts.focalArm === 'stock' && opts.focalRecipes !== undefined) {
    throw invalidInput('the focal stock arm does not take recipes');
  }
  if (opts.all && opts.focalArm !== undefined) {
    throw invalidInput('focal launcher preview requires one explicit --deck, not --all');
  }
}

/** Loads the pack manifest and refuses anything but the current seat policy. */
function loadPreviewPack(
  config: ReturnType<typeof loadConfig>,
  packId: string,
): Extract<ReturnType<typeof readPackManifest>, { manifest: unknown }> {
  const manifestOutcome = readPackManifest(`${config.gauntlet.packsDir}/${packId}.json`);
  if ('error' in manifestOutcome) {
    throw invalidInput(`pack "${packId}": ${manifestOutcome.error}`);
  }
  if (manifestOutcome.manifest.seatPolicy !== 'trial-balanced-24-v2') {
    throw invalidInput(
      `pack "${packId}" uses legacy seat policy "${manifestOutcome.manifest.seatPolicy}"; collections need a trial-balanced-24-v2 pack`,
    );
  }
  return manifestOutcome;
}

/** Resolves the previewed decks: one explicit deck or every revision-carrying deck. */
function resolvePreviewDecks(
  handle: ReturnType<typeof openDatabaseReadOnly>,
  deck: string | undefined,
): NonNullable<ReturnType<typeof resolveDeckRow>>[] {
  const decks =
    deck !== undefined
      ? [resolveDeckRow(handle, deck)].filter((row): row is NonNullable<typeof row> => row !== null)
      : listDecks(handle.db).filter((row) => row.currentRevisionId !== null);
  if (decks.length === 0) {
    throw invalidInput(
      deck === undefined
        ? 'no decks with committed revisions to preview (--all selects collection subjects)'
        : `deck not found: ${deck}`,
    );
  }
  return decks;
}

export function registerGauntletPreview(program: Command, gauntlet: Command): void {
  gauntlet
    .command('preview')
    .description(
      'Read-only preview of a planned collection: focal/opponent exact identities, pack,\n' +
        'launcher/policy/recipe, plan lines, readiness blockers, mirror/bracket/pod assumptions,\n' +
        'watchdog, allocation and measured-only estimates. Never enqueues or starts the engine',
    )
    .option('--deck <id>', 'preview one deck (deck id, "import:<localKey>", or local key)')
    .option('--all', 'preview every eligible deck in the archive', false)
    .requiredOption('--pack <packId>', 'benchmark pack id (manifest in the packs directory)')
    .requiredOption('--games <n>', 'requested games per archetype (allocation)')
    .requiredOption(
      '--mode <mode>',
      "explicit collection mode the preview evaluates: 'qualified' or 'exploratory'",
    )
    .option('--focal-arm <arm>', 'preview the isolated focal launcher: stock or custom')
    .option('--focal-launcher <jar>', 'compiled companion launcher jar (required with --focal-arm)')
    .option('--focal-recipes <tsv>', 'frozen reviewed recipe file (custom arm only)')
    .option(
      '--allow-bracket-mismatch',
      'evaluate eligibility with the bracket override (exploratory only)',
      false,
    )
    .option(
      '--allow-draft',
      'evaluate eligibility with the draft-ruleset override (exploratory only)',
      false,
    )
    .option('--json', 'machine-readable report on stdout', false)
    .action((options) =>
      runCommand(() => {
        const opts = options as PreviewOptions;
        const { mode, requestedGames } = parsePreviewOptions(opts);
        const config = loadConfig(program.opts<{ db?: string }>().db);
        const manifestOutcome = loadPreviewPack(config, opts.pack);
        const loaded = loadRuleset(config.rulesetsDir, config.rulesetId);
        if (mode === 'qualified' && !loaded.verified) {
          throw invalidInput(
            `qualified collection requires a verified ruleset; "${loaded.ruleset.id}" is a ${loaded.ruleset.status} ruleset awaiting human review`,
          );
        }
        // Genuine read-only open: no creation, journal change, migration or
        // classification backfill; preview never writes anything.
        const handle = openDatabaseReadOnly(config.databasePath);
        try {
          const decks = resolvePreviewDecks(handle, opts.deck);
          const report = buildRunPreviewReport(handle, {
            mode,
            scope: opts.all ? 'all' : 'deck',
            decks,
            requestedGames,
            manifest: manifestOutcome.manifest,
            packDigest: manifestOutcome.digest,
            gauntlet: {
              forgeHome: config.gauntlet.forgeHome,
              forgeJar: config.gauntlet.forgeJar,
              reviewsDir: config.gauntlet.reviewsDir,
              readinessEvidencePath: config.gauntlet.readinessEvidencePath,
              timeLimitPerGameMs: config.gauntlet.timeLimitPerGameMs,
              aiProfile: config.gauntlet.aiProfile,
              aiMonteCarlo: config.gauntlet.aiMonteCarlo,
            },
            loaded,
            // The preview stays available with the gate disabled; the
            // combined verdict reports the refusal enqueue would raise.
            gauntletEnabled: config.gauntlet.enabled,
            focalArm: opts.focalArm ?? null,
            launcherJar: opts.focalLauncher ?? null,
            recipesFile: opts.focalRecipes ?? null,
            allowDraft: opts.allowDraft,
            allowBracketMismatch: opts.allowBracketMismatch,
          });
          if (opts.json) {
            printJson(report);
            return 0;
          }
          print(formatPreviewReport(report));
          return 0;
        } finally {
          closeDatabase(handle);
        }
      }),
    );
}
