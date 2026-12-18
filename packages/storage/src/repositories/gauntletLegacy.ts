import { sql } from 'drizzle-orm';
import type { DbExecutor } from '../db.js';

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
      AND duration_ms >= 119000
  `);
  db.run(sql`
    UPDATE gauntlet_runs SET evidence_class = 'historical_pilot'
    WHERE evidence_class IS NULL AND experiment_key IS NULL
  `);
}
