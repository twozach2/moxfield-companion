# ADR-0012: Deliberate no-observability policy (no telemetry, tracing, or analytics)

**Status:** Accepted
**Date:** December 28, 2026
**Related:** docs/access-policy.md, PLAN.md §2, ADR-0003 (approval
gates), ADR-0005 (rate policy)

## Context

The companion is local-first and deliberately read-only over the
network: default configuration keeps every provider disabled
(`MOXFIELD_ENABLED=false`, `SCRYFALL_ENABLED=false`,
`MCP_ENABLED=false`) and the config loader fails closed otherwise.
docs/access-policy.md enumerates the only permitted network egress
(ruleset/catalog refresh via reviewed datasets, the Spellbook gate,
and gated Moxfield sync).

Agent-readiness auditing asked whether the repository implements the
common observability stack: distributed tracing, metrics collection,
error tracking, product analytics, alerting, health checks, DAST
scanning, and an error-to-insight pipeline. Bolting any of these on
would require shipping a telemetry emitter, a telemetry destination,
and network egress that no user ever opted into — directly against the
product's own access policy. Pretending otherwise with stub
instrumentation that writes nowhere would be dishonest engineering.

## Decision

**The companion ships no telemetry, tracing, metrics, analytics, or
error-tracking instrumentation of any kind.** This is a policy, not a
gap:

- **No telemetry emitter exists.** No SDK, no beacon, no usage ping.
  The only diagnostics output is local stderr (`io.ts` `diagnostic()`).
- **Observability means local diagnostics.** `companion doctor`
  verifies local state (database, catalog, ruleset digests, gauntlet
  config) and exits non-zero on problems; that is the health check for
  a single-binary local tool, and it runs offline by default.
- **Errors are structured, not reported.** Every failure surfaces as an
  `AppError` with a stable exit code (0/2/3/4/5) and a machine-readable
  `--json` report on stdout; triage is by reading the report, not by
  shipping it anywhere.
- **No service to monitor.** There is no deployment, no uptime SLO, and
  therefore no alerting or deployment-observability surface; releases
  are tagged artifacts (ADR-0011 notes the eventual desktop updater
  channel, which remains a distribution concern, not telemetry).
- **DAST and product analytics are out of scope.** There is no web
  surface yet; when ADR-0011's `apps/api` loopback exists, its security
  posture will be reviewed then, still without analytics.

Security review instead runs as static analysis in CI: CodeQL with the
security-extended query set scans every push and weekly (that is the
automated-security-review signal), and secret scanning with push
protection is enabled at the repository level.

## Alternatives considered

- **Opt-in telemetry.** Even opt-in would add egress code to a tool
  whose entire value proposition is that it never phones home; the
  marginal insight is not worth weakening the access policy's
  guarantee. Rejected.
- **Stub instrumentation writing to local files.** Writes code and
  maintenance cost for output nobody consumes. Rejected.

## Consequences

- `io.ts` remains the single diagnostics seam; stderr is its only
  transport. Any future structured logging must reuse it and must not
  add destinations.
- Observability-signal audits of this repository will record
  `n/a — deliberate` rather than missing; this ADR is the citation.
- If the desktop shell (ADR-0011) or a hosted component ever ships,
  revisiting this ADR is required before any network-emitting code is
  added.
