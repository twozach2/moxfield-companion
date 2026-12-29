import { z } from 'zod';
import {
  GAUNTLET_BINDING_FAMILY_ALLOWLIST_VERSION,
  GAUNTLET_BINDING_PROPOSAL_REPORT_VERSION,
  GAUNTLET_BINDING_PROPOSAL_SCHEMA_VERSION,
  GAUNTLET_PILOT_TAXONOMY_VERSION,
} from './version.js';
import { readinessCandidateSchema } from './gauntletReadiness.js';

/**
 * Binding-proposal contracts (qualification milestone): the deterministic
 * multilabel feature-ID classifier (VAL-QUAL-013) and the one typed
 * allowlisted mana-loop-to-funded-counter-damage proposal family
 * (VAL-QUAL-014/015).
 *
 * Classification labels are inspection data: outcome and resource labels
 * never prove a mechanism, a payoff, legality or review. Mechanism binding
 * happens only through the family's reviewed role registry, and generated
 * proposals are always `status: 'proposed'`, `executable: false`,
 * `reviewed: false` — they never admit a recipe, change review, or start a
 * game. There is no arbitrary prose-to-code path and no universal graph
 * executor: the family's shape mirrors the existing strict TSV
 * `ManaLoopRecipe` rows (producer/untapper/payoff/≤4 supports) consumed by
 * the existing Java `CounterDamagePayoff` handler.
 */

// --- Feature-ID classification table (VAL-QUAL-013) -------------------------

/** Label kinds. Loop/payoff are mechanism vocabulary; resource/outcome are
 * capability-neutral observations. */
export const comboLabelKindSchema = z.enum(['loop', 'payoff', 'resource', 'outcome']);
export type ComboLabelKind = z.infer<typeof comboLabelKindSchema>;

export const comboLabelSchema = z.strictObject({
  id: z.string().min(1),
  kind: comboLabelKindSchema,
});
export type ComboLabel = z.infer<typeof comboLabelSchema>;

/**
 * The versioned, curated feature-ID → label mapping table. Keyed on the
 * stable numeric `featureId` (never on display prose): renaming an outcome
 * cannot change its classification, and an unknown ID carrying familiar
 * prose stays unclassified. Spellbook features describe results, so the
 * shipped seed table maps outcome/resource labels only — a loop label is
 * never derived from an outcome feature; mechanisms bind through the
 * binder's separately validated roles.
 */
export const comboFeatureTaxonomySchema = z
  .strictObject({
    version: z.string().min(1),
    labels: z.array(comboLabelSchema).min(1),
    featureMappings: z.array(
      z.strictObject({
        featureId: z.number().int(),
        /** Display name at table-authoring time; never used for matching. */
        name: z.string().min(1),
        labels: z.array(z.string().min(1)).min(1),
      }),
    ),
  })
  .superRefine((table, ctx) => {
    const byId = new Map<string, ComboLabelKind>();
    for (const [index, label] of table.labels.entries()) {
      if (byId.has(label.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['labels', index, 'id'],
          message: `duplicate label id ${label.id}`,
        });
      }
      byId.set(label.id, label.kind);
    }
    const seenFeatures = new Set<number>();
    for (const [index, mapping] of table.featureMappings.entries()) {
      if (seenFeatures.has(mapping.featureId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['featureMappings', index, 'featureId'],
          message: `duplicate mapping for feature ${String(mapping.featureId)}`,
        });
      }
      seenFeatures.add(mapping.featureId);
      for (const [labelIndex, labelId] of mapping.labels.entries()) {
        if (!byId.has(labelId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['featureMappings', index, 'labels', labelIndex],
            message: `unknown label ${labelId}`,
          });
        }
      }
    }
  });
export type ComboFeatureTaxonomy = z.infer<typeof comboFeatureTaxonomySchema>;

/**
 * The shipped seed table (docs/gauntlet-pilot-taxonomy.md §3 refined): the
 * repo's documented synthetic IDs plus the two categories the counter-
 * damage family inspects. Extending it is a reviewed table change that
 * bumps `GAUNTLET_PILOT_TAXONOMY_VERSION`; everything unmapped stays
 * explicitly unclassified and no dataset is downloaded to extend it.
 */
