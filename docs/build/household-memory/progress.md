# Progress: Household Cover Memory
2026-11-26 M0 ADR 0041 + build docs written
2026-11-26 M1 evals M2/M3/M4 written (837012c); M2 + M3 builders dispatched in hcm-m2 / hcm-m3
2026-11-26 M3 merged into feat/household-cover-memory 19384f8 evals 8/8
2026-11-26 M2 merged into feat/household-cover-memory a84a2dd evals 8/8 (builder stalled on dead local PG; evals run by main thread after PG restart)
2026-11-26 F1 built feat/cover-memory-page 8930c28 evals 8/8 (main thread re-ran vitest 52/52 + tsc); R2 Opus review dispatched
2026-11-26 R2 FIX-FIRST: inline UIN -> 502, ^id anchors break citations, weak 404/503 asserts; fix builder dispatched. Follow-up (not in PR-F): byte cap while reading text bodies in BFF send (shared with memory-document).
2026-11-26 F1 fix b836eb4 (servableMarkdown: inline UIN + ^anchors), vitest 64/64 re-run by main; PR-F CoverSaath-Frontend#127 opened, CI watching
2026-11-26 PR-F CoverSaath-Frontend#127 merged 727a46c (CI green; e2e t8-shell E9 flaked once on /home, passed on rerun)
2026-11-26 M4 merged 1de4bd6 (builder 9a666a3 + period/TPA fix a841548); main re-ran 76/76 PG + 29/29 after fix; data-purposes unchanged (owner decision); verify.sh hung locally on intake-repositories (unrelated, passes alone) -> CI decides
2026-11-26 M5 docs 27e4225 (runbook section + LATEST row); R1 Opus review dispatched
2026-11-26 R1 FIX-FIRST (TPA/period labelled owner-confirmed, declaration kinds, reason-b false alarms, ADR data-purposes conflict) -> fix c337afd; ADR/spec corrected (registry is per column, nothing to register). verify.sh chat-quality FAIL identical on origin/main 5cfec05 = pre-existing (other session's chat work). Follow-ups: stale-cache fallback in insurer-contacts, spaced digit masking (also on main, F3).
2026-11-26 S1: PR-B #273 opened (npm run check 3817 pass/1 load-flake passes alone; gitleaks clean)
2026-11-26 S1: PR-B #273 merged 3b5dbae on green CI
2026-11-26 B2b erasure plumbing 5a0815a (decl/pay/due/member ids; 227/227 PG)
2026-11-26 B2a memory-first chat 6ae227c behind CHAT_MEMORY_FIRST_ENABLED (main re-ran 319/319 importing tests)
2026-11-26 R3 FIX-FIRST: memory ran before personal-data/medical/schedule declines, intents too broad (period/grace), router skipped on empty memory, long contact ids over trace cap, memory sources all own_pdf, missing model-input/cross-household/cap tests -> fix 3152fc0 (506/506). Accepted deviations: no memory_served meta field (contract), no person-record erasure (health lines never reach chat).
2026-11-27 follow-ups closed on fix/cover-memory-sync: stale-cache fallback in insurer-contacts (B3); member ages shown as age bands (B2).
