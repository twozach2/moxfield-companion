import { z } from 'zod';
import {
  GAUNTLET_READINESS_REPORT_VERSION,
  GAUNTLET_READINESS_REVIEW_SCHEMA_VERSION,
  GAUNTLET_REVIEW_PACKET_REPORT_VERSION,
} from './version.js';

/**
 * Readiness contracts (qualification milestone): the read-only
 * `gauntlet readiness` report plus the two strict versioned local artifact
 * contracts it consumes — an explicit human review artifact and the real
 * Forge fixture-suite evidence recorded by `scripts/test-forge-pilot.sh`.
 *
 * Layering (ADR-consistent): readiness connects an exact deck revision and
 * its functional hash to rich local candidate metadata, an explicit
 * strategy/candidate review, and matching real fixture evidence. A recipe
 * match, a generated proposal, a bounded resource fixture or an empty
 * candidate set never implies qualification; only an explicit validated
 * local review artifact can change review, and a positive qualified review
 * must cite fixture evidence that the loaded real suite artifact actually
 * contains with passing status. Readiness itself is read-only: it never
 * constructs a game, contacts providers, enqueues, or reviews anything.
 */
// (GAUNTLET_PILOT_TAXONOMY_VERSION now lives in version.ts, shared with the
// feature-ID classifier that stamps it on every classification output.)

/** Overall readiness of one exact deck revision. */
export const gauntletReadinessStatusSchema = z.enum([
  /** No applicable validated review covers this exact revision. */
  'unreviewed',
  /** Reviewed, but the required plan structurally cannot pilot a pod win. */
  'unsupported',
  /** A supported terminal route exists, but verification gaps remain. */
  'partial',
  /** Review, identities, real fixture evidence and pod conditions all hold. */
  'qualified',
  /** A scoped non-combo (stock) strategy review is established. */
  'stock_reviewed',
]);
export type GauntletReadinessStatus = z.infer<typeof gauntletReadinessStatusSchema>;

/**
 * Precise readiness blockers. The five named codes (unknown / no-handler /
 * no-payoff / ambiguous / fixture-pending) cover missing knowledge,
 * unhandled loops, missing payoffs, template ambiguity and unconfirmed
 * fixture evidence; the remaining codes carry exact stale-identity and
 * pod-condition outcomes so changed inputs can never silently reuse a
 * qualification.
 */
export const gauntletReadinessBlockerCodeSchema = z.enum([
  /** Missing dataset/review/revision knowledge; never a wildcard pass. */
  'unknown',
  /** Required line's loop has no reviewed handler. */
  'no-handler',
  /** Required line's loop has no payoff binding (P-MANA alone is not a win). */
  'no-payoff',
  /** Template ambiguity (X-REVIEW) on a required line. */
  'ambiguous',
  /** Cited fixture evidence is missing, unparsed or not passed. */
  'fixture-pending',
  /** Cited evidence demonstrates bounded progress only — no terminal route. */
  'bounded-not-terminal',
  /** A required pod condition is contradicted by the revision itself. */
  'pod-condition-unsatisfied',
  /** A requested-pod condition awaits an actual pod (preflight rechecks). */
  'pod-condition-pending',
  /** Review covers a different exact revision/hash of this deck. */
  'stale-review',
  /** Engine build/version/jar identity changed (engine/resources). */
  'stale-runtime',
  /** The pinned Forge resources tree identity changed or is unbound. */
  'stale-resources',
  /** The focal adapter's composite runtime identity changed. */
  'stale-adapter',
  /** Launcher (and with it the compiled adapter/handler bytes) changed. */
  'stale-launcher',
  /** Recipe digest changed (recipe/binding identity). */
  'stale-recipe',
  /** Declared handler family is not the family of the cited evidence. */
  'stale-handler',
  /** Classification taxonomy version changed. */
  'stale-taxonomy',
  /** Fixture-suite digest changed. */
  'stale-fixture',
  /** Local combo dataset changed since the review (candidate knowledge). */
  'stale-dataset',
  /** Review references candidates outside the current inventory. */
  'stale-candidates',
  /** A required candidate's pieces cannot be proven present (unresolved). */
  'unresolved-binding',
  /** A required candidate is missing pieces from this exact revision. */
  'missing-pieces',
  /** Artifact is schema-invalid or misrecords the revision identity. */
  'review-invalid',
  /** Matched candidates the review does not decide stay unreviewed. */
  'unreviewed-candidates',
  /** The reviewed combo plan requires no terminal behavior at all. */
  'no-terminal-plan',
  /**
   * The requested pod pins the focal deck against itself (a mirror).
   * Readiness never assembles a pod so it never emits this; the run
   * preflight emits it when a qualified collection would play mirrors.
   */
  'mirror-pod',
]);
export type GauntletReadinessBlockerCode = z.infer<typeof gauntletReadinessBlockerCodeSchema>;

