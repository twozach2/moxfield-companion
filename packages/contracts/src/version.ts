/** Shared schema and engine version constants. */
export const APP_VERSION = '0.1.0';
export const MANIFEST_SCHEMA_VERSION = 1;
export const EXPORT_SCHEMA_VERSION = 1;
export const REPORT_SCHEMA_VERSION = 1;
/**
 * Version of the `gauntlet evidence` report's observable wire format,
 * bumped deliberately (1 → 2) when the report gained its coverage and
 * provenance sections: strict consumers of the previous output cannot
 * parse the added fields, and only this report's shape changed, so the
 * shared REPORT_SCHEMA_VERSION and every unrelated report stay at 1.
 */
export const GAUNTLET_EVIDENCE_REPORT_VERSION = 2;
/**
 * Version of the `gauntlet status` detail report's observable wire
 * format, bumped deliberately (1 → 2) when the report gained its
 * verified planned-versus-natural coverage block and its `scenarios`
 * field became the verified registered scenario count (null when the
 * plan cannot be verified): strict consumers of the previous output
 * cannot parse the added coverage field, and only this report's shape
 * changed, so the shared REPORT_SCHEMA_VERSION and every unrelated
 * report stay at 1.
 */
export const GAUNTLET_STATUS_REPORT_VERSION = 2;
/**
 * Version of the `gauntlet standings` report's observable wire format,
 * bumped deliberately (1 → 2) when standing rows gained their full
 * producing-cohort provenance fields and the explicit
 * `provenancePerspective` label: strict consumers of the previous output
 * cannot parse the added fields, and only this report's shape changed,
 * so the shared REPORT_SCHEMA_VERSION and every unrelated report stay
 * at 1.
 */
export const GAUNTLET_STANDINGS_REPORT_VERSION = 2;
/**
 * Version of the `gauntlet readiness` report's observable wire format.
 * New report; strict consumers parse it from version 1.
 */
export const GAUNTLET_READINESS_REPORT_VERSION = 1;
/**
 * Version of the local readiness review-artifact contract (the artifact's
 * own `schemaVersion` field, independent of the report wire format).
 */
export const GAUNTLET_READINESS_REVIEW_SCHEMA_VERSION = 1;
/**
 * Version of the pilot combo classification taxonomy that readiness binds
 * reviews against and the deterministic feature-ID classifier stamps on its
 * output. `pilot-taxonomy-draft-v1` was the pre-code draft
 * (docs/gauntlet-pilot-taxonomy.md); the implemented multilabel
 * feature-ID → label table (VAL-QUAL-013) is a new mapping table, so the
 * version deliberately moved to `pilot-taxonomy-classifier-v2`: reviews
 * recorded under the draft are stale rather than silently reused, exactly
 * as the taxonomy's versioning rule requires when the mapping table
 * changes.
 */
export const GAUNTLET_PILOT_TAXONOMY_VERSION = 'pilot-taxonomy-classifier-v2';
/**
 * Version of the `gauntlet proposals` report's observable wire format.
 * New report; strict consumers parse it from version 1.
 */
export const GAUNTLET_BINDING_PROPOSAL_REPORT_VERSION = 1;
/**
 * Version of the binding-proposal record contract (the record's own
 * `schemaVersion` field, independent of the report wire format).
 */
export const GAUNTLET_BINDING_PROPOSAL_SCHEMA_VERSION = 1;
/**
 * Version of the reviewed role allowlist table inside the binding family.
 * Adding or re-reviewing a role entry bumps it; generated proposals record
 * the version they were generated under.
 */
export const GAUNTLET_BINDING_FAMILY_ALLOWLIST_VERSION = 1;
export const LIBRARY_EXPORT_KIND = 'moxfield-companion/library';
/** Version of the audit engine's observable behavior (PLAN.md §10.2). */
export const AUDIT_ENGINE_VERSION = '1';
