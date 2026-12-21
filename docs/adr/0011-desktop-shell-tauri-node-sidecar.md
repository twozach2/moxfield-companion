# ADR-0011: Desktop shell — Tauri 2 with a Node.js sidecar

**Status:** Proposed (roadmap phase D0 spike pending)
**Date:** December 21, 2026
**Related:** PLAN.md §3.1, §13.2, §13.4, §17 (M6); ADR-0008 (pinned
Forge); DESKTOP-PLAN.md

## Context

The companion is a local-first, read-only CLI (Commander.js) over a
TypeScript backend: pure `packages/domain` / `packages/analysis`, Drizzle

- `better-sqlite3` storage, a `packages/sync` read model. The user wants
  a desktop application with visualizations and deck statistics.

PLAN.md §3.1 already chose Fastify for HTTP and React + Vite for an
optional dashboard, and §13.2/§13.4 sketched a loopback `/api/v1` and an
MVP dashboard. No HTTP or frontend code exists yet.

The desktop shell must not rewrite the backend, must not add network
access or upstream writes, and must survive packaging: today
`loadConfig()` defaults to cwd-relative paths (`data/companion.sqlite`,
`exports`, `rulesets`) and reads `./.env`.

## Decision

- **Shell:** Tauri 2 (Rust) — window, single-instance, lifecycle, and
  updater only. No business logic in Rust.
- **Backend:** Node.js sidecar running a new `apps/api` (Fastify) over
  the existing TypeScript packages. Sidecar binds `127.0.0.1` with a
  negotiated free port (`PORT=0`) and a readiness handshake; the shell
  owns spawn/kill and log capture.
- **Frontend:** `apps/web`, React + Vite, loaded by the shell; talks
  only to the loopback API.
- **CLI retained** as the admin surface for import, catalog import,
  sync, `db migrate`, `doctor --live`, and `gauntlet benchmark`.
- **Data dir:** the shell passes the OS app-data directory into the
  sidecar; cwd-relative defaults remain for dev/CLI use.
- **Packaging form** (bundled Node runtime + compiled `dist/` vs.
  `pkg` single binary) is decided by the D0 spike, not here.

## Alternatives considered

- **Electron.** Larger bundle and a second runtime to secure. Its main
  advantage — a Node main process — is moot if the backend runs as a
  sidecar, which Electron would still need for `better-sqlite3` ABI
  reasons unless Electron-rebuilt native modules are accepted.
- **Rust backend port.** Rejected: discards the pure analysis, storage,
  and provider layers and their test suites for no user-visible gain.
- **Pure web app only.** Still the dev/debug surface (`companion serve`),
  but does not satisfy the installable-desktop requirement.
- **Embedding the backend in the webview process.** Rejected: native
  modules and a shared event loop make lifecycle, crashes, and the
  loopback security boundary worse.

## Consequences

- The backend gains exactly one new transport (`apps/api`); services
  must first be extracted from CLI commands (DESKTOP-PLAN D1) so CLI
  and API share code.
- `better-sqlite3` native-module packaging becomes a release gate
  (D0 spike; evaluate `better-sqlite3` 13, which moves to N-API).
- Forge/Java stays external and opt-in; the installer does not bundle
  the engine.
- All existing fail-closed gates and read-only-upstream invariants
  carry over unchanged — the shell enables no provider.
- Distribution needs code signing/notarization and an updater channel
  (D6); these are external account/certificate gates.