const COMBO_FEATURE_TAXONOMY_DATA = {
  version: GAUNTLET_PILOT_TAXONOMY_VERSION,
  labels: [
    { id: 'L-MANA', kind: 'loop' },
    { id: 'P-DAMAGE', kind: 'payoff' },
    { id: 'P-MANA', kind: 'payoff' },
    { id: 'R-MANA', kind: 'resource' },
    { id: 'O-INFINITE-MANA', kind: 'outcome' },
    { id: 'O-GAME-WIN', kind: 'outcome' },
  ],
  featureMappings: [
    { featureId: 5, name: 'Win the game', labels: ['O-GAME-WIN'] },
    { featureId: 12, name: 'Infinite Mana', labels: ['O-INFINITE-MANA', 'R-MANA'] },
  ],
} as const;

let cachedTaxonomy: ComboFeatureTaxonomy | null = null;

/** The validated shipped taxonomy table (memoized). */
export function comboFeatureTaxonomy(): ComboFeatureTaxonomy {
  cachedTaxonomy ??= comboFeatureTaxonomySchema.parse(COMBO_FEATURE_TAXONOMY_DATA);
  return cachedTaxonomy;
}

/** Classification of one variant's features (pure output of the classifier). */
export const comboVariantClassificationSchema = z.strictObject({
  taxonomyVersion: z.string().min(1),
  variantId: z.string().min(1),
  comboId: z.string().min(1),
  /** Sorted union of all mapped labels (may span several kinds). */
  labels: z.array(comboLabelSchema),
  /** Features whose IDs the table does not know, retained with their names. */
  unclassifiedFeatures: z.array(
    z.strictObject({ featureId: z.number().int(), name: z.string().min(1) }),
  ),
  /** Per-feature classification in deterministic (featureId, name) order. */
  features: z.array(
    z.strictObject({
      featureId: z.number().int(),
      name: z.string().min(1),
      uncountable: z.boolean().nullable(),
      status: z.string().nullable(),
      quantity: z.number().int(),
      labels: z.array(comboLabelSchema),
    }),
  ),
});
export type ComboVariantClassification = z.infer<typeof comboVariantClassificationSchema>;

// --- Typed allowlisted binding family (VAL-QUAL-014) ------------------------

export const bindingRoleSchema = z.enum(['producer', 'untapper', 'payoff', 'support']);
export type BindingRole = z.infer<typeof bindingRoleSchema>;

/** Where a role may legally sit in the deck. Engine roles are battlefield
 * permanents (mainboard); supports may also be the commander. */
export const bindingRoleBoardSchema = z.enum(['mainboard', 'mainboard-or-commander']);
export type BindingRoleBoard = z.infer<typeof bindingRoleBoardSchema>;

/** How a role piece produces mana. `colorsAmongControlledPermanents` is
 * decklist-checkable only as an upper bound (runtime board state governs). */
const manaProductionSchema = z.strictObject({
  symbols: z.array(z.string().min(1)).min(1),
  scope: z.enum(['always', 'colorsAmongControlledPermanents']),
});

const familyRegistryEntrySchema = z.strictObject({
  /** Canonical card name (the key the reviewed registry binds). */
  name: z.string().min(1),
  roles: z.array(bindingRoleSchema).min(1),
  minQuantity: z.number().int().positive(),
  produces: z.array(manaProductionSchema).default([]),
  /** Activation cost the piece needs to untap (null when not an untapper). */
  untapActivation: z
    .strictObject({
      symbols: z.array(z.string().min(1)),
      generic: z.number().int().nonnegative(),
    })
    .nullable()
    .default(null),
});

const familyFixtureRefSchema = z.strictObject({
  fixture: z.string().min(1),
  kind: z.enum(['positive', 'negative']),
});

/**
 * One typed allowlisted family definition. The allowlist is the reviewed
 * role registry plus the recorded real fixture evidence shapes; anything
 * not listed is unallowlisted and rejected, never invented.
 */
