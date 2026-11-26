# Tasks: Cover Memory sync

Spec: `docs/build/household-memory-sync/spec.md` (wins on conflict). PR-A branch `fix/cover-memory-sync`, PR-B branch `feat/chat-memory-compare`, both from `origin/main`. Zero paid provider calls in every task.

Format: `- [ ] <id> <outcome> | files | model | depends | verify`

- [x] M0 build docs | docs/build/household-memory-sync | main | - | files exist, `git diff --check`
- [x] E1 failing evals for PR-A (G1, G2, G3, G5, ages) | 6 test files | crew-evals (Sonnet) | M0 | new cases fail, old pass
- [x] B1 digest-match + compose (G1, G2 render) | digest-match.js, compose.js, index.js | crew-builder (Sonnet) | E1 | spec B1 EVALS
- [x] B2 retrieval state, provenance, age bands (G2 data) | digest-retrieval.js, household-memory-service.js, memory-document-repository.js | crew-builder (Sonnet) | E1 | spec B2 EVALS
- [x] B3 stale contact fallback + stub contacts (G3) | insurer-contacts.js, fss-stub.mjs | crew-builder (Sonnet) | B1, B2 | spec B3 EVALS
- [x] B4 read-only local render script (G5) | render-cover-memory.mjs, chat-and-memory.md | crew-builder (Sonnet) | B1, B2 | spec B4 EVALS
- [x] D1 docs | LATEST.md, tasks.md, household-memory/progress.md | crew-grunt (Haiku) | B1-B4 | `git diff --check`
- [ ] R1 review PR-A | - | crew-reviewer (Opus) | D1 | 0 FIX-FIRST
- [ ] S1 ship PR-A | - | main | R1 | merged on green verify + pr-quality
- [ ] E2 evals for PR-B (compare) | select-compare test, chat-memory-first test | crew-evals (Sonnet) | M0 | new cases fail
- [ ] T0 merge-tree tripwire | - | main | S1 | no conflict
- [ ] B5 compare intent (G6) | select.js, chat-v1-service.js | crew-builder (Sonnet) | T0, E2 | spec B5 EVALS
- [ ] R2 review PR-B | - | crew-reviewer (Opus) | B5 | 0 FIX-FIRST
- [ ] S2 ship PR-B | - | main | R2 | merged on green verify + pr-quality
