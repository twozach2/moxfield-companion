import { z } from 'zod';
import { snapshotRefSchema } from './gauntlet.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().min(1);
const pilotFields = {
  policyId: id,
  monteCarlo: z.enum(['off', 'on', 'max']),
  reviewSha256: digest,
};
const competitiveSeatSchema = z.strictObject({
  seat: z.number().int().min(1).max(4),
  ...snapshotRefSchema.shape,
  pilot: z.discriminatedUnion('arm', [
    z.strictObject({ arm: z.literal('stock'), ...pilotFields }),
    z.strictObject({
      arm: z.literal('custom'),
      ...pilotFields,
      // Explicit null denotes a reviewed built-in binding, not stock fallback.
      recipesSha256: digest.nullable(),
    }),
  ]),
});

/** A proposed exact table, not a qualification artifact or runnable pack. */
export const gauntletCompetitiveManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    league: z.literal('competitive'),
    rules: z.strictObject({ rulesetId: id, rulesetDigest: digest }),
    runtime: z.strictObject({
      adapterVersion: id,
      engineJarSha256: digest,
      launcherSha256: digest,
      resourcesSha256: digest,
      timeLimitPerGameMs: z.number().int().positive(),
    }),
    seats: z.array(competitiveSeatSchema).length(4),
  })
  .superRefine(({ seats }, ctx) => {
    const positions = new Set<number>();
    const revisions = new Map<string, (typeof seats)[number]>();
    for (const [index, seat] of seats.entries()) {
      if (positions.has(seat.seat)) {
        ctx.addIssue({
          code: 'custom',
          path: ['seats', index, 'seat'],
          message: 'duplicate seat number',
        });
      }
      positions.add(seat.seat);
      const previous = revisions.get(seat.revisionId);
      if (
        previous !== undefined &&
        (previous.deckId !== seat.deckId || previous.functionalHash !== seat.functionalHash)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['seats', index, 'revisionId'],
          message: 'conflicting snapshot for the same revision ID',
        });
      }
      revisions.set(seat.revisionId, seat);
    }
  });

export const gauntletCompetitiveIdentityReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  command: z.literal('gauntlet-competitive-identity'),
  ok: z.literal(true),
  league: z.literal('competitive'),
  runnable: z.literal(false),
  matchKey: z.string().regex(/^competitive-match-v1:[0-9a-f]{64}$/),
  manifest: gauntletCompetitiveManifestSchema,
});

export type GauntletCompetitiveManifest = z.infer<typeof gauntletCompetitiveManifestSchema>;
export type GauntletCompetitiveIdentityReport = z.infer<
  typeof gauntletCompetitiveIdentityReportSchema
>;