export const bindingFamilyDefinitionSchema = z
  .strictObject({
    familyId: z.string().min(1),
    allowlistVersion: z.number().int().positive(),
    taxonomyVersion: z.string().min(1),
    loopFamily: z.string().min(1),
    payoffFamily: z.string().min(1),
    /** Fixture-evidence family prefix recorded by the real suite runner. */
    handlerFamily: z.string().min(1),
    /** Existing Java handlers the family reuses (no generated code). */
    javaHandlers: z.array(z.string().min(1)).min(1),
    roleBoards: z.strictObject({
      producer: bindingRoleBoardSchema,
      untapper: bindingRoleBoardSchema,
      payoff: bindingRoleBoardSchema,
      support: bindingRoleBoardSchema,
    }),
    registry: z.array(familyRegistryEntrySchema).min(1),
    evidenceShapes: z.array(
      z.strictObject({
        producer: z.string().min(1),
        untapper: z.string().min(1),
        /** Supports the recorded fixtures actually exercised. */
        supportsExercised: z.array(z.string().min(1)),
        fixtures: z.array(familyFixtureRefSchema).min(1),
      }),
    ),
  })
  .superRefine((family, ctx) => {
    const byName = new Map<string, string>();
    for (const [index, entry] of family.registry.entries()) {
      const key = entry.name.toLowerCase();
      if (byName.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['registry', index, 'name'],
          message: `duplicate registry entry for ${entry.name}`,
        });
        continue;
      }
      byName.set(key, entry.name);
      if (new Set(entry.roles).size !== entry.roles.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['registry', index, 'roles'],
          message: `registry entry ${entry.name} repeats a role`,
        });
      }
    }
    const shapes = new Set<string>();
    for (const [index, shape] of family.evidenceShapes.entries()) {
      const key = `${shape.producer.toLowerCase()}\u0000${shape.untapper.toLowerCase()}`;
      if (shapes.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['evidenceShapes', index],
          message: `duplicate evidence shape for ${shape.producer} + ${shape.untapper}`,
        });
      }
      shapes.add(key);
      for (const [field, name] of [
        ['producer', shape.producer],
        ['untapper', shape.untapper],
      ] as const) {
        if (!byName.has(name.toLowerCase())) {
          ctx.addIssue({
            code: 'custom',
            path: ['evidenceShapes', index, field],
            message: `evidence shape names unregistered ${name}`,
          });
        }
      }
      const seen = new Set<string>();
      for (const [fixtureIndex, fixture] of shape.fixtures.entries()) {
        if (seen.has(fixture.fixture)) {
          ctx.addIssue({
            code: 'custom',
            path: ['evidenceShapes', index, 'fixtures', fixtureIndex],
            message: `duplicate fixture ${fixture.fixture}`,
          });
        }
        seen.add(fixture.fixture);
      }
    }
  });
export type BindingFamilyDefinition = z.infer<typeof bindingFamilyDefinitionSchema>;

/**
 * The one shipped allowlisted family (VAL-QUAL-014): mana loop → funded
 * counter damage, reusing the existing strict TSV `ManaLoopRecipe` rows and
 * the existing Java `CounterDamagePayoff` handler. Registry facts come from
 * the pinned engine's own card data and the frozen fixture suite:
 *
 * - Basalt Monolith: `{T}: Add {C}{C}{C}` and `{3}: Untap this artifact` —
 *   producer and self-untapper in one piece.
 * - Kinnan, Bonder Prodigy: taps-for-mana reflection support.
 * - Faeburrow Elder: producer; mana of colors among controlled permanents.
 * - Freed from the Real: aura untapper whose activation costs `{U}`.
 * - Walking Ballista: payoff; its activations need only generic mana.
 *
 * Real fixture evidence: `mana-counter-*` groups recorded by
 * `scripts/test-forge-pilot.sh` on the frozen 12.27 candidate.
 */
