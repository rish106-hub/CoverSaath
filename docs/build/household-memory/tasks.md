# Tasks: Household Cover Memory

Spec: `docs/build/household-memory/spec.md` (wins on conflict). Branch `feat/household-cover-memory` from `main`. Zero paid provider calls in every task.

Format: `- [ ] T<n> <outcome> | module | files | model | depends | verify [sec]`

- [x] M0 ADR 0041 and build docs | docs | 4 | main | - | files exist, `git diff --check`
- [x] M1 evals for M2, M3, M4 (F1 later) from spec only | docs/build | 4 | crew-evals (Sonnet) | M0 | 3-8 runnable checks each
- [x] M2 pure composer: contract, compose, consistency (a-d), differences, benefits lexicon | features/household-memory | 6 + 2 tests | crew-builder (Sonnet) | M1 | evals/M2.md
- [x] M3 insurer contacts fetch + cache, exported insurerOf, countByInsurer | integrations, services | 5 + 1 test | crew-builder (Sonnet) | M1 | evals/M3.md
- [ ] M4 household memory service, route, wiring, data purpose | services, routes | 6 + 1 test | crew-builder (Sonnet) | M2, M3 | evals/M4.md [sec]
- [ ] M5 runbook, LATEST, env docs | docs | 3 | crew-grunt (Haiku) | M4 | `git diff --check`
- [ ] R1 review PR-B | - | - | crew-reviewer (Opus) | M5 | SHIP, 0 red
- [ ] S1 ship PR-B | - | - | main | R1 | PR merged on green verify
- [ ] F1 frontend BFF + page + mock + tests | CoverSaath-Frontend | ~10 | crew-builder (Sonnet) | M2 contract | evals/F1.md
- [ ] R2/S2 review + ship PR-F | - | - | Opus reviewer, main | F1 | PR merged on green CI
- [ ] B2 chat memory-first + erasure plumbing (PR-B2) | chat, erasure | 6 | crew-builder (Sonnet) | S1 | evals/B2.md [sec]