export const gauntletReadinessBlockerSchema = z.strictObject({
  code: gauntletReadinessBlockerCodeSchema,
  detail: z.string().min(1),
});
export type GauntletReadinessBlocker = z.infer<typeof gauntletReadinessBlockerSchema>;

/** One required-candidate role in an explicit review artifact. */
const reviewCandidateRoleSchema = z.enum(['required', 'excluded', 'unreviewed']);

/**
 * The reviewer's classification of one candidate. `handlerFamily` names the
 * reviewed handler/evidence family (the fixture-evidence family prefix, e.g.
 * `oracle-consultation` or `mana-`); `payoffFamily` names the terminal sink.
 * Both are null when the line is unclassified or unsupported — declaring
 * `capability: 'terminal'` without both is a rejected contradiction (an
 * artifact claiming unsupported required behavior qualified).
 */
const reviewClassificationSchema = z.strictObject({
  loopFamily: z.string().min(1),
  payoffFamily: z.string().min(1).nullable(),
  handlerFamily: z.string().min(1).nullable(),
  capability: z.enum(['terminal', 'bounded']),
});
export type GauntletReviewClassification = z.infer<typeof reviewClassificationSchema>;

/** One cited fixture-evidence family with the exact fixture names reviewed. */
const reviewFixtureEvidenceSchema = z.strictObject({
  family: z.string().min(1),
  names: z.array(z.string().min(1)).min(1),
});

const reviewCandidateSchema = z.strictObject({
  /** Combo variant id this decision covers (must exist in the inventory). */
  variantId: z.string().min(1),
  role: reviewCandidateRoleSchema,
  /** Required non-empty exactly when `role` is `excluded`. */
  reason: z.string().min(1).optional(),
  classification: reviewClassificationSchema.nullable().default(null),
  /** True when template slots are ambiguous (X-REVIEW) for this line. */
  ambiguous: z.boolean().default(false),
  /** Real fixture evidence the reviewer accepts for this line. */
  fixtures: z.array(reviewFixtureEvidenceSchema).default([]),
});

/** Pod conditions the strategy requires. The Oracle absent-name assumption
 * (Demonic Consultation must not exile into the named card) is the shipped
 * example: scope `focal-library` is checkable from the revision itself,
 * scope `requested-pod` can only be rechecked by a preflight against an
 * actual pod. */
const reviewPodConditionSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['absent-name']),
  name: z.string().min(1),
  scope: z.enum(['focal-library', 'requested-pod']),
  reason: z.string().min(1),
});

const reviewRuntimeSchema = z.strictObject({
  engineVersion: z.string().min(1),
  engineBuild: z.string().min(1),
  engineJarSha256: z.string().min(1),
  launcherSha256: z.string().min(1),
  /**
   * sha256 identity of the pinned Forge resources tree (`res/`) the
   * qualification covers, in the focal adapter's canonical sorted
   * relative-path/file-hash format. Optional so reviews authored before
   * resource binding existed stay readable; a qualified collection whose
   * review omits it cannot verify the requested install's resources bytes,
   * so qualified admission refuses instead of assuming a match.
   */
  resourcesSha256: z.string().min(1).optional(),
  /**
   * The focal adapter's composite runtime identity (`forge-focal-v1:…`,
   * exactly the adapter version the durable ledger binds in experiment
   * keys) under which the qualification ran. Optional for legacy reviews;
   * when present, a qualified focal collection must reproduce it from the
   * requested engine/launcher/resources bytes, so derivation drift can
   * never silently rebind a qualification.
   */
  adapterVersion: z.string().min(1).optional(),
  /**
   * SHA-256 of the exact custom recipe file, or explicit null to review the
   * built-in policy without a recipe file. Omission is legacy, not null:
   * a qualified request must prove a legacy binding from its fixture evidence.
   */
  recipesSha256: z.string().min(1).nullable().optional(),
});

