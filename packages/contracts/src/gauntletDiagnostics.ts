import { z } from 'zod';
import {
  gauntletEffectiveCollectionModeSchema,
  gauntletReferenceLeagueSchema,
  gauntletSlotCoverageBlockSchema,
} from './gauntlet.js';
import { GAUNTLET_DIAGNOSTICS_REPORT_VERSION } from './version.js';

const count = z.number().int().nonnegative();
const label = z.string().min(1);
const telemetryCoverageSchema = z.strictObject({
  games: count,
  withTelemetry: count,
  /** Includes absent, inapplicable and invalid evidence; never a negative observation. */
  unknown: count,
  /** Subset of unknown with malformed or inconsistent applicable evidence. */
  invalid: count,
});
const milestone = { kind: label, card: label, games: count };
const setup = z.array(
  z.strictObject({ stage: label, status: label, card: label.nullable(), games: count }),
);
const recastRejections = z.array(z.strictObject(milestone));
const observationsSchema = z.strictObject({
  natural: telemetryCoverageSchema,
  watchdog: telemetryCoverageSchema,
  otherTimeouts: count,
  policies: z.array(label),
  plans: z.array(
    z.strictObject({
      planId: label,
      natural: z.strictObject({
        eligibleGames: count,
        gamesWithDecision: count,
        /** Wins in games with this milestone, not wins attributable to it. */
        milestones: z.array(z.strictObject({ ...milestone, naturalWins: count })),
        setup,
        recastRejections,
      }),
      watchdog: z.strictObject({
        observedPlanGames: count,
        milestones: z.array(z.strictObject(milestone)),
        setup,
        recastRejections,
      }),
    }),
  ),
});

const gauntletDiagnosticActionSchema = z.strictObject({
  planId: label,
  category: z.enum(['mana', 'life', 'access', 'interaction', 'pilot-review']),
  source: z.enum(['setup', 'recast']),
  code: label,
  card: label.nullable(),
  naturalGames: count,
  watchdogGames: count,
  nextCheck: label,
});
export type GauntletDiagnosticAction = z.infer<typeof gauntletDiagnosticActionSchema>;

export const gauntletDiagnosticsReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_DIAGNOSTICS_REPORT_VERSION),
  command: z.literal('gauntlet-diagnostics'),
  league: gauntletReferenceLeagueSchema,
  ok: z.literal(true),
  experimentId: label,
  deckId: label.nullable(),
  revisionId: label.nullable(),
  functionalHash: label,
  packId: label,
  packDigest: label,
  engineBuild: label,
  adapterVersion: label,
  pilotProfile: label,
  arm: z.enum(['custom', 'stock', 'default']),
  pilotMc: label,
  seatPolicy: label,
  collectionMode: gauntletEffectiveCollectionModeSchema,
  timeLimitPerGameMs: z.number().int().positive().nullable(),
  coverage: gauntletSlotCoverageBlockSchema,
  observations: observationsSchema,
  actions: z.array(gauntletDiagnosticActionSchema),
  warnings: z.array(z.string()),
});

export type GauntletDiagnosticsReport = z.infer<typeof gauntletDiagnosticsReportSchema>;
export type GauntletDiagnosticObservations = z.infer<typeof observationsSchema>;
