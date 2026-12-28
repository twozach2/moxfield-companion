---
name: Bug report
about: Something in the companion behaves incorrectly or crashes
labels:
  - type:bug
title: ''
---

## What happened

A clear description of the incorrect behavior.

## How to reproduce

Steps starting from a fresh clone or a synthetic fixture, e.g.:

```bash
pnpm install
pnpm build
node apps/cli/dist/index.js import --manifest fixtures/synthetic/manifest.json
node apps/cli/dist/index.js deck show --id <deck-id>
```

## Expected behavior

What should have happened instead.

## Actual output

Command output, ideally with `--json` for machine-readable reports. Include the
CLI exit code (0 success / 2 invalid input or not found / 3 incomplete data /
4 provider blocked / 5 internal failure).

## Environment

- OS:
- Node version (`node --version`):
- pnpm version (`pnpm --version`):

## Notes

- Never attach real deck lists, `.env` contents, or `data/` payloads; use
  `fixtures/synthetic` to reproduce whenever possible.
- If a PLAN.md §16.2 regression case applies, reference its ID (D01…A06).