/**
 * Explicit local review artifact (v1). Hand-authored by a reviewer; a
 * generated classification or binding proposal never constitutes review and
 * never carries this kind. The artifact binds the exact revision (id +
 * functional hash), the candidate knowledge it reviewed (dataset digest),
 * the taxonomy version, the actual runtime identities, the recipe/fixture
 * digests of the evidence it accepted, and per-candidate decisions.
 */
export const gauntletReadinessReviewSchema = z
  .strictObject({
    schemaVersion: z.literal(GAUNTLET_READINESS_REVIEW_SCHEMA_VERSION),
    kind: z.literal('gauntlet-readiness-review'),
    /** Stable reviewer-chosen id; ordering key when several apply. */
    reviewId: z.string().min(1),
    reviewedAt: z.iso.datetime({ offset: true }),
    /** Who reviewed; display data (never machine-verified identity). */
    reviewer: z.string().min(1),
    strategy: z.strictObject({
      /** combo = custom terminal plan; stock = scoped non-combo review. */
      intent: z.enum(['combo', 'stock']),
      scope: z.string().min(1),
    }),
    target: z.strictObject({
      deckId: z.string().min(1),
      revisionId: z.string().min(1),
      functionalHash: z.string().min(1),
    }),
    /** Active combo-dataset digest at review time (candidate knowledge). */
    datasetDigest: z.string().min(1),
    taxonomyVersion: z.string().min(1),
    runtime: reviewRuntimeSchema,
    recipesDigest: z.string().min(1),
    fixturesDigest: z.string().min(1),
    podConditions: z.array(reviewPodConditionSchema).default([]),
    candidates: z.array(reviewCandidateSchema).default([]),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, line] of value.candidates.entries()) {
      if (line.role === 'excluded' && (line.reason === undefined || line.reason.trim() === '')) {
        ctx.addIssue({
          code: 'custom',
          path: ['candidates', index, 'reason'],
          message: 'excluded candidates need a non-empty reason',
        });
      }
      if (seen.has(line.variantId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['candidates', index, 'variantId'],
          message: `duplicate decision for variant ${line.variantId}`,
        });
      }
      seen.add(line.variantId);
      const classification = line.classification;
      if (
        classification !== null &&
        classification.capability === 'terminal' &&
        (classification.handlerFamily === null || classification.payoffFamily === null)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['candidates', index, 'classification'],
          message:
            'terminal capability requires a reviewed handler and payoff; claiming it without them is an unsupported required behavior declared qualified',
        });
      }
    }
  });
export type GauntletReadinessReview = z.infer<typeof gauntletReadinessReviewSchema>;

/**
 * The subset of `scripts/test-forge-pilot.sh`'s suite result that readiness
 * consumes. The runner owns the full document, so unknown fields pass
 * through; the identity fields readiness binds on are strict about their
 * type but deliberately loose about extra keys so runner additions never
 * invalidate stored evidence parsing.
 */
export const gauntletPilotSuiteEvidenceSchema = z.looseObject({
  status: z.string().min(1),
  engine: z.looseObject({
    jarSha256: z.string().min(1),
    buildStamp: z.string().min(1),
    /**
     * sha256 identity of the Forge resources tree the suite ran against,
     * in the focal adapter's canonical sorted relative-path/file-hash
     * format. Optional so evidence artifacts recorded before resource
     * binding existed keep parsing; readiness compares a review's
     * resources identity against it only when both are recorded.
     */
    resourcesSha256: z.string().min(1).optional(),
  }),
  launcher: z.looseObject({
    jarSha256: z.string().min(1),
  }),
  fixtures: z.looseObject({
    digest: z.string().min(1),
    recipesDigest: z.string().min(1),
  }),
  results: z.array(
    z.looseObject({
      fixture: z.string().min(1),
      status: z.string().min(1),
      expected: z.string(),
      /**
       * The runner-recorded asserted terminal capability: true only when
       * this fixture's assertions credit an actual Forge terminal result.
       * Optional so artifacts recorded before capability binding existed
       * keep parsing; an unrecorded capability is unknown, never a pass.
       */
      terminal: z.boolean().optional(),
    }),
  ),
});
export type GauntletPilotSuiteEvidence = z.infer<typeof gauntletPilotSuiteEvidenceSchema>;

