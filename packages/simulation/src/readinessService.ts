import fs from 'node:fs';
import path from 'node:path';
import type {
  GauntletReadinessReview,
  ReadinessEnvironmentInput,
  ReadinessEvidenceInput,
  ReadinessReviewApplicationInput,
} from '@moxfield-companion/contracts';
import {
  gauntletPilotSuiteEvidenceSchema,
  gauntletReadinessReviewSchema,
  GAUNTLET_PILOT_TAXONOMY_VERSION,
} from '@moxfield-companion/contracts';
import { compareStrings, invalidInput, notFound } from '@moxfield-companion/domain';
import { getRevision, type DeckRow, type DbExecutor } from '@moxfield-companion/storage';
import { GAUNTLET_PINNED_ENGINE_BUILD, GAUNTLET_PINNED_ENGINE_VERSION } from './focalAdapter.js';

/**
 * Readiness service (qualification milestone): the read-only I/O half of
 * `gauntlet readiness`. Loads the real fixture-suite evidence artifact and
 * the explicit local review artifacts, resolves an exact revision selection
 * (current or explicit, with owner checks), and decides each review
 * artifact's application to the selected revision. The pure status/reducer
 * half lives in @moxfield-companion/analysis; this module never starts the
 * engine, contacts providers, enqueues, or reviews anything.
 */

/** Environment identities readiness binds reviews against. */
export function readinessEnvironment(): ReadinessEnvironmentInput {
  return {
    currentEngineVersion: GAUNTLET_PINNED_ENGINE_VERSION,
    currentEngineBuild: GAUNTLET_PINNED_ENGINE_BUILD,
    currentTaxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
  };
}

const MAX_DETAIL = 500;

function schemaIssueSummary(error: {
  issues: Array<{ path: PropertyKey[]; message: string }>;
}): string {
  const summary = error.issues
    .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
    .join('; ');
  return summary.length > MAX_DETAIL ? `${summary.slice(0, MAX_DETAIL)}…` : summary;
}

/**
 * Loads the real fixture-suite evidence artifact (the machine report
 * `scripts/test-forge-pilot.sh` writes). Failures are explicit unavailable
 * states, never silently empty — an unavailable evidence artifact blocks
 * every qualification downstream.
 */
export function loadReadinessEvidence(filePath: string): ReadinessEvidenceInput {
  const trimmed = filePath.trim();
  if (trimmed === '') {
    return {
      state: 'unavailable',
      unavailableReason: 'GAUNTLET_READINESS_EVIDENCE is not configured',
      identity: null,
      fixtures: null,
    };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(trimmed, 'utf8');
  } catch (error) {
    return {
      state: 'unavailable',
      unavailableReason: `cannot read ${trimmed}: ${(error as Error).message}`,
      identity: null,
      fixtures: null,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      state: 'unavailable',
      unavailableReason: `${trimmed} is not valid JSON: ${(error as Error).message}`,
      identity: null,
      fixtures: null,
    };
  }
  const check = gauntletPilotSuiteEvidenceSchema.safeParse(parsed);
  if (!check.success) {
    return {
      state: 'unavailable',
      unavailableReason: `${trimmed} does not match the fixture-suite evidence schema: ${schemaIssueSummary(check.error)}`,
      identity: null,
      fixtures: null,
    };
  }
  const fixtures = new Map<
    string,
    { status: string; expected: string; terminal: boolean | null }
  >();
  for (const row of check.data.results) {
    // First occurrence wins; the runner records unique fixture names.
    if (!fixtures.has(row.fixture)) {
      fixtures.set(row.fixture, {
        status: row.status,
        expected: row.expected,
        // The asserted terminal capability the runner recorded for this
        // fixture's actual assertions; unrecorded stays unknown, never a pass.
        terminal: typeof row.terminal === 'boolean' ? row.terminal : null,
      });
    }
  }
  return {
    state: 'loaded',
    unavailableReason: null,
    identity: {
      engineBuild: check.data.engine.buildStamp,
      engineJarSha256: check.data.engine.jarSha256,
      launcherSha256: check.data.launcher.jarSha256,
      resourcesSha256:
        typeof check.data.engine.resourcesSha256 === 'string'
          ? check.data.engine.resourcesSha256
          : null,
      fixturesDigest: check.data.fixtures.digest,
      recipesDigest: check.data.fixtures.recipesDigest,
    },
    fixtures,
  };
}

export interface LoadedReviewArtifact {
  sourceFile: string;
  /** Schema-valid artifact; null when the file failed validation. */
  artifact: GauntletReadinessReview | null;
  /** Precise parse/validation failure; null when valid. */
  parseError: string | null;
}

export interface ReadinessReviewsLoad {
  artifacts: LoadedReviewArtifact[];
  /** Non-fatal load warning (e.g. an unreadable configured directory). */
  warning: string | null;
}

/**
 * Scans the reviews directory for explicit local review artifacts
 * (`*.json`, sorted by filename). A missing directory is the normal
 * unreviewed state; an unreadable one is surfaced as a warning. Parsing
 * failures become rejected applications downstream — never silently
 * dropped, and never treated as review.
 */