const MANA_LOOP_COUNTER_DAMAGE_FAMILY_DATA = {
  familyId: 'mana-loop-counter-damage',
  allowlistVersion: GAUNTLET_BINDING_FAMILY_ALLOWLIST_VERSION,
  taxonomyVersion: GAUNTLET_PILOT_TAXONOMY_VERSION,
  loopFamily: 'L-MANA',
  payoffFamily: 'P-DAMAGE',
  handlerFamily: 'mana-',
  javaHandlers: ['ManaLoopRecipe', 'CounterDamagePayoff'],
  roleBoards: {
    producer: 'mainboard',
    untapper: 'mainboard',
    payoff: 'mainboard',
    support: 'mainboard-or-commander',
  },
  registry: [
    {
      name: 'Basalt Monolith',
      roles: ['producer', 'untapper'],
      minQuantity: 1,
      produces: [{ symbols: ['C'], scope: 'always' }],
      untapActivation: { symbols: [], generic: 3 },
    },
    {
      name: 'Faeburrow Elder',
      roles: ['producer'],
      minQuantity: 1,
      produces: [{ symbols: ['W', 'U', 'B', 'R', 'G'], scope: 'colorsAmongControlledPermanents' }],
      untapActivation: null,
    },
    {
      name: 'Freed from the Real',
      roles: ['untapper'],
      minQuantity: 1,
      produces: [],
      untapActivation: { symbols: ['U'], generic: 0 },
    },
    {
      name: 'Kinnan, Bonder Prodigy',
      roles: ['support'],
      minQuantity: 1,
      produces: [],
      untapActivation: null,
    },
    {
      name: 'Walking Ballista',
      roles: ['payoff'],
      minQuantity: 1,
      produces: [],
      untapActivation: null,
    },
  ],
  evidenceShapes: [
    {
      producer: 'Basalt Monolith',
      untapper: 'Basalt Monolith',
      supportsExercised: ['Kinnan, Bonder Prodigy'],
      fixtures: [
        { fixture: 'mana-counter-cast', kind: 'positive' },
        { fixture: 'mana-counter-charge', kind: 'positive' },
        { fixture: 'mana-counter-low-yield-pod', kind: 'positive' },
        { fixture: 'mana-counter-over-cap', kind: 'negative' },
        { fixture: 'mana-counter-untap-mill', kind: 'negative' },
      ],
    },
    {
      producer: 'Faeburrow Elder',
      untapper: 'Freed from the Real',
      supportsExercised: [],
      fixtures: [
        { fixture: 'mana-counter-aura', kind: 'positive' },
        { fixture: 'mana-counter-forty', kind: 'positive' },
        { fixture: 'mana-counter-full-life-pod', kind: 'positive' },
      ],
    },
  ],
} as const;

/** Family ids the binder may propose at all; anything else is rejected. */
export const ALLOWLISTED_BINDING_FAMILY_IDS: readonly string[] = ['mana-loop-counter-damage'];

let cachedFamily: BindingFamilyDefinition | null = null;

/** The validated shipped family definition (memoized). */
export function manaLoopCounterDamageFamily(): BindingFamilyDefinition {
  cachedFamily ??= bindingFamilyDefinitionSchema.parse(MANA_LOOP_COUNTER_DAMAGE_FAMILY_DATA);
  return cachedFamily;
}

// --- Proposal records -------------------------------------------------------

export const bindingDecisionSchema = z.enum([
  'proposed',
  'rejected',
  'needs-review',
  'not-in-family',
]);
export type BindingDecision = z.infer<typeof bindingDecisionSchema>;

export const bindingDecisionReasonSchema = z.strictObject({
  code: z.string().min(1),
  detail: z.string().min(1),
});
export type BindingDecisionReason = z.infer<typeof bindingDecisionReasonSchema>;

export const bindingProposalRoleSchema = z.strictObject({
  role: bindingRoleSchema,
  /** The deck's resolved Oracle id for the piece (never guessed). */
  oracleId: z.string().min(1),
  name: z.string().min(1),
  quantity: z.number().int().positive(),
  board: z.enum(['mainboard', 'commanders']),
  mustBeCommander: z.boolean(),
  /** Provider zone codes carried through unchanged. */
  zoneLocations: z.array(z.string().min(1)),
});
export type BindingProposalRole = z.infer<typeof bindingProposalRoleSchema>;

