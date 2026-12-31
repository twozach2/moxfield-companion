import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { evaluateRunAdmission } from '@moxfield-companion/analysis';
import {
  gauntletReadinessReviewSchema,
  type GauntletCompetitiveManifest,
} from '@moxfield-companion/contracts';
import { incompleteData, invalidInput } from '@moxfield-companion/domain';
import {
  COMPETITIVE_ADAPTER_VERSION,
  loadGauntletDeck,
  loadReadinessEvidence,
  parsePilotRecipes,
  readPilotRecipeBytes,
  readinessEnvironment,
} from '@moxfield-companion/simulation';
import {
  catalogStatus,
  closeDatabase,
  findDeck,
  openDatabaseReadOnly,
} from '@moxfield-companion/storage';
import { auditDeckRow } from './commands/audit.js';
import type { CompanionConfig } from './config.js';
import { evaluateDeckReadiness } from './readinessService.js';
import { loadRuleset } from './rulesets.js';
import { pilotRecipesRefusal, resolveRequestedRuntimeIdentities } from './runAdmission.js';

type Seat = GauntletCompetitiveManifest['seats'][number];

function loadSeatReview(seat: Seat, reviewsDir: string) {
  const file = path.join(reviewsDir, `${seat.pilot.reviewSha256}.json`);
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    throw incompleteData(`seat ${seat.seat}: missing or unreadable review ${file}`);
  }
  if (createHash('sha256').update(bytes).digest('hex') !== seat.pilot.reviewSha256) {
    throw invalidInput(`seat ${seat.seat}: review bytes do not match reviewSha256`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw invalidInput(`seat ${seat.seat}: review is not valid JSON`);
  }
  const { data: artifact } = gauntletReadinessReviewSchema.safeParse(raw);
  if (artifact === undefined) {
    throw invalidInput(`seat ${seat.seat}: expected an explicit readiness review artifact`);
  }
  const { target, strategy } = artifact;
  if (
    target.deckId !== seat.deckId ||
    target.revisionId !== seat.revisionId ||
    target.functionalHash !== seat.functionalHash
  ) {
    throw invalidInput(`seat ${seat.seat}: review is not for the exact submitted revision`);
  }
  if (strategy.intent !== (seat.pilot.arm === 'stock' ? 'stock' : 'combo')) {
    throw invalidInput(`seat ${seat.seat}: review does not authorize the ${seat.pilot.arm} arm`);
  }
  if (seat.pilot.arm === 'custom' && artifact.runtime.recipesSha256 !== seat.pilot.recipesSha256) {
    throw invalidInput(
      `seat ${seat.seat}: review does not pin the submitted custom recipe binding`,
    );
  }
  return { sourceFile: file, artifact, parseError: null };
}

function loadSeatRecipes(seat: Seat, recipesDir: string | undefined) {
  if (seat.pilot.arm === 'stock' || seat.pilot.recipesSha256 === null) return null;
  const digest = seat.pilot.recipesSha256;
  if (recipesDir === undefined) {
    throw invalidInput(`seat ${seat.seat}: --recipes-dir is required for external recipes`);
  }
  const file = path.join(recipesDir, `${digest}.tsv`);
  let bytes: Buffer;
  try {
    bytes = readPilotRecipeBytes(file);
  } catch (error) {
    throw invalidInput(`seat ${seat.seat}: cannot load recipes: ${(error as Error).message}`);
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw invalidInput(`seat ${seat.seat}: recipe bytes do not match recipesSha256`);
  }
  return { bytes, requested: { file, digest, recipes: parsePilotRecipes(bytes.toString('utf8')) } };
}