/** Rich matched candidate projection (full dataset metadata preserved). */
export const readinessCandidateSchema = z.strictObject({
  variantId: z.string().min(1),
  comboId: z.string().min(1),
  /** Provider status of the variant. */
  status: z.string().min(1),
  matchState: z.enum([
    'complete',
    'missing-one',
    'missing-many',
    'template-dependent',
    'unresolved',
  ]),
  missing: z.array(
    z.strictObject({
      name: z.string().min(1),
      /** Null when the provider could not pin the piece to an oracle id. */
      oracleId: z.string().min(1).nullable(),
      mustBeCommander: z.boolean(),
    }),
  ),
  /** True when a missing piece's name may hide inside an unresolved slot. */
  possiblyInUnresolvedSlot: z.boolean(),
  requiredCards: z.array(
    z.strictObject({
      oracleId: z.string().min(1).nullable(),
      name: z.string().min(1),
      quantity: z.number().int().positive(),
      /** Provider zone codes (B/C/E/G/H/L); display data. */
      zoneLocations: z.array(z.string().min(1)),
      mustBeCommander: z.boolean(),
      /** Zone-state conditions; null when the provider recorded none. */
      cardStates: z
        .strictObject({
          battlefield: z.string().min(1).nullable(),
          exile: z.string().min(1).nullable(),
          library: z.string().min(1).nullable(),
          graveyard: z.string().min(1).nullable(),
        })
        .nullable(),
      usedFace: z.number().int().nullable(),
    }),
  ),
  /** Template slots with their full constraints (queries, zones, zones). */
  templates: z.array(
    z.strictObject({
      templateId: z.number().int(),
      name: z.string().min(1),
      scryfallQuery: z.string().min(1).nullable(),
      quantity: z.number().int(),
      zoneLocations: z.array(z.string().min(1)),
      mustBeCommander: z.boolean(),
    }),
  ),
  /** Produced features with stable provider featureIds (never name-only). */
  features: z.array(
    z.strictObject({
      featureId: z.number().int(),
      name: z.string().min(1),
      uncountable: z.boolean().nullable(),
      status: z.string().min(1).nullable(),
      quantity: z.number().int(),
    }),
  ),
  ofIds: z.array(z.number().int()),
  includesIds: z.array(z.number().int()),
  manaNeeded: z.string().min(1).nullable(),
  manaValueNeeded: z.number().int().nullable(),
  prerequisites: z.array(z.string().min(1)),
  description: z.string(),
  sourceUrl: z.string().min(1),
  commanderLegal: z.boolean().nullable(),
  identity: z.string().nullable(),
  /** Required cards the provider could not pin to an oracle id. */
  unverifiableCardCount: z.number().int().nonnegative(),
  warnings: z.array(z.string().min(1)),
});
export type ReadinessCandidateRecord = z.infer<typeof readinessCandidateSchema>;

/** How a review artifact on disk applies to the selected exact revision. */
export const deckReadinessReviewApplicationSchema = z.strictObject({
  reviewId: z.string().min(1),
  sourceFile: z.string().min(1),
  reviewer: z.string().min(1),
  strategyIntent: z.enum(['combo', 'stock']),
  /** The revision the artifact targets (stale/rejected display). */
  targetRevisionId: z.string().min(1).nullable(),
  applied: z.boolean(),
  /** True when the artifact failed schema or identity validation. */
  rejected: z.boolean(),
  /** Why the artifact is not the active review; null when applied. */
  reason: z.string().min(1).nullable(),
});
export type DeckReadinessReviewApplication = z.infer<typeof deckReadinessReviewApplicationSchema>;

export const deckReadinessPodConditionSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['absent-name']),
  name: z.string().min(1),
  scope: z.enum(['focal-library', 'requested-pod']),
  reason: z.string().min(1),
  state: z.enum(['satisfied', 'unsatisfied', 'pending']),
  detail: z.string().min(1),
});
export type DeckReadinessPodCondition = z.infer<typeof deckReadinessPodConditionSchema>;

/** Readiness of one deck's selected exact revision. */
export const deckReadinessRecordSchema = z.strictObject({
  deckId: z.string().min(1),
  deckName: z.string().min(1),
  /** Selected exact revision; null when the deck has none committed. */
  revisionId: z.string().min(1).nullable(),
  functionalHash: z.string().min(1).nullable(),
  dataset: z
    .strictObject({
      datasetId: z.string().min(1),
      source: z.string().min(1),
      version: z.string().min(1),
      digest: z.string().min(1),
      variantCount: z.number().int().nonnegative(),
    })
    .nullable(),
  /** Full matched candidate inventory; never dropped for being unhandled. */
  candidates: z.array(readinessCandidateSchema),
  reviews: z.array(deckReadinessReviewApplicationSchema),
  status: gauntletReadinessStatusSchema,
  blockers: z.array(gauntletReadinessBlockerSchema),
  podConditions: z.array(deckReadinessPodConditionSchema),
  warnings: z.array(z.string().min(1)),
});
export type DeckReadinessRecord = z.infer<typeof deckReadinessRecordSchema>;

