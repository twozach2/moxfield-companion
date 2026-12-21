# Moxfield Companion — Desktop Application

## Product specification and implementation plan

**Status:** Proposed. Roadmap only — no shell, API, or frontend code yet.
**Date:** December 21, 2026
**Primary objective:** Turn the local-first CLI into a native desktop application
with visualizations and deck statistics, without rewriting the backend or
weakening its safety gates.

**Decision:** Tauri 2 shell + Node.js sidecar running the existing TypeScript
backend (`apps/api`, Fastify) + React/Vite frontend in the webview. The CLI
remains the administrative interface. See
[ADR-0011](docs/adr/0011-desktop-shell-tauri-node-sidecar.md).

---

## 1. What "desktop" means here

- A native window (macOS first, then Windows/Linux), app icon, menu bar,
  and OS-integrated storage — not a browser tab opened by hand.
- The backend is a local Node process bound to `127.0.0.1` only. The
  webview talks to it over loopback HTTP. No remote hosting, no accounts,
  no cloud sync in this roadmap.
- First run: pick / create a data directory, import a manifest, see the
  library. All other data (catalog, rulesets, gauntlet packs) stays
  file-based and migratable.
- Upstream remains read-only and gated exactly as in `PLAN.md` / ADR-0003.
  The desktop shell grants no new network access and no Moxfield writes.

## 2. Non-goals (this roadmap)

- No Electron rewrite, no Rust port of the backend, no microservices.
- No bundling of Forge / Java in the installer (gauntlet stays an
  opt-in local-compute feature behind `GAUNTLET_ENABLED` + `FORGE_HOME`).
- No prices, inventory allocation, or purchase automation (no authorized
  price source; see PLAN.md §20).
- No multi-user, remote access, or auto-sync on a timer. Sync stays an
  explicit, gated action.
- No card-image hotlinking without a catalog decision (see §6, D5).

## 3. Architecture

```mermaid
flowchart TD
    SHELL[Tauri 2 shell — window, tray, single-instance, lifecycle]
    WEB[apps/web — React + Vite]
    API[apps/api — Fastify sidecar, 127.0.0.1:PORT=0]
    SVC[service layer — extracted from CLI commands]
    ANA[packages/analysis — pure: audit, diff, compare, stats]
    STO[packages/storage — SQLite WAL, Drizzle]
    CLI[apps/cli — admin only: import, sync, catalog, doctor]
    DB[(app-data dir: companion.sqlite, rulesets, exports)]

    SHELL -->|spawns / supervises| API
    SHELL -->|loads| WEB
    WEB -->|loopback HTTP /api/v1| API
    CLI --> SVC
    API --> SVC
    SVC --> ANA
    SVC --> STO
    STO --> DB
    API --> DB
```

Invariants carried over from `AGENTS.md` / PLAN.md §3.2:

- `packages/domain` and `packages/analysis` stay pure — no I/O, HTTP, or
  database code. Transports (CLI, API, desktop shell) call services,
  never each other.
- Determinism: `compareStrings`, no timestamps/prices in content hashes.
- Unresolved cards stay unresolved (`oracleId = null`), counted, never
  treated as verified-legal.
- Fail closed: `MOXFIELD_ENABLED`, `SCRYFALL_ENABLED`, `MCP_ENABLED`
  gates unchanged; the shell cannot enable a provider.
- `--json` / exit-code contracts of the CLI are untouched.

## 4. Shell decision

| Option                                          | Verdict                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Tauri 2 + Node sidecar**                      | **Chosen.** Thin Rust shell, small bundle, webview UI, backend stays TypeScript. Sidecar support is a documented Tauri 2 feature (`externalBin`).                              |
| Electron                                        | Rejected for now: larger bundle, and `better-sqlite3` needs Electron-ABI rebuilds unless the sidecar approach is used anyway — at which point Electron buys little over Tauri. |
| Pure web app (`pnpm companion serve` + browser) | Kept as the dev/debug surface and fallback; the desktop shell wraps exactly this.                                                                                              |