export function loadReadinessReviewArtifacts(reviewsDir: string): ReadinessReviewsLoad {
  let entries: string[];
  try {
    entries = fs.readdirSync(reviewsDir).filter((name) => name.endsWith('.json'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { artifacts: [], warning: null };
    }
    return {
      artifacts: [],
      warning: `cannot read reviews directory ${reviewsDir}: ${(error as Error).message}`,
    };
  }
  const artifacts: LoadedReviewArtifact[] = [];
  for (const name of entries.sort(compareStrings)) {
    const sourceFile = path.join(reviewsDir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
    } catch (error) {
      artifacts.push({
        sourceFile,
        artifact: null,
        parseError: `cannot parse review artifact: ${(error as Error).message}`,
      });
      continue;
    }
    const check = gauntletReadinessReviewSchema.safeParse(parsed);
    artifacts.push(
      check.success
        ? { sourceFile, artifact: check.data, parseError: null }
        : {
            sourceFile,
            artifact: null,
            parseError: `review artifact fails its schema: ${schemaIssueSummary(check.error)}`,
          },
    );
  }
  return { artifacts, warning: null };
}

/**
 * Decides each of this deck's review artifacts' application to the selected
 * exact revision. Schema-invalid artifacts are rejected with their precise
 * cause; valid artifacts targeting a nonexistent revision, another deck's
 * revision, or a misrecorded functional hash are rejected; valid artifacts
 * for other real revisions of this deck are stale history. Only an exact
 * deck + revision + functional-hash match applies.
 */
export function applyReadinessReviews(
  db: DbExecutor,
  deckId: string,
  selectedRevisionId: string | null,
  artifacts: readonly LoadedReviewArtifact[],
): ReadinessReviewApplicationInput[] {
  const applications: ReadinessReviewApplicationInput[] = [];
  for (const entry of artifacts) {
    if (entry.artifact === null) {
      applications.push({
        artifact: null,
        sourceFile: entry.sourceFile,
        state: 'rejected',
        reason: entry.parseError ?? 'review artifact is invalid',
      });
      continue;
    }
    const artifact = entry.artifact;
    if (artifact.target.deckId !== deckId) {
      continue; // Another deck's review; it belongs to that deck's record.
    }
    const targetRevision = getRevision(db, artifact.target.revisionId);
    if (targetRevision === undefined) {
      applications.push({
        artifact,
        sourceFile: entry.sourceFile,
        state: 'rejected',
        reason: `review targets revision ${artifact.target.revisionId}, which does not exist in this archive`,
      });
      continue;
    }
    if (targetRevision.deckId !== artifact.target.deckId) {
      applications.push({
        artifact,
        sourceFile: entry.sourceFile,
        state: 'rejected',
        reason: `review targets revision ${artifact.target.revisionId}, which belongs to another deck`,
      });
      continue;
    }
    if (targetRevision.functionalHash !== artifact.target.functionalHash) {
      applications.push({
        artifact,
        sourceFile: entry.sourceFile,
        state: 'rejected',
        reason: `review records functional hash ${artifact.target.functionalHash} for revision ${artifact.target.revisionId}, but the revision's actual hash is ${targetRevision.functionalHash}`,
      });
      continue;
    }
    if (selectedRevisionId === null || artifact.target.revisionId !== selectedRevisionId) {
      applications.push({
        artifact,
        sourceFile: entry.sourceFile,
        state: 'stale',
        reason: `review covers revision ${artifact.target.revisionId} (hash ${artifact.target.functionalHash}), not the requested revision ${selectedRevisionId ?? '(none)'}`,
      });
      continue;
    }
    applications.push({
      artifact,
      sourceFile: entry.sourceFile,
      state: 'applicable',
      reason: null,
    });
  }
  return applications;
}

export interface ReadinessRevisionSelection {
  /** Selected exact revision; null when the deck has none committed. */
  revisionId: string | null;
  functionalHash: string | null;
  /** The user-requested revision id, when one was given. */
  requestedRevisionId: string | null;
}

/**
 * Exact-revision selection: an explicit revision must exist and belong to
 * the deck (unknown revisions and wrong-owner revisions are rejected);
 * otherwise the deck's current revision is selected.
 */
export function resolveReadinessRevision(
  db: DbExecutor,
  deck: DeckRow,
  requestedRevisionId: string | null,
): ReadinessRevisionSelection {
  if (requestedRevisionId !== null) {
    const revision = getRevision(db, requestedRevisionId);
    if (revision === undefined) {
      throw notFound(`revision not found: ${requestedRevisionId}`);
    }
    if (revision.deckId !== deck.id) {
      throw invalidInput(
        `revision ${requestedRevisionId} belongs to another deck; it is not a revision of ${deck.id}`,
      );
    }
    return {
      revisionId: revision.id,
      functionalHash: revision.functionalHash,
      requestedRevisionId,
    };
  }
  if (deck.currentRevisionId === null) {
    return { revisionId: null, functionalHash: null, requestedRevisionId: null };
  }
  const revision = getRevision(db, deck.currentRevisionId);
  if (revision === undefined) {
    throw invalidInput(
      `deck ${deck.id} points at missing revision ${deck.currentRevisionId}; the archive is inconsistent`,
    );
  }
  return {
    revisionId: revision.id,
    functionalHash: revision.functionalHash,
    requestedRevisionId: null,
  };
}

/** Pinned engine identity the readiness environment binds against. */
export function pinnedReadinessRuntime(): { engineVersion: string; engineBuild: string } {
  return {
    engineVersion: GAUNTLET_PINNED_ENGINE_VERSION,
    engineBuild: GAUNTLET_PINNED_ENGINE_BUILD,
  };
}
