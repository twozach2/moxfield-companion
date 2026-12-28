import { sql } from 'drizzle-orm';
import type { DbExecutor } from '../db.js';

/**
 * Duration at which a legacy "resolved win" is pinned to the engine's
 * 120s sim clock (observed 120,073-120,154 ms with fabricated "has won!"
 * tails): a forced ending, not a natural completion.
 */
export const SUSPECT_ENGINE_CLOCK_MIN_MS = 119_000;

/**
 * One-time, idempotent classification of pre-remediation gauntlet evidence
 * (remediation brief §3.3). Legacy trials ran under the batch-indexed seat
 * rotation (`balanced-24-v1`: focal effectively pinned to seat 1 for the
 * observed two-game allocations) and were classified by a parser that could
 * not distinguish the engine's internal slow-match clock termination from a
 * natural finish — so near-cap wins are suspects, not certified outcomes.
 *
 * Rows are flagged, never rewritten: outcomes, timestamps and raw messages
 * stay exactly as recorded. New certified trials (schedule_version set)
 * and runs (experiment_key set) are excluded, so the sweep is safe to run
 * on every database open.
 */
export function flagLegacyGauntletEvidence(db: DbExecutor): void {
  db.run(sql`
    UPDATE gauntlet_trials SET quality_flags = 'legacy_pilot'
    WHERE quality_flags IS NULL AND schedule_version IS NULL
  `);
  // Duration pinned at the engine's default 120s sim clock (observed
  // 120,073-120,154 ms with fabricated "has won!" tails) marks a forced
  // ending the legacy parser recorded as a resolved win.
  db.run(sql`
    UPDATE gauntlet_trials
    SET quality_flags = 'legacy_pilot,suspect_engine_clock'
    WHERE quality_flags = 'legacy_pilot'
      AND outcome = 'win'
      AND duration_ms >= ${SUSPECT_ENGINE_CLOCK_MIN_MS}
  `);
  db.run(sql`
    UPDATE gauntlet_runs SET evidence_class = 'historical_pilot'
    WHERE evidence_class IS NULL AND experiment_key IS NULL
  `);
}

/** The exact columns the legacy classification predicates read. */
export interface LegacyEvidenceProvenance {
  /** Seat-schedule version; null for legacy trials. */
  scheduleVersion: string | null;
  /** Stored quality flags; null when the sweep has not reached the row. */
  qualityFlags: string | null;
  /** Stored evidence class; null when the sweep has not reached the run. */
  evidenceClass: string | null;
  /** Compatibility key; null for legacy runs. */
  experimentKey: string | null;
  /** Raw recorded outcome (the suspect predicate reads global wins). */
  outcome: string | null;
  /** Recorded duration; null when the row predates the column. */
  durationMs: number | null;
}

/** Effective classification a read projection reports for one row. */
export interface EffectiveEvidenceProvenance {
  evidenceClass: string | null;
  qualityFlags: string | null;
}

/**
 * Pure, nonmutating equivalent of `flagLegacyGauntletEvidence` for read
 * projections: report commands open archives through a genuine read-only
 * boundary (no backfill), so pre-remediation rows the one-time writer
 * sweep has not reached yet must still report with the same labels the
 * sweep would persist. Explicit stored values are preserved untouched —
 * only the exact null shapes the flagger targets receive derived labels —
 * and a derived suspect flag never fabricates an end reason: recorded
 * outcome/end_reason columns stay the source of truth, and the effective
 * flag travels as inspectable provenance alongside them. Purely row-local,
 * so report ordering can never change a label.
 */
export function deriveEffectiveGauntletEvidence(
  row: LegacyEvidenceProvenance,
): EffectiveEvidenceProvenance {
  let qualityFlags = row.qualityFlags;
  if (qualityFlags === null && row.scheduleVersion === null) {
    qualityFlags = 'legacy_pilot';
  }
  if (
    qualityFlags === 'legacy_pilot' &&
    row.outcome === 'win' &&
    row.durationMs !== null &&
    row.durationMs >= SUSPECT_ENGINE_CLOCK_MIN_MS
  ) {
    qualityFlags = 'legacy_pilot,suspect_engine_clock';
  }
  let evidenceClass = row.evidenceClass;
  if (evidenceClass === null && row.experimentKey === null) {
    evidenceClass = 'historical_pilot';
  }
  return { evidenceClass, qualityFlags };
}