Sidecar packaging has one open spike question (D0): ship a bundled Node
runtime + compiled `dist/` (simple, ~50 MB, no compiler) vs. a single
`pkg`-built binary (smaller, but `pkg` support for Node 26 / native
modules is unproven). `better-sqlite3` 13 moves to N-API, which would
remove ABI rebuilds for either approach — evaluate an upgrade in D0/D2.

## 5. The path problem (do first, not last)

Today `loadConfig()` defaults to cwd-relative paths: `data/companion.sqlite`,
`exports`, `rulesets` (`apps/cli/src/config.ts:246-257`), and
`dotenv.config()` reads `./.env`. A packaged app has no stable cwd.

- Introduce a data-dir resolution: Tauri passes the OS app-data dir
  (macOS `~/Library/Application Support/moxfield-companion/`, etc.) via
  env (`COMPANION_DATA_DIR`) or `--db` / `--data-dir`; dev keeps cwd
  defaults. `DATABASE_PATH`, `EXPORT_DIR`, `RULESETS_DIR` still override.
- Settings (theme, last ruleset, window state) go to a JSON settings file
  in the app-data dir, not `.env`. Provider secrets stay out of the app.
- Existing `data/` databases must migrate by copy/import, never by
  rewriting in place. Prove with a fixture DB in D4 tests.

## 6. Phases

Estimates are focused developer hours, solo, on the current tree. They
assume the uncommitted gauntlet work (ADR-0009/0010, `gauntletCompare`)
is landed or set aside first — it is pure analysis and directly reusable.

### D0 — Decision spike (gate)

Prove the riskiest packaging assumption before writing UI.

- Tauri 2 skeleton: window loads a Vite page; Rust spawns a Node sidecar;
  sidecar serves `GET /healthz`; shell kills it on quit; single-instance.
- Sidecar loads `better-sqlite3` and opens a temp SQLite DB.
- Decide bundled-Node vs `pkg`; record in ADR-0011 addendum.
- **Exit:** `pnpm desktop:dev` shows a window with live `healthz` from the
  sidecar; clean shutdown leaves no orphan process. **~6–10 h.**

### D1 — Service layer + stats engine

The API and CLI must share code, not copy it.

- Extract audit assembly (`apps/cli/src/commands/audit.ts:69`), deck
  detail/diff, and combo assembly into a shared service layer
  (candidate: `packages/services`). CLI becomes a thin caller again.
- New pure stats engine in `packages/analysis`: mana curve, color pie +
  color identity, type breakdown, land count, average CMC, commander /
  partner summary, Game Changer / fast-mana counts, unresolved counts,
  collection overlap / staples. Version the classification (PLAN MF-012).
- **Exit:** stats unit tests on synthetic fixtures; CLI `--json` output
  unchanged. **~16–28 h.**

### D2 — Fastify API + `companion serve`

- `apps/api`: `GET /healthz`, `/readyz`; `GET /api/v1/library`,
  `/decks` (cursor pagination, deterministic order), `/decks/:id`,
  `/decks/:id/revisions`, `/decks/:id/audit?ruleset=`, `/decks/:id/stats`,
  `/decks/:id/combos`, `POST /api/v1/compare`; reverse index
  `GET /api/v1/cards/:oracleId/decks`. Zod-validated, `AppError` →
  HTTP mapping, request size limits, loopback bind fail-closed.
- `companion serve` runs the same API standalone (dev/debug + fallback).
- **Exit:** Fastify `inject()` contract tests for every route; no route
  touches the network or writes upstream. **~12–20 h.**

### D3 — Web MVP: library + deck detail

- `apps/web` React + Vite + a charting library (decide in D3: hand-rolled
  SVG vs. a small chart lib — prefer no chart lib until a second chart
  type justifies it).