export const gauntletReadinessReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_READINESS_REPORT_VERSION),
  command: z.literal('gauntlet-readiness'),
  ok: z.literal(true),
  scope: z.enum(['deck', 'all']),
  decks: z.array(deckReadinessRecordSchema),
  warnings: z.array(z.string().min(1)),
});
export type GauntletReadinessReport = z.infer<typeof gauntletReadinessReportSchema>;

/** Draft decisions only. The output is deliberately not a review artifact. */
export const gauntletReviewPacketReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_REVIEW_PACKET_REPORT_VERSION),
  command: z.literal('gauntlet-review-packet'),
  target: gauntletReadinessReviewSchema.shape.target,
  deckName: z.string().min(1),
  datasetDigest: z.string().min(1),
  taxonomyVersion: z.string().min(1),
  unresolvedPlayableSlots: z.number().int().nonnegative(),
  proposedExclusions: z.array(
    z.strictObject({
      variantId: z.string().min(1),
      role: z.literal('excluded'),
      reason: z.string().min(1),
    }),
  ),
  needsReview: z.array(readinessCandidateSchema),
});
export type GauntletReviewPacketReport = z.infer<typeof gauntletReviewPacketReportSchema>;

// --- Service/reducer boundary shapes ---------------------------------------
// The readiness service (artifact/review loading, exact-revision resolution,
// candidate joining) and the pure readiness reducer exchange these shapes.
// They live in contracts so both sides share one definition without a
// sideways package dependency.

/** One recorded fixture result the loaded evidence carries. */
export interface ReadinessEvidenceFixtureRow {
  status: string;
  /** The recorded expected observation; display/provenance data. */
  expected: string;
  /**
   * The runner-recorded asserted terminal capability: true only when the
   * fixture's assertions credit an actual Forge terminal result. Null
   * when the loaded artifact does not record the capability; an unknown
   * capability is never treated as a terminal pass.
   */
  terminal: boolean | null;
}

/** Identity block of the loaded fixture-suite evidence. */
export interface ReadinessEvidenceIdentity {
  engineBuild: string;
  engineJarSha256: string;
  launcherSha256: string;
  /** Resources-tree identity, or null when the artifact does not record one. */
  resourcesSha256: string | null;
  fixturesDigest: string;
  recipesDigest: string;
}

/** Loaded real fixture-suite evidence, or an explicit unavailable state. */
export interface ReadinessEvidenceInput {
  state: 'loaded' | 'unavailable';
  /** Why the evidence is unavailable; null when loaded. */
  unavailableReason: string | null;
  identity: ReadinessEvidenceIdentity | null;
  /** fixture name -> recorded status and expected observation. */
  fixtures: ReadonlyMap<string, ReadinessEvidenceFixtureRow> | null;
}

/**
 * One review artifact's application to the selected exact revision, as
 * resolved by the service (which owns database existence checks). Only
 * schema-valid artifacts carry an `artifact`; `state` distinguishes exact
 * applicability from stale history and rejected input.
 */
export interface ReadinessReviewApplicationInput {
  artifact: GauntletReadinessReview | null;
  sourceFile: string;
  state: 'applicable' | 'stale' | 'rejected';
  reason: string | null;
}

/** Current pinned identities readiness binds reviews against. */
export interface ReadinessEnvironmentInput {
  currentEngineVersion: string;
  currentEngineBuild: string;
  currentTaxonomyVersion: string;
}

/** Reducer input for one deck's selected exact revision. */
export interface DeckReadinessInput {
  deckId: string;
  deckName: string;
  revisionId: string | null;
  functionalHash: string | null;
  /** Canonical mainboard card names, for focal-library pod conditions. */
  mainboardCardNames: readonly string[];
  dataset: DeckReadinessRecord['dataset'];
  /** Full matched candidate inventory (every state, never pre-filtered). */
  candidates: readonly ReadinessCandidateRecord[];
  reviewApplications: readonly ReadinessReviewApplicationInput[];
  evidence: ReadinessEvidenceInput;
  environment: ReadinessEnvironmentInput;
}
