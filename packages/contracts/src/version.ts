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
export const LIBRARY_EXPORT_KIND = 'moxfield-companion/library';
/** Version of the audit engine's observable behavior (PLAN.md §10.2). */
export const AUDIT_ENGINE_VERSION = '1';
