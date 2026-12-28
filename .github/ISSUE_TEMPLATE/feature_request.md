---
name: Feature request
about: A capability or milestone item the companion should support
labels:
  - type:feature
title: ''
---

## Problem

What can you not do today? Link the relevant PLAN.md milestone or section if
one exists (e.g. "PLAN.md §17 roadmap").

## Proposed solution

The behavior you want, ideally expressed as a command, contract, or data
change. Note any determinism, layer-purity, or fail-closed-gate implications
(see AGENTS.md hard constraints).

## Alternatives considered

Other approaches you evaluated, including workarounds.

## Scope check

- Does this touch network access or provider gates? (If yes, cite
  docs/access-policy.md and PLAN.md §2.)
- Does it change canonicalization/hashing? (If yes, NORMALIZATION_VERSION and
  an ADR are required.)
