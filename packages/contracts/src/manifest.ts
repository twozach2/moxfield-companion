import { z } from 'zod';
import { MANIFEST_SCHEMA_VERSION } from './version.js';
import { visibilitySchema } from './normalized.js';

export const manifestRevisionSchema = z.strictObject({
  file: z.string().min(1),
  sourceUpdatedAt: z.iso.datetime({ offset: true }).optional(),
  observedAt: z.iso.datetime({ offset: true }).optional(),
});

export const manifestDeckEntrySchema = z.strictObject({
  localKey: z
    .string()
    .min(1)
    .max(120)
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
      'localKey must be a slug (letters, digits, dot, dash, underscore)',
    ),
  name: z.string().min(1),
  /** Single current list; mutually exclusive with `revisions` at parse time. */
  file: z.string().min(1).optional(),
  /** Ordered revision history; each entry becomes (or confirms) one revision. */
  revisions: z.array(manifestRevisionSchema).min(1).optional(),
  commanders: z.array(z.string().min(1)).optional(),
  format: z.string().min(1).default('commander'),
  visibility: visibilitySchema.default('unknown'),
  targetBracket: z.number().int().min(1).max(5).optional(),
  family: z.string().min(1).optional(),
  buildStatus: z.enum(['planned', 'built', 'archived', 'unknown']).default('unknown'),
  notes: z.string().optional(),
});

export const manifestSchema = z.strictObject({
  schemaVersion: z.literal(MANIFEST_SCHEMA_VERSION),
  /** User-declared reconciliation target for the whole library, not a fact. */
  expectedDeckCount: z.number().int().positive().optional(),
  decks: z.array(manifestDeckEntrySchema).min(1),
});

export type ManifestRevision = z.infer<typeof manifestRevisionSchema>;
export type ManifestDeckEntry = z.infer<typeof manifestDeckEntrySchema>;
export type LibraryManifest = z.infer<typeof manifestSchema>;