- Library view: search, format/status/bracket filters, freshness and
  unresolved counts, coverage warnings.
- Deck detail: board list (printing-aware), mana curve, color pie, type
  breakdown, audit panel, revision history + diff, combos. Incomplete
  data shown prominently; no fake benchmark graphics.
- **Exit:** import via CLI, then browse 40-deck library in the browser
  build; Playwright smoke test on synthetic fixtures. **~20–35 h.**

### D4 — Desktop shell integration

- Wire D0 skeleton to the real API + web build; sidecar lifecycle
  (free-port negotiation, readiness handshake, log capture, restart on
  crash, single-instance).
- App-data-dir migration (§5), first-run wizard (choose data dir →
  import manifest → doctor status), native menu / quit handling.
- **Exit:** built `.app` (macOS) opens, imports the synthetic manifest,
  and renders the library — with no terminal and no repo checkout.
  Existing `data/companion.sqlite` migrates by copy. **~16–24 h.**

### D5 — Compare, collection, gauntlet progress

- Side-by-side deck compare (evidence, not prose), collection stats
  (staples, overlap, bracket distribution), gauntlet progress/results
  view reading the existing experiment ledger / `report.json` — read-only,
  watchdog/failure counts visible, never silently dropped.
- Card images decision: extend catalog import with `image_uris`
  (migration + re-import) vs. Scryfall hotlink. Prefer stored URIs.
- **Exit:** compare + collection views tested on fixtures; gauntlet
  view reproduces the current `report.md` numbers from the ledger.
  **~16–28 h.**

### D6 — Distribution

- macOS code signing + notarization (requires Apple Developer ID),
  Windows/Linux installers, auto-update channel (Tauri updater, signed
  artifacts), backup/restore of the app-data dir, crash reporting
  (local log only, no telemetry by default).
- **Exit:** clean-machine install → update → uninstall leaves no data
  loss; migration from a dev `data/` DB verified. **~16–30 h.**
- Signing certificates and store accounts are external gates, not code.

**Total desktop MVP (D0–D4): ~70–117 h. With D5–D6: ~102–175 h.**

## 7. Risks

| Risk                                                     | Mitigation                                                                                               |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Sidecar binary won't package `better-sqlite3` on Node 26 | D0 spike gate; fallback to bundled Node runtime + prebuilt `.node`; evaluate `better-sqlite3` 13 (N-API) |
| Port collision / orphan sidecars                         | `PORT=0` negotiation + readiness handshake; shell owns kill; single-instance lock                        |
| Cwd-relative paths break packaged build                  | §5 data-dir resolution in D4, tested against a real `.app`                                               |
| Gauntlet work in flight destabilizes analysis            | Land/set aside ADR-0009/0010 work before D1; `gauntletCompare` is already pure                           |
| Scope creep into deck editing                            | Read-only upstream is a hard invariant; editing stays a link to Moxfield                                 |
| Unreviewed rulesets presented as verified                | Draft rulesets keep `--allow-draft` semantics; UI shows draft status on every audit                      |

## 8. Open decisions

1. Charting: hand-rolled SVG vs. library (decide at D3 start).
2. Card images: catalog-stored `image_uris` vs. hotlink (decide at D5).
3. macOS-first release, then Windows/Linux in D6 — or all three from
   D4? Default: macOS only until D6; CI matrix added then.
4. Auto-update on day one, or manual releases first? Default: manual
   until D6 signing is proven.
5. Settings UI scope: theme + ruleset + data dir only; no provider
   credential management in the GUI (kept in env, gated).

## 9. What stays CLI-only

Import, `catalog import`, `sync`, `db migrate`, `doctor --live`,
`gauntlet benchmark` (Forge/JVM), `export`. The desktop app reads the
results; it does not gain new write paths. A first-run wizard may
_invoke_ the same import service, but sync/catalog remain explicit
admin actions.