/** Resolve all four exact snapshots and review pins before starting any engine. */
export function admitCompetitiveMatch(
  manifest: GauntletCompetitiveManifest,
  config: CompanionConfig,
  launcherJar: string,
  recipesDir?: string,
) {
  const { rules, runtime, seats } = manifest;
  if (runtime.adapterVersion !== COMPETITIVE_ADAPTER_VERSION) {
    throw invalidInput(`competitive matches require adapterVersion ${COMPETITIVE_ADAPTER_VERSION}`);
  }
  for (const seat of seats) {
    if (seat.pilot.monteCarlo !== 'off') {
      throw invalidInput(`seat ${seat.seat}: competitive Monte Carlo must be off`);
    }
    if (seat.pilot.arm === 'stock' && seat.pilot.policyId !== 'forge-default') {
      throw invalidInput(`seat ${seat.seat}: the supported stock policy is forge-default`);
    }
  }
  const loaded = loadRuleset(config.rulesetsDir, rules.rulesetId);
  if (!loaded.verified || loaded.ruleset.digest !== rules.rulesetDigest) {
    throw invalidInput('competitive matches require the exact verified ruleset in the manifest');
  }
  const reviews = seats.map((seat) => loadSeatReview(seat, config.gauntlet.reviewsDir));
  const recipes = seats.map((seat) => loadSeatRecipes(seat, recipesDir));
  const evidence = loadReadinessEvidence(config.gauntlet.readinessEvidencePath);
  const environment = readinessEnvironment();
  const requested = resolveRequestedRuntimeIdentities({
    forgeHome: config.gauntlet.forgeHome || undefined,
    forgeJar: config.gauntlet.forgeJar || undefined,
    focalArm: 'stock',
    launcherJar,
    recipesDigest: null,
    bindQualifiedIdentities: true,
  });
  if (
    !requested.engineBuildMatchesPin ||
    requested.engineJarSha256 !== runtime.engineJarSha256 ||
    requested.launcherSha256 !== runtime.launcherSha256 ||
    requested.resourcesDigest !== runtime.resourcesSha256
  ) {
    throw invalidInput(
      'competitive manifest does not match the pinned Forge runtime, launcher, and resources',
    );
  }
  const handle = openDatabaseReadOnly(config.databasePath);
  try {
    return handle.sqlite.transaction(() => {
      const catalogVersion = catalogStatus(handle.db).activeVersion?.id ?? null;
      const decks = seats.map((seat) => {
        const source = loadGauntletDeck(handle.db, seat.deckId, seat.revisionId);
        if (source.functionalHash !== seat.functionalHash) {
          throw invalidInput(`seat ${seat.seat}: archived revision does not match functionalHash`);
        }
        const deck = findDeck(handle.db, { deckId: seat.deckId })!;
        // Audit the pinned revision, which may no longer be the current one.
        const { report, auditedDeck } = auditDeckRow(
          handle,
          { ...deck, currentRevisionId: seat.revisionId },
          loaded,
          null,
          catalogVersion,
        );
        if (auditedDeck === null || report === null || !report.ok || !report.auditComplete) {
          throw invalidInput(
            `seat ${seat.seat}: pinned revision did not pass the complete Commander audit`,
          );
        }
        const mainboard = auditedDeck.cards
          .filter((card) => card.board === 'mainboard')
          .map((card) => card.name ?? card.rawName);
        return { source, deck, mainboard };
      });
      for (const [index, seat] of seats.entries()) {
        const { source, deck } = decks[index]!;
        const review = reviews[index]!;
        const recipe = recipes[index];
        if (recipe != null) {
          const refusal = pilotRecipesRefusal(recipe.requested, source);
          if (refusal !== null) throw invalidInput(`seat ${seat.seat}: ${refusal}`);
        }
        const { record, activeReview } = evaluateDeckReadiness(
          handle,
          { deck, requestedRevisionId: seat.revisionId },
          [review],
          evidence,
          environment,
        );
        const opponents = new Map(
          decks.flatMap(({ mainboard }, i) =>
            i === index ? [] : [[String(i + 1), mainboard] as const],
          ),
        );
        const admission = evaluateRunAdmission({
          mode: 'qualified',
          readiness: record,
          activeReview,
          focalArm: seat.pilot.arm,
          requestedLauncherSha256: requested.launcherSha256,
          requestedRecipesDigest: recipe?.requested.digest ?? null,
          requestedEngineJarSha256: requested.engineJarSha256,
          requestedResourcesDigest: requested.resourcesDigest,
          requestedAdapterVersion: requested.adapterVersion,
          reviewedEngineJarSha256: evidence.identity?.engineJarSha256 ?? null,
          reviewedRecipesDigest: evidence.identity?.recipesDigest ?? null,
          requestedEngineBuildMatchesPin: requested.engineBuildMatchesPin,
          // The competitive proposal explicitly assigns all four snapshots; mirrors are intentional.
          mirrorScenarios: [],
          podOpponentMainboards: opponents,
        });
        if (!admission.admitted) {
          const reasons = admission.blockers
            .map(({ code, detail }) => `${code}: ${detail}`)
            .join('; ');
          throw invalidInput(`seat ${seat.seat}: competitive admission refused: ${reasons}`);
        }
      }
      return {
        decks: decks.map(({ source }) => source),
        recipes: recipes.map((recipe) => recipe?.bytes ?? null),
      };
    })();
  } finally {
    closeDatabase(handle);
  }
}
