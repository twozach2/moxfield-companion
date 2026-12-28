## Summary

What does this change do, and why? Link the issue or PLAN.md section.

## What changed

- Packages/apps touched:
- Contracts/schemas affected (if any):
- Migrations added (if any; commit the generated SQL, never hand-edit it):

## Testing done

- [ ] `pnpm lint`
- [ ] `pnpm format:check`
- [ ] `pnpm build` (also the typecheck)
- [ ] `pnpm test:coverage` (coverage thresholds pass)
- [ ] New behavior has a test that fails without it; deterministic (no sleeps,
      no ordering assumptions)
- [ ] PLAN.md §16.2 regression cases referenced by ID (D01…A06) when relevant

## Agent constraints checklist (AGENTS.md)

- [ ] No network access in library code or tests; provider flags stay `false`
      in default config
- [ ] No `.env`, `data/`, `exports/`, raw provider payloads, or real deck
      lists committed
- [ ] Layer purity respected (`domain`/`analysis` stay pure; transport calls
      services, never other transports)
- [ ] Determinism preserved (code-unit `compareStrings`; timestamps/prices
      never enter content hashes)
- [ ] Unresolved cards keep `oracleId = null` and are counted, never dropped
      or treated as verified-legal

## Exit-code / report contract

If CLI behavior changed, confirm `--json` output and exit codes
(0/2/3/4/5) still follow PLAN.md §13.1.