export const bindingProposalSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_BINDING_PROPOSAL_SCHEMA_VERSION),
  familyId: z.string().min(1),
  allowlistVersion: z.number().int().positive(),
  taxonomyVersion: z.string().min(1),
  loopFamily: z.string().min(1),
  payoffFamily: z.string().min(1),
  handlerFamily: z.string().min(1),
  javaHandlers: z.array(z.string().min(1)).min(1),
  /** Proposals are always proposed-only, never executable or reviewed. */
  status: z.literal('proposed'),
  executable: z.literal(false),
  reviewed: z.literal(false),
  target: z.strictObject({
    deckId: z.string().min(1),
    revisionId: z.string().min(1),
    functionalHash: z.string().min(1),
    variantId: z.string().min(1),
    comboId: z.string().min(1),
    sourceUrl: z.string().min(1),
    datasetId: z.string().min(1),
    datasetDigest: z.string().min(1),
  }),
  roles: z.array(bindingProposalRoleSchema),
  resources: z.strictObject({
    /** Variant manaNeeded carried through unchanged (never reinterpreted). */
    manaNeeded: z.string().min(1).nullable(),
    funding: z.strictObject({
      status: z.enum(['fundable', 'board-dependent']),
      detail: z.string().min(1),
    }),
  }),
  /** Original prerequisite prose carried through unchanged. */
  prerequisites: z.array(z.string().min(1)),
  fixtureEvidence: z.array(
    z.strictObject({
      fixture: z.string().min(1),
      kind: z.enum(['positive', 'negative']),
      state: z.enum([
        'recorded-passed',
        'recorded-not-passed',
        'not-in-evidence',
        'evidence-unavailable',
      ]),
      status: z.string().nullable(),
    }),
  ),
  /** 'recorded' only when every positive fixture is recorded as passed. */
  evidenceState: z.enum(['recorded', 'pending']),
  warnings: z.array(z.string().min(1)),
});
export type BindingProposal = z.infer<typeof bindingProposalSchema>;

export const bindingDecisionRecordSchema = z.strictObject({
  variantId: z.string().min(1),
  comboId: z.string().min(1),
  decision: bindingDecisionSchema,
  reasons: z.array(bindingDecisionReasonSchema),
  /** Present only for `proposed`; never for rejected/review/not-in-family. */
  proposal: bindingProposalSchema.nullable(),
  classification: comboVariantClassificationSchema,
  /** Full rich candidate metadata (identity, zones, templates, prereqs). */
  candidate: readinessCandidateSchema,
});
export type BindingDecisionRecord = z.infer<typeof bindingDecisionRecordSchema>;

export const gauntletProposalsReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_BINDING_PROPOSAL_REPORT_VERSION),
  command: z.literal('gauntlet-proposals'),
  ok: z.literal(true),
  scope: z.enum(['deck', 'all']),
  familyId: z.string().min(1),
  taxonomyVersion: z.string().min(1),
  allowlistVersion: z.number().int().positive(),
  evidence: z.strictObject({
    state: z.enum(['loaded', 'unavailable']),
    unavailableReason: z.string().min(1).nullable(),
    identity: z
      .strictObject({
        engineBuild: z.string().min(1),
        engineJarSha256: z.string().min(1),
        launcherSha256: z.string().min(1),
        fixturesDigest: z.string().min(1),
        recipesDigest: z.string().min(1),
      })
      .nullable(),
  }),
  decks: z.array(
    z.strictObject({
      deckId: z.string().min(1),
      deckName: z.string().min(1),
      revisionId: z.string().min(1).nullable(),
      functionalHash: z.string().min(1).nullable(),
      /** Active dataset the candidates came from (null when none active). */
      dataset: z
        .strictObject({
          datasetId: z.string().min(1),
          source: z.string().min(1),
          version: z.string().min(1),
          digest: z.string().min(1),
          variantCount: z.number().int().nonnegative(),
        })
        .nullable(),
      candidates: z.array(bindingDecisionRecordSchema),
      warnings: z.array(z.string().min(1)),
    }),
  ),
  warnings: z.array(z.string().min(1)),
});
export type GauntletProposalsReport = z.infer<typeof gauntletProposalsReportSchema>;
