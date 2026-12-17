# provider-sanitized fixtures

Sanitized captures from live providers (Moxfield, Scryfall, Commander
Spellbook) will live here once provider access is approved and implemented
(M2/M3). Rules from PLAN.md §2.5 and §16.1:

- Only sanitized fixture shapes are committed — never headers, cookies,
  tokens, or raw private payloads.
- Every fixture must be safe to publish in the (private) repository.
- CI runs exclusively on these fixtures and on `fixtures/synthetic`; live
  smoke tests are manual, opt-in, and excluded from PR checks.
