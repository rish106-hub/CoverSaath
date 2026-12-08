# Changelog

Every merged pull request across the three CoverSaath repositories, newest first, grouped by merge date (UTC).
Backend = `CoverSaath`, Frontend = [`CoverSaath-Frontend`](https://github.com/rish106-hub/CoverSaath-Frontend), FSS = [`insurance-data-api`](https://github.com/rish106-hub/insurance-data-api).
A dated summary is in [README section 8](README.md#8-changelog). Regenerate with `gh pr list --state merged` per repository.

## Daily record: 2026-12-08

### Summary

- **Production:** backend `afddf27` ([#626](https://github.com/rish106-hub/CoverSaath/pull/626), deployed 2026-12-08 10:04 UTC after a fresh S3 backup; rollback `coversaath-api:pre-2026-12-08b`, which is `86cd659`). No migration (still 001 to 086). `/ready` ok, `smoke.sh` passed, gate `knowvia-privacy-evidence-v14` live.
- **Privacy, F3 ([#581](https://github.com/rish106-hub/CoverSaath/issues/581)), live:**
  - [#625](https://github.com/rish106-hub/CoverSaath/pull/625) (T1) only tightens the insurer-wording window filter. The removed line is replaced by a superset, so nothing the old filter blocked is shown. Results: 0 regressions on 1,064 + 111 + 135 + 155 attack rows, 0 flips on 66,409 pack units, G3 replay 0 of 210 changed. An earlier joint-role loosening was dropped after a review found 422 ranked-mode leaks.
  - [#626](https://github.com/rish106-hub/CoverSaath/pull/626) (T2) brings household gate v14 and T2c:
    - Masking: reference ids, role-noun and honorific names (cut before any label word), and an Aadhaar, phone or ABHA step-aside.
    - T2c: one token scope per chat turn, and a release check that fails the model answer closed (`placeholder_unresolved`) when a gate token is left after rehydrate.
    - Two adversarial review rounds took label-swallow leaks from 336 of 612 to 0 and raw tokens shown on the service path from 6 to 0. Golden corpus 340/340. Pack lines flagged by the release check: 0 of 84,009. PG 4,244 tests, 0 fail.
- **Retrieval, live:** [#623](https://github.com/rish106-hub/CoverSaath/pull/623) ([#580](https://github.com/rish106-hub/CoverSaath/issues/580)) keeps a question's own wait-list row with its wait lead. The lead closes on a new wait lead or a sibling clause, and reopens on "List of specific diseases". This reopen fires in 11 packs from 9 insurers. Gold line in context 6/12/5 to 7/11/5; G3 0 of 210 changed; H1 0 of 88.
- **Tests:** [#624](https://github.com/rish106-hub/CoverSaath/pull/624) adds service-path rows for the card limit class ([#570](https://github.com/rish106-hub/CoverSaath/issues/570), closed).
- **Behaviour to watch:**
  - A model reply that names a third party from the user's own document now falls back to the code answer.
  - Memory chunks whose masked text changed re-embed on their next sync (small paid embedding call).
  - The live fail-closed rate is unmeasured until the next paid run.
- **Open:**
  - F3 residuals: OCR-split labels, stored-passage token prefix drop, U+2212 Aadhaar, DOB after a member row, own-document quote (R8).
  - Audit items Q1 to Q6 for legal review ([#581](https://github.com/rish106-hub/CoverSaath/issues/581)).
  - F1 two-column reading order ([#582](https://github.com/rish106-hub/CoverSaath/issues/582)) is blocked on owner decisions.
  - Recall ([#579](https://github.com/rish106-hub/CoverSaath/issues/579)) moved to Backlog.

## Daily record: 2026-12-07

### Summary

- **Production:** backend `86cd659` ([#576](https://github.com/rish106-hub/CoverSaath/pull/576), deployed 2026-12-08; rollback `coversaath-api:pre-2026-12-08a`; before it `9db0b06` [#573](https://github.com/rish106-hub/CoverSaath/pull/573) with `coversaath-api:pre-2026-12-07j`; before it `eb11a0c` [#564](https://github.com/rish106-hub/CoverSaath/pull/564)), migrations 001 to 086 (085 and 086 applied 2026-12-07 with the `4fa2f1c` deploy), FSS `5bfa429` (FSS #55), frontend `f73aec8`. Rollback tags `coversaath-api:pre-2026-12-07g` and `coversaath-api:pre-2026-12-07i`; FSS images `fss-api:pre-pr55-2026-12-07` and `fss-ingest:pre-pr55-2026-12-07`. `CHAT_CLAIM_ROUTE_ENABLED` stays off.
- **Accuracy (G3, 210 rows, scorer v3 strict):** 112 at the G3 close, 122 after dr5, 126/210 after dr6, with 0 wrong verdicts and 0 overclaims. dr6 cost about $0.56 (about Rs 48); about Rs 75 of the Rs 200 owner budget is left.
- **dr6 gain breakdown:** #564 +2, FSS #55 +2, text layer v2 net +1, #553 retry +1 (11 retried, 3 recovered). Model noise: 4 of 72 unchanged rows flipped, net -2. A prediction frozen before the run expected about 132 (floor 120).
- **G3 frozen, H1 decision ([#566](https://github.com/rish106-hub/CoverSaath/issues/566)):** no more fixes that target single G3 rows; G3 stays a regression set (0 wrong verdicts, no drop below 126). A held-out set H1 (50 new phrasings on the G3 products plus 4 products never tuned on, 10 questions each) is committed before any fix. The headline metric becomes the G3-vs-H1 strict gap plus wrong verdicts on both. The next paid run scores G3 and H1 together after an owner go.
- **Diagnosis ([#565](https://github.com/rish106-hub/CoverSaath/issues/565)):** 23 failing model_unknown rows (cataract wait, room rent, co-payment) and 11 rows still failing after the retry. Only general causes will be fixed.
- **dr6 general fixes, live ([#565](https://github.com/rish106-hub/CoverSaath/issues/565)):** [#569](https://github.com/rish106-hub/CoverSaath/pull/569) and [#573](https://github.com/rish106-hub/CoverSaath/pull/573) (R28-1, R28-1b) make code own the Yes/No lead on room-rent and co-payment limit questions; a code Yes needs a printed cap with no condition and never comes from a per-variant table page. Offline G3 replay: 4 of 210 rows gain a correct code Yes (E10-q04, E12-q04, E20-q04, E20-q07), the wrong Yes on E17-q04 is blocked, 0 wrong Yes/No; H1 part 1 unchanged. [#571](https://github.com/rish106-hub/CoverSaath/pull/571) and [#572](https://github.com/rish106-hub/CoverSaath/pull/572) (R28-5) make the personal-data decline read Aadhaar and bank-account misspellings, a miss H1 found.
- **H1 built ([#566](https://github.com/rish106-hub/CoverSaath/issues/566)):** part 1 (50 new phrasings) and part 2 (38 rows on 4 unseen products, public FSS wordings) frozen at dd338d4. Offline: 0 wrong verdicts; code answers carry over on 31% of part-1 code rows and 1 of 38 part-2 rows, so G3 tuning did not generalise. Next: schedules for the 4 products, then one paid G3+H1 run on an owner go.
- **Retrieval fixes, live ([#565](https://github.com/rish106-hub/CoverSaath/issues/565)):** [#575](https://github.com/rish106-hub/CoverSaath/pull/575) (R28-2) ranks room-category and "room, boarding and nursing" lines for room-rent questions, with lay words at half weight; [#576](https://github.com/rish106-hub/CoverSaath/pull/576) (R28-3) keeps numbered wait-list rows joined to their wait lead. Right wording line in context for the 23 diagnosis rows: 3/14/6 to 6/12/5 (all/some/none), 0 down; G3 and H1 part 1 replies unchanged. R28-4 (budget window) dropped: one G3 gain against unrelated lines on 3 of 50 held-out questions; 21 of 26 missing quotes are outside the ranked pool, so the next fix is candidate recall.
- **Board:** closed today: #418, #432, #453, #485, #486, #494, #496-#503, #515, #534, #536. Open and active: #513, #565, #566.

### PR and issue record

| PR | Issue | Resolution | How it is built | Result and evidence | Left / constraint |
|---|---|---|---|---|---|
| [#576](https://github.com/rish106-hub/CoverSaath/pull/576) | [#565](https://github.com/rish106-hub/CoverSaath/issues/565) | Numbered wait-list rows joined to their wait lead (R28-3). | insurer-wording packWindows block windows; fail-safe stop at an unlabelled row or one printing its own wait; % kept in the repeated-number key. | Gold in context 5/13/5 to 6/12/5, 0 down; PG 3846 pass. Deployed 2026-12-08 (86cd659). | Candidate recall (#565). |
| [#575](https://github.com/rish106-hub/CoverSaath/pull/575) | [#565](https://github.com/rish106-hub/CoverSaath/issues/565) | Room-rent lay terms: room category, boarding, nursing (R28-2). | insurance-synonyms fold + LAY_TO_POLICY; lay-only terms at half BM25 weight. | Gold in context 3/14/6 to 5/13/5, 0 down. Deployed 2026-12-08. | Co-pay synonym dropped; CTTHLIP18045V031819-q07 open. |
| [#573](https://github.com/rish106-hub/CoverSaath/pull/573) | [#565](https://github.com/rish106-hub/CoverSaath/issues/565) | Code Yes on a limit question when the cited line prints an unconditional cap (R28-1b). | limit-depends.js limitCapYes, fail-closed on condition words; insurer wording marks per-variant table pages. | G3 replay +4 correct code Yes, 0 wrong; PG 1638 pass. Deployed 2026-12-07 (9db0b06). | Card verdict class for limits in [#570](https://github.com/rish106-hub/CoverSaath/issues/570). |
| [#569](https://github.com/rish106-hub/CoverSaath/pull/569) | [#565](https://github.com/rish106-hub/CoverSaath/issues/565) | Model-written Yes/No stripped on non-verdict limit questions (R28-1). | chat-v1-service limitYesNoAsk + verdict-question isLimitYesNoQuestion. | Code-written leads unchanged. Deployed 2026-12-07. | — |
| [#571](https://github.com/rish106-hub/CoverSaath/pull/571), [#572](https://github.com/rish106-hub/CoverSaath/pull/572) | [#565](https://github.com/rish106-hub/CoverSaath/issues/565), [#566](https://github.com/rish106-hub/CoverSaath/issues/566) | Personal-data decline reads misspelt Aadhaar and bank-account words (R28-5). | chat-intent.js closed spelling lists, owner forms, curly apostrophes. | 13 leak inputs declined, 10 must-not inputs answered; H1 and G3 replays unchanged. Deployed 2026-12-07. | — |
| [#564](https://github.com/rish106-hub/CoverSaath/pull/564) | [#513](https://github.com/rish106-hub/CoverSaath/issues/513) | AYUSH cover at 100% of sum insured and the E21 AYUSH row read as Yes (R25). | Chat verdict rules in the model-answer path (PR title: fix(chat)). | Deployed 2026-12-07 as backend `eb11a0c`, rollback tag `coversaath-api:pre-2026-12-07i`. dr6 gain +2 rows. | — |
| [#526](https://github.com/rish106-hub/CoverSaath/pull/526), [#537](https://github.com/rish106-hub/CoverSaath/pull/537), [#538](https://github.com/rish106-hub/CoverSaath/pull/538), [#539](https://github.com/rish106-hub/CoverSaath/pull/539), [#540](https://github.com/rish106-hub/CoverSaath/pull/540), [#541](https://github.com/rish106-hub/CoverSaath/pull/541), [#542](https://github.com/rish106-hub/CoverSaath/pull/542), [#543](https://github.com/rish106-hub/CoverSaath/pull/543), [#546](https://github.com/rish106-hub/CoverSaath/pull/546), [#547](https://github.com/rish106-hub/CoverSaath/pull/547), [#548](https://github.com/rish106-hub/CoverSaath/pull/548), [#549](https://github.com/rish106-hub/CoverSaath/pull/549), [#552](https://github.com/rish106-hub/CoverSaath/pull/552), [#553](https://github.com/rish106-hub/CoverSaath/pull/553) | [#513](https://github.com/rish106-hub/CoverSaath/issues/513) | G3 post-launch chat accuracy fixes: AYUSH umbrella and standard clauses (#526, #543, #552), cosmetic and maternity verdicts (#537), numbered list rows and wrapped add-on titles as wording windows (#538), excluded-unless buy-back wording (#539), waiting-period lead-in kept with its listed conditions (#540, #546), room-rent and co-payment verdict leads (#541), voluntary co-payment reads No when the schedule has none (#542, #549), "In- patient" is not a person name (#547), heading-topic ranking (#548). | One PR per cause, all under `fix(chat)` or `fix(privacy)` in the chat answer path. | Merged 2026-12-07. #553 allows one schema-failure retry and logs each failed attempt: 11 rows retried, 3 recovered in dr6. | Diagnosis of the remaining failing rows is in #565. |
| [#525](https://github.com/rish106-hub/CoverSaath/pull/525), [#527](https://github.com/rish106-hub/CoverSaath/pull/527) | [#500](https://github.com/rish106-hub/CoverSaath/issues/500), [#502](https://github.com/rish106-hub/CoverSaath/issues/502) | Claim-route answer key S1-S12 (#525) and the claim-route engine with answer key v2 (#527). | Engine in `src/features/insurance-rules/`; tests in `tests/`. | Merged 2026-12-07. | Claim route stays off: `CHAT_CLAIM_ROUTE_ENABLED` is not set. |
| [#521](https://github.com/rish106-hub/CoverSaath/pull/521) | [#502](https://github.com/rish106-hub/CoverSaath/issues/502) | Insurer search widened for questions that name both policies (slice 1, D5). | Chat retrieval change. | Merged 2026-12-07. | — |
| [#520](https://github.com/rish106-hub/CoverSaath/pull/520) | [#496](https://github.com/rish106-hub/CoverSaath/issues/496) | Two-holding baseline test through the chat service. | Test only. | Merged 2026-12-07. | — |
| [#528](https://github.com/rish106-hub/CoverSaath/pull/528), [#530](https://github.com/rish106-hub/CoverSaath/pull/530), [#531](https://github.com/rish106-hub/CoverSaath/pull/531), [#533](https://github.com/rish106-hub/CoverSaath/pull/533), [#554](https://github.com/rish106-hub/CoverSaath/pull/554) | [#503](https://github.com/rish106-hub/CoverSaath/issues/503) | Claim-route chat card behind a flag: question matcher (#528), input adapter and card (#530), card behind flag (#531), review round (#533), card reads the owner's stored claim answers (#554, R19). | Chat feature code behind `CHAT_CLAIM_ROUTE_ENABLED`. | Merged 2026-12-07. | Flag stays off in production. |
| [#529](https://github.com/rish106-hub/CoverSaath/pull/529), [#532](https://github.com/rish106-hub/CoverSaath/pull/532), [#535](https://github.com/rish106-hub/CoverSaath/pull/535), [#555](https://github.com/rish106-hub/CoverSaath/pull/555), [#556](https://github.com/rish106-hub/CoverSaath/pull/556), [#557](https://github.com/rish106-hub/CoverSaath/pull/557), [#558](https://github.com/rish106-hub/CoverSaath/pull/558), [#560](https://github.com/rish106-hub/CoverSaath/pull/560) | [#501](https://github.com/rish106-hub/CoverSaath/issues/501) | Cashless answers: cover kind, government scheme and claim primary on holdings (#529), claim questions and answer route (#532), engine input adapter (#535), owner-only exact-scope grant (#555), cashless-answers route (#556), route body checks (#560), tests (#557, #558). | Holdings service and routes; migration 085 `holding_claim_kind` (#529). | Merged 2026-12-07. Migration 085 applied on prod with the `4fa2f1c` deploy. | — |
| [#550](https://github.com/rish106-hub/CoverSaath/pull/550), [#559](https://github.com/rish106-hub/CoverSaath/pull/559), [#563](https://github.com/rish106-hub/CoverSaath/pull/563) | [#534](https://github.com/rish106-hub/CoverSaath/issues/534) | Claim-input fixes: household answers past the list limit and owner cover kind blocks absorb (#550), answers read per holding and fail closed when cut short (#559), parallel claim reads compared in a fixed order in tests (#563). | Claim-input service and tests. | Merged 2026-12-07; #534 closed. | — |
| [#561](https://github.com/rish106-hub/CoverSaath/pull/561), [#562](https://github.com/rish106-hub/CoverSaath/pull/562) | [#453](https://github.com/rish106-hub/CoverSaath/issues/453) | Member age band: from printed age or date of birth (#561), sealed on the holding and copied into empty household fields (#562). | Migration 086 `holding_member_age_band`; sealed column per ADR 0013 rules. | Merged 2026-12-07. Migration 086 applied on prod with the `4fa2f1c` deploy (backup taken, rollback tag `coversaath-api:pre-2026-12-07g`); #453 closed. | — |
| [#544](https://github.com/rish106-hub/CoverSaath/pull/544) | [#536](https://github.com/rish106-hub/CoverSaath/issues/536) | Memory test checks policy-number leaks as 8-digit runs instead of a bare 5678. | Test only. | Merged 2026-12-07; #536 closed. | — |
| [#551](https://github.com/rish106-hub/CoverSaath/pull/551) | [#494](https://github.com/rish106-hub/CoverSaath/issues/494) | Plan updated: launch 7 Dec, RM5 cut, RM7 is the claims-expert engine. | Docs only. | Merged 2026-12-07; #494 closed. | — |
| [#519](https://github.com/rish106-hub/CoverSaath/pull/519) | [#511](https://github.com/rish106-hub/CoverSaath/issues/511) | Smoke and e2e runs close their own synthetic cases. | Ops scripts. | Merged 2026-12-07. | — |
| [#518](https://github.com/rish106-hub/CoverSaath/pull/518) | — | Docs: 2026-12-07 changelog, README status and STATE handoff (G3 close, #517, #516). | Docs only. | Merged 2026-12-07. | — |
| [#545](https://github.com/rish106-hub/CoverSaath/pull/545) | — | Context rules added to AGENTS.md to cut token use. | Docs only. | Merged 2026-12-07. | — |
| [#465](https://github.com/rish106-hub/CoverSaath/pull/465) | — | Dependency bump: npm-minor-patch group, 9 updates. | Dependabot PR. | Merged 2026-12-07. | — |
| [#50](https://github.com/rish106-hub/insurance-data-api/pull/50), [#51](https://github.com/rish106-hub/insurance-data-api/pull/51), [#52](https://github.com/rish106-hub/insurance-data-api/pull/52), [#53](https://github.com/rish106-hub/insurance-data-api/pull/53), [#54](https://github.com/rish106-hub/insurance-data-api/pull/54) | [#513](https://github.com/rish106-hub/CoverSaath/issues/513) | FSS text layer v2: column-aware reference pack with table rows (#50), multi-column pages only (#52, #53), `--uins-file` bucket mode for `docs:extract-text` (#54), prettier fix (#51). | Export and ingestion tooling in `insurance-data-api`. | Merged 2026-12-07. Live for the 21 G3 products. | — |
| [#55](https://github.com/rish106-hub/insurance-data-api/pull/55) | [#513](https://github.com/rish106-hub/CoverSaath/issues/513) | Page-frame tables read as columns. | Extractor change in `insurance-data-api`. | Merged 2026-12-07. Deployed as FSS `5bfa429`, rollback images `fss-api:pre-pr55-2026-12-07` and `fss-ingest:pre-pr55-2026-12-07`; /healthz OK. E17 re-extracted: 36 v2 pages (was 0). dr6 gain +2 rows. | — |
| [#49](https://github.com/rish106-hub/insurance-data-api/pull/49) | — | Context rules added to AGENTS.md to cut token use. | Docs only. | Merged 2026-12-07. | — |
| [#160](https://github.com/rish106-hub/CoverSaath-Frontend/pull/160) | — | Context rules added to AGENTS.md to cut token use. | Docs only. | Merged 2026-12-07. No frontend deploy recorded today. | — |
| [#156](https://github.com/rish106-hub/CoverSaath-Frontend/pull/156) | — | Dev dependency bump: minimatch 11.0.9 to 11.0.10. | Dependabot PR. | Merged 2026-12-07. No frontend deploy recorded today. | — |
| [#517](https://github.com/rish106-hub/CoverSaath/pull/517) | [#418](https://github.com/rish106-hub/CoverSaath/issues/418) | A model "Yes" on a co-payment the wording prints only from an entry age now leads Depends with the age named. | `copayEntryAge()` in `limit-depends.js`, hooked on the model path in `chat-v1-service.js` behind `CHAT_LIMIT_DEPENDS_ENABLED`. It matches across cited lines because PDF columns split the age clause. Eligibility lines and ages under 18 are excluded. | 16 new tests: 3 fire rows through the real service (all failed before the hook), 8 keep rows, 5 unit rows. 405/405 pass across 8 related files. The rule fires on 1 of 21 recorded co-pay rows (E02). Prod probe: no wrong verdict. | The live Yes path was not exercised: the model gave no Yes on the probe. A personal No ("your members are 34 and 32") needs member ages (#453). |
| [#516](https://github.com/rish106-hub/CoverSaath/pull/516) | [#515](https://github.com/rish106-hub/CoverSaath/issues/515) | CI graded further by change type. | A docs-only push to main is graded docs. `hygiene` and `node25-permissions` skip the docs tier. The review bot runs on PR open or ready, for `src/` and `scripts/` only. Dependency review runs on `package*.json` only. The health check runs hourly with a secret gate before `npm ci`. | PR CI was green on all 8 shards. The push run on main was green. | The docs-push path is first exercised by the next docs merge. |
| [#514](https://github.com/rish106-hub/CoverSaath/pull/514) | [#432](https://github.com/rish106-hub/CoverSaath/issues/432) | Prod flag list recorded in `docs/STATE.md` §2. | Flag names and on/off were read on the host with an awk one-liner. No secret value was printed. | 20 flags on, Razorpay live, `MAX_ACTIVE_CASES=1000`. G5 and G9 evidence settled. | — |

## Weekly launch record: 2026-12-01 to 2026-12-03

### Launch assessment

- **Basic production readiness: not yet complete.** The backend and FSS remain live, but chat accuracy, the app setup/chat UI, cross-browser QA, live-payment activation, account recovery, legal review, and the owner's real-PDF run remain open.
- The December 3 production run was 13/20 synthetic questions correct (10 strict passes and 3 grader false-fails). Issue [#400](https://github.com/rish106-hub/CoverSaath/issues/400) is open for Depends labels, source pages, and unanswerable declines.
- December 4: [#414](https://github.com/rish106-hub/CoverSaath/pull/414) merged and deployed; `CHAT_CLAUSE_VERDICT_ENABLED` is on in production. The strict production retest of the same 20 questions passed 18/20 on answer, verdict and source. Open: gr002 (maternity lead) and n036 (ICU page).
- The December 2 production retest remains open as issue [#393](https://github.com/rish106-hub/CoverSaath/issues/393). Room-rent spellings and admission focus were fixed through [#398](https://github.com/rish106-hub/CoverSaath/pull/398) and [#399](https://github.com/rish106-hub/CoverSaath/pull/399).
- December 3 verification: 37/37 synthetic safety cases passed, 884 offline chat-quality turns passed, 51/51 household cases passed, and FSS 316 tests passed with 92 database-backed skips. The PostgreSQL-backed backend suite passed 4,942 tests, with 5 failures; two are stale migration-count expectations and one is a live-source contract around draft legal notice text. The remaining work includes chat-router and migration test triage.

### PR and issue record

| PR | Issue | Resolution | Architecture | Impact and iteration | Learning / reversal |
|---|---|---|---|---|---|
| [#405](https://github.com/rish106-hub/CoverSaath/pull/405), [#399](https://github.com/rish106-hub/CoverSaath/pull/399) | [#393](https://github.com/rish106-hub/CoverSaath/issues/393) | Tightened room-rent and ICU parsing across separate rows, wrapped labels, spellings and Unicode lookalikes. | Deterministic policy-clause guard before the model ladder. | Improves coverage verdict precision and avoids false declines; repeated PR rounds show the need for synthetic spelling and layout coverage. | Several edge cases were reversed or refined across #398 and #399 until lookalike forms were covered. |
| [#404](https://github.com/rish106-hub/CoverSaath/pull/404), [#385](https://github.com/rish106-hub/CoverSaath/pull/385) | [#378](https://github.com/rish106-hub/CoverSaath/issues/378), [#400](https://github.com/rish106-hub/CoverSaath/issues/400) | Added code-owned verdict and printed-clause Yes/No decisions behind feature flags. | Chat ladder: decline, member, memory, bank, router, then verdict guard. | Provides faster, more deterministic answers while keeping the flags off until production evidence is sufficient. | `Depends` was too broad for some explicit exclusions; named clauses now need separate code paths. |
| [#388](https://github.com/rish106-hub/CoverSaath/pull/388), [#398](https://github.com/rish106-hub/CoverSaath/pull/398) | [#380](https://github.com/rish106-hub/CoverSaath/issues/380), [#393](https://github.com/rish106-hub/CoverSaath/issues/393) | Added schema diagnostics, over-cap bill facts, story retrieval and admission focus. | Existing evidence retrieval, policy facts and chat answer guard. | Improves retrieval breadth and response traceability; no increase in model-provider scope. | Long bill and story-shaped questions initially retrieved weakly; admission context was strengthened only behind a flag. |
| [#395](https://github.com/rish106-hub/CoverSaath/pull/395) | [#392](https://github.com/rish106-hub/CoverSaath/issues/392) | Added per-member PED context to disease and case answers. | `holding_members` plus exact declared/printed PED context. | Makes household-member answers member-aware and preserves fail-closed unknown behavior. | Backend context alone is not a complete setup experience; frontend confirmation remains tracked in #392. |
| [#390](https://github.com/rish106-hub/CoverSaath/pull/390) | [#381](https://github.com/rish106-hub/CoverSaath/issues/381) | Added answer outcome metadata, thumbs feedback and NPS prompts behind `CHAT_FEEDBACK_ENABLED`. | Existing chat turn records and consent-gated analytics outbox. | Enables measurable answer quality and once-per-adult feedback. | Analytics consent gate #391 must be resolved before enabling feedback in production. |
| [#371](https://github.com/rish106-hub/CoverSaath/pull/371), [#357](https://github.com/rish106-hub/CoverSaath/pull/357), [#359](https://github.com/rish106-hub/CoverSaath/pull/359), [#363](https://github.com/rish106-hub/CoverSaath/pull/363) | [#353](https://github.com/rish106-hub/CoverSaath/issues/353), [#358](https://github.com/rish106-hub/CoverSaath/issues/358) | Delivered setup-v2 contract, profile route and exact-scope setup consent. | Holding setup machine, household ownership, sealed member data and existing intake grant lookup. | Moves setup toward a one-DTO, tap-based flow without weakening consent or tenant checks. | Contract work moved faster than frontend adoption; #346 remains open for app setup screens. |
| [#389](https://github.com/rish106-hub/CoverSaath/pull/389) | [#383](https://github.com/rish106-hub/CoverSaath/issues/383) | Corrected FSS insurer-contact source parsing. | FSS response adapter into household cover memory. | Improves correct helpline serving for real insurer records. | Contact shape was assumed too narrowly; producer-object and contract fixtures now cover both producer and consumer shape. |
| [#366](https://github.com/rish106-hub/CoverSaath/pull/366), [#376](https://github.com/rish106-hub/CoverSaath/pull/376), [#377](https://github.com/rish106-hub/CoverSaath/pull/377) | [#192](https://github.com/rish106-hub/CoverSaath/issues/192) | Improved CI sharding, docs-only skipping and workflow concurrency/security. | GitHub Actions review and verify workflows. | Reduces CI time and limits unnecessary runs; no user-path behavior change. | GitHub Actions billing stopped jobs during this week, so local verification is the evidence available until CI resumes. |

## Weekly launch record: 2026-11-24 to 2026-11-30

This week established the AWS production path, the family/chat baseline, PDF source view, house-memory behavior and the first release gates.

| PR range | Issue / milestone | Resolution | Architecture | Impact and iteration | Learning / reversal |
|---|---|---|---|---|---|
| [#243](https://github.com/rish106-hub/CoverSaath/pull/243)–[#267](https://github.com/rish106-hub/CoverSaath/pull/267) | [#237](https://github.com/rish106-hub/CoverSaath/issues/237), [#240](https://github.com/rish106-hub/CoverSaath/issues/240), [#241](https://github.com/rish106-hub/CoverSaath/issues/241) | Added policy digest work, chat quality fixes, privacy-ID masking, grounded prompt v5 and PDF text fixes. | Privacy gate, policy digest, evidence retrieval and answer guard. | Improved grounded answers and privacy masking, while exposing strict selection and digest coverage gaps. | Digest serving stayed below target in one paid run; strict selection was not sufficient and remains open. |
| [#268](https://github.com/rish106-hub/CoverSaath/pull/268)–[#280](https://github.com/rish106-hub/CoverSaath/pull/280) | [#273](https://github.com/rish106-hub/CoverSaath/issues/273)–[#280](https://github.com/rish106-hub/CoverSaath/pull/280) | Added household cover memory, sync, memory-first chat and cross-policy comparison behind flags. | Deterministic memory composition plus no new memory snapshot unless measured. | Added reusable household cover facts and insurer contact handling. | Cross-policy comparison is constrained to avoid ranked recommendations; a snapshot is deferred until measured latency exceeds 300 ms. |
| [#281](https://github.com/rish106-hub/CoverSaath/pull/281)–[#301](https://github.com/rish106-hub/CoverSaath/pull/301) | [#204](https://github.com/rish106-hub/CoverSaath/issues/204), [#291](https://github.com/rish106-hub/CoverSaath/issues/291) | Added Razorpay test-mode design and implementation, AWS migration and transaction/idempotency fixes. | AWS API/FSS/DB hosts, PostgreSQL, Razorpay webhook and payment state machine. | Retired Fly production hosting and established AWS-only operations. | Live-key and refund decisions remain owner/legal decisions; no refunds are implemented. |
| [#302](https://github.com/rish106-hub/CoverSaath/pull/302)–[#332](https://github.com/rish106-hub/CoverSaath/pull/332) | [#307](https://github.com/rish106-hub/CoverSaath/issues/307)–[#313](https://github.com/rish106-hub/CoverSaath/issues/313) | Added synthetic family fixtures, insured-member extraction, setup, PDF view, family chat and production accuracy runs. | S0-S4 chat/setup stages; owner PDF route; evidence spans and source pages. | Reached the S3 AWS gate and moved to real-PDF validation. | Production model accuracy remains below the basic-confidence target; #313 and #400 remain launch blockers. |

## 2026-12-06

**Backend**

- [#507](https://github.com/rish106-hub/CoverSaath/pull/507) fix(chat): fail-safe cosmetic exclusion No (exact Excl08 line, plain ask, quiet context)
- [#506](https://github.com/rish106-hub/CoverSaath/pull/506) feat(chat): Depends lead for per-plan PED waits and co-payment not-found turns (Q257 T2)
- [#505](https://github.com/rish106-hub/CoverSaath/pull/505) docs: add claims-expert plan (target 2026-12-20)
- [#491](https://github.com/rish106-hub/CoverSaath/pull/491) docs: record G3 rerun on 01c5915 (v3 112/210)

## 2026-12-05

**Backend**

- [#490](https://github.com/rish106-hub/CoverSaath/pull/490) feat(chat): Depends lead with a reason for limit questions that defer to the schedule (VQ1 L1)
- [#489](https://github.com/rish106-hub/CoverSaath/pull/489) docs: record scorer v3 and cover-verdict fix (2026-12-06)
- [#488](https://github.com/rish106-hub/CoverSaath/pull/488) fix(chat): code No with a named reason for closed cover exclusions (CV1)
- [#487](https://github.com/rish106-hub/CoverSaath/pull/487) feat(eval): scorer v3 (verdict + reason rubric, overclaim metric)
- [#484](https://github.com/rish106-hub/CoverSaath/pull/484) docs: settle G3 at 106/210 and record 2026-12-06 work in progress
- [#483](https://github.com/rish106-hub/CoverSaath/pull/483) fix(chat): close benefit-Yes holes (narrowing words, continuation lines, two benefits, organ donor ask)
- [#482](https://github.com/rish106-hub/CoverSaath/pull/482) fix(chat): answer a named listed condition from a held reviewed specific-disease wait
- [#481](https://github.com/rish106-hub/CoverSaath/pull/481) fix(chat): judge a trailing clarifier with its verdict question
- [#480](https://github.com/rish106-hub/CoverSaath/pull/480) chore: remove ADR citations from code comments and strings
- [#479](https://github.com/rish106-hub/CoverSaath/pull/479) docs: remove ADR records and ADR citations outside code
- [#474](https://github.com/rish106-hub/CoverSaath/pull/474) docs: record G3 prod rerun result (91/210)
- [#473](https://github.com/rish106-hub/CoverSaath/pull/473) docs: status for the 2026-12-05 FS1 deploy (8c2dda6, migration 084)
- [#472](https://github.com/rish106-hub/CoverSaath/pull/472) fix(reviewed-terms): skip empty-facts files, robust insert defaults, more refusal tests
- [#471](https://github.com/rish106-hub/CoverSaath/pull/471) fix(chat): read export page hashes; widen exclusion code guard forms
- [#470](https://github.com/rish106-hub/CoverSaath/pull/470) feat(reviewed-terms): owner importer for reviewed product terms (FS1 T3)
- [#469](https://github.com/rish106-hub/CoverSaath/pull/469) feat(reviewed-terms): chat read-time overlay of reviewed insurer terms (FS1 T4)
- [#468](https://github.com/rish106-hub/CoverSaath/pull/468) fix(chat): mark lines scoped to a named optional benefit as conditional in the insurer wording pack
- [#467](https://github.com/rish106-hub/CoverSaath/pull/467) feat(reviewed-terms): reviewed_product_terms table and repository (FS1 T2)
- [#466](https://github.com/rish106-hub/CoverSaath/pull/466) fix(chat): compare printed exclusion codes by exact identity and leave merged two-code clauses undecided
- [#464](https://github.com/rish106-hub/CoverSaath/pull/464) ci: limit targeted tests to direct and one-hop importers
- [#463](https://github.com/rish106-hub/CoverSaath/pull/463) ci: grade tests per pull request by change type (docs, targeted, full)
- [#459](https://github.com/rish106-hub/CoverSaath/pull/459) fix(eval): do not read 'covered' as Yes on limit questions in the V08 scorer
- [#458](https://github.com/rish106-hub/CoverSaath/pull/458) docs: handoff for the 2026-12-07 launch (chat accuracy state and order)
- [#457](https://github.com/rish106-hub/CoverSaath/pull/457) fix(eval): accept the claim line on claim-outcome items and fold exclusion codes in the V08 scorer
- [#456](https://github.com/rish106-hub/CoverSaath/pull/456) docs(readme): prod matches main after the 2026-12-05 deploy; G1 CI restored
- [#455](https://github.com/rish106-hub/CoverSaath/pull/455) fix(chat): keep "Rs." amounts whole in styled answers (G3 P4, #418)
- [#454](https://github.com/rish106-hub/CoverSaath/pull/454) docs(readme): status, gates and changelog for 2026-12-05
- [#452](https://github.com/rish106-hub/CoverSaath/pull/452) fix(chat): plan-tag edge cases and stronger R12/R17 (#448)
- [#451](https://github.com/rish106-hub/CoverSaath/pull/451) fix(budget): release the hold when a call aborts before dispatch; per-call E6 (#450)
- [#449](https://github.com/rish106-hub/CoverSaath/pull/449) fix(budget): never under-count model spend or leak a hold (#351)
- [#447](https://github.com/rish106-hub/CoverSaath/pull/447) feat(chat): label multi-policy model slots with the catalogue plan name; stub sealed-name history (#263)
- [#444](https://github.com/rish106-hub/CoverSaath/pull/444) fix(chat): NPS counter writes under the household lock with consent re-read (#391 follow-up)
- [#442](https://github.com/rish106-hub/CoverSaath/pull/442) fix(deps): bump transitive minimatch to 11.0.10 (Dependabot alert #2)
- [#441](https://github.com/rish106-hub/CoverSaath/pull/441) fix(security): no user-controlled process.exit in v08-offline refusals (CodeQL 187-189)
- [#436](https://github.com/rish106-hub/CoverSaath/pull/436) feat(insurer-reply): sealed insurer_replies store, masking and erasure (T425a, #425)
- [#435](https://github.com/rish106-hub/CoverSaath/pull/435) fix(holdings): refresh a stale registry snapshot on read, TTL 24 h (#433)
- [#434](https://github.com/rish106-hub/CoverSaath/pull/434) fix(holdings): report chunks dropped past the chunk cap (#431)

## 2026-12-02

**Backend**

- [#388](https://github.com/rish106-hub/CoverSaath/pull/388) feat(chat): S3 schema field log, over-cap bill facts, story-focused retrieval
- [#389](https://github.com/rish106-hub/CoverSaath/pull/389) fix(fss): parse insurer contact source as the producer's object shape
- [#390](https://github.com/rish106-hub/CoverSaath/pull/390) feat(chat): answer outcome, thumbs feedback and NPS prompt behind CHAT_FEEDBACK_ENABLED (S5)

## 2026-12-01

**Backend**

- [#333](https://github.com/rish106-hub/CoverSaath/pull/333) fix(chat): serve the code answer when a model call is slow, never a turn timeout (T3.8e)
- [#334](https://github.com/rish106-hub/CoverSaath/pull/334) fix(chat): send thinkingBudget to Gemini 2.5 models (T3.8f)
- [#335](https://github.com/rish106-hub/CoverSaath/pull/335) fix(chat): Gemini 3.x router thinkingLevel low (T3.8g)
- [#336](https://github.com/rish106-hub/CoverSaath/pull/336) fix(chat): log rejected model answer failure code, router budget 8 s (T3.9)
- [#337](https://github.com/rish106-hub/CoverSaath/pull/337) docs(plan): roadmap 2026-12
- [#339](https://github.com/rish106-hub/CoverSaath/pull/339) docs: sync state docs with 2026-12-01 production (RM0.1)
- [#340](https://github.com/rish106-hub/CoverSaath/pull/340) feat(setup): confirm card carries UIN and insurer slug (RM2.1)
- [#348](https://github.com/rish106-hub/CoverSaath/pull/348) feat(setup): setup job rows and people step waits for policy read (RM2.2)
- [#349](https://github.com/rish106-hub/CoverSaath/pull/349) docs: screen plan for setup v2 and chat UI (RM3, RM4)
- [#350](https://github.com/rish106-hub/CoverSaath/pull/350) fix(budget): settle failed model calls at real usage or a dispatch ceiling (T3.11)
- [#352](https://github.com/rish106-hub/CoverSaath/pull/352) docs(build): frontend-backend plug-and-play contract (RM0.7, RM2-RM4)
- [#354](https://github.com/rish106-hub/CoverSaath/pull/354) feat(contracts): register client error codes and add producer fixtures (T10, T11)
- [#355](https://github.com/rish106-hub/CoverSaath/pull/355) fix(chat): rank insurer wording with clause context; unblock schedule references (T3.10)
- [#357](https://github.com/rish106-hub/CoverSaath/pull/357) feat(setup): setup view carries uin, holdingId, consent request, page and suggested relation (T1, T2)
- [#359](https://github.com/rish106-hub/CoverSaath/pull/359) feat(setup): holding-setup v2 with declared and other conditions steps (T3)
- [#361](https://github.com/rish106-hub/CoverSaath/pull/361) feat(chat): no call-insurer action, holding ids on sources, stage events and elapsed_ms (RM4.5 T6+T5)
- [#363](https://github.com/rish106-hub/CoverSaath/pull/363) fix(setup): exact-scope consent for setup writes, SQL grant lookup, card UIN stored (#358)
- [#364](https://github.com/rish106-hub/CoverSaath/pull/364) fix(chat): show the insurer's verified helpline through a guarded show_contact action (#362)
- [#365](https://github.com/rish106-hub/CoverSaath/pull/365) fix(chat): deterministic declines for medical, off-topic and nominee phrasings (#360)
- [#366](https://github.com/rish106-hub/CoverSaath/pull/366) ci: run the test suite in 4 shards (CI / verify stays the gate)
- [#370](https://github.com/rish106-hub/CoverSaath/pull/370) chore(repo): keep-reference cleanup, condensed STATE and PLAN (#368)
- [#371](https://github.com/rish106-hub/CoverSaath/pull/371) feat(holdings): cover profile route and write-only intake grant lookup (RM2.5, #353 T4)
- [#373](https://github.com/rish106-hub/CoverSaath/pull/373) docs: handoff for the S6 real-PDF run and 5 Dec work
- [#374](https://github.com/rish106-hub/CoverSaath/pull/374) S0: offline chat path replay for the verdict plan
- [#375](https://github.com/rish106-hub/CoverSaath/pull/375) feat(chat): helpline and who-is-covered from memory behind CHAT_CONTACT_MEMBERS_ENABLED
- [#376](https://github.com/rish106-hub/CoverSaath/pull/376) ci: skip tests on docs-only PRs, 8 test shards
- [#377](https://github.com/rish106-hub/CoverSaath/pull/377) ci: concurrency, timeouts and SHA pins for review workflows
- [#385](https://github.com/rish106-hub/CoverSaath/pull/385) feat(chat): code-owned Yes / No / Depends verdict lead behind CHAT_VERDICT_ENABLED (S1)
- [#386](https://github.com/rish106-hub/CoverSaath/pull/386) feat(chat): answer claim-shaped case questions with the policy and the claim line (S2)

**Frontend**

- [#133](https://github.com/rish106-hub/CoverSaath-Frontend/pull/133) docs: backend screen plan for setup v2 and chat UI
- [#134](https://github.com/rish106-hub/CoverSaath-Frontend/pull/134) fix(deps): bump cross-spawn to clear critical audit advisory
- [#135](https://github.com/rish106-hub/CoverSaath-Frontend/pull/135) feat(chat): BFF accepts digest, stage, elapsedMs and full answer cards (T7)
- [#136](https://github.com/rish106-hub/CoverSaath-Frontend/pull/136) feat(setup): setup v2 and cover-profile BFF, adapters and mocks (T8)
- [#137](https://github.com/rish106-hub/CoverSaath-Frontend/pull/137) docs(design): art-direction audit and task plan (flat colour, one type scale, icon swap)
- [#138](https://github.com/rish106-hub/CoverSaath-Frontend/pull/138) feat(design): flat app tokens, one type scale, flat icon set and design guard (T1)
- [#139](https://github.com/rish106-hub/CoverSaath-Frontend/pull/139) feat(design): flat settings, profile and emergency screens on the app scale (T8)
- [#140](https://github.com/rish106-hub/CoverSaath-Frontend/pull/140) feat(design): flat family, money and calculator screens on the app scale (T7)
- [#141](https://github.com/rish106-hub/CoverSaath-Frontend/pull/141) feat(design): flat ask and chat screens, AI orb replaced by the Ask mark (T6)
- [#142](https://github.com/rish106-hub/CoverSaath-Frontend/pull/142) feat(design): flat demo cover screens, last AI orbs replaced (T9)
- [#143](https://github.com/rish106-hub/CoverSaath-Frontend/pull/143) feat(design): flat help and wallet screens; remove unrouted files (T10a, T12)
- [#144](https://github.com/rish106-hub/CoverSaath-Frontend/pull/144) feat(app): symmetry and movement pass on canvas v6 screens (R7), merged with the art-direction tokens
- [#145](https://github.com/rish106-hub/CoverSaath-Frontend/pull/145) fix(chat): show the guarded insurer helpline under a chat answer (CoverSaath #362)

## 2026-11-30

**Backend**

- [#302](https://github.com/rish106-hub/CoverSaath/pull/302) ops(aws): host hardening sources and per-host roles in the runbook
- [#303](https://github.com/rish106-hub/CoverSaath/pull/303) docs: chat-quality plan, chat prompt v6 draft
- [#304](https://github.com/rish106-hub/CoverSaath/pull/304) test(chat): synthetic family fixtures and family eval set (S0)
- [#305](https://github.com/rish106-hub/CoverSaath/pull/305) feat(documents): owner PDF view route (stage S4)
- [#306](https://github.com/rish106-hub/CoverSaath/pull/306) feat(members): insured member extraction and holding_members store (stage S1)
- [#314](https://github.com/rish106-hub/CoverSaath/pull/314) feat(setup): mandatory setup steps, PED waiting rule, confirmed members in memory (stage S2)
- [#315](https://github.com/rish106-hub/CoverSaath/pull/315) feat(chat): family answers, prompt v6, answer-first (stage S3, in progress)
- [#316](https://github.com/rish106-hub/CoverSaath/pull/316) feat(chat): member answers from confirmed family rows (T3.2)
- [#317](https://github.com/rish106-hub/CoverSaath/pull/317) feat(chat): family and Hinglish phrasings get the right fixed decline (T3.6d)
- [#318](https://github.com/rish106-hub/CoverSaath/pull/318) feat(chat): own-PDF wording quotes the answering span (T3.4)
- [#319](https://github.com/rish106-hub/CoverSaath/pull/319) feat(chat): sources carry a view of the owner's own PDF page (T3.5)
- [#320](https://github.com/rish106-hub/CoverSaath/pull/320) feat(chat): no insurer deferral; conflicts end in an owner choice (T3.6c)
- [#321](https://github.com/rish106-hub/CoverSaath/pull/321) feat(chat): model evidence spans become printed quotes (T3.7b)
- [#322](https://github.com/rish106-hub/CoverSaath/pull/322) test(chat): $0 stub pipeline for the family chat (T3.8a)
- [#323](https://github.com/rish106-hub/CoverSaath/pull/323) fix(chat): R3 fix round A, declines, history, member path, aliases, erasure (T3.R3a)
- [#324](https://github.com/rish106-hub/CoverSaath/pull/324) fix(chat): R3 fix round B, member token, honest sources, cache, headline (T3.R3b)
- [#325](https://github.com/rish106-hub/CoverSaath/pull/325) feat(chat): stage S3 part 2, page links, no insurer deferral, evidence spans, R3 fixes
- [#326](https://github.com/rish106-hub/CoverSaath/pull/326) fix(chat): declines cover every member relation, R3 re-review NF1-NF5 (T3.R3c)
- [#327](https://github.com/rish106-hub/CoverSaath/pull/327) docs(readme): chat quality stage S3 merged to main
- [#328](https://github.com/rish106-hub/CoverSaath/pull/328) chore(live-run): no-model flag and base URL for the AWS accuracy run
- [#329](https://github.com/rish106-hub/CoverSaath/pull/329) docs(readme): S3 deployed to AWS, no-model V08 run missed the gate
- [#330](https://github.com/rish106-hub/CoverSaath/pull/330) fix(chat): insurer evidence refs per line and sources for insurer facts (T3.8c)
- [#331](https://github.com/rish106-hub/CoverSaath/pull/331) fix(chat): back insurer facts with a quote that holds the value (T3.8d)
- [#332](https://github.com/rish106-hub/CoverSaath/pull/332) docs(readme): S3 gate met on AWS

## 2026-11-29

**Backend**

- [#301](https://github.com/rish106-hub/CoverSaath/pull/301) fix(payments): one Razorpay order across a transaction retry; count extra captures

## 2026-11-28

**Backend**

- [#285](https://github.com/rish106-hub/CoverSaath/pull/285) fix(chat): procedure questions search the insurer's wording and keep the planner answer (T7)
- [#286](https://github.com/rish106-hub/CoverSaath/pull/286) docs(build): tick T7, add T8 evals, close T8 with a measured finding
- [#288](https://github.com/rish106-hub/CoverSaath/pull/288) feat(payments): Razorpay test-mode payments for the Rs 199 policy slot
- [#289](https://github.com/rish106-hub/CoverSaath/pull/289) ci: raise the verify job timeout from 15 to 30 minutes
- [#290](https://github.com/rish106-hub/CoverSaath/pull/290) fix(chat): reach the insurer line for lay and procedure questions, cut product UINs (T9)
- [#292](https://github.com/rish106-hub/CoverSaath/pull/292) feat(chat): code-only question bank before the model router (flagged)
- [#293](https://github.com/rish106-hub/CoverSaath/pull/293) ops(aws): lean EC2 trial host with local database and HTTPS smoke test
- [#294](https://github.com/rish106-hub/CoverSaath/pull/294) ops(aws): run the Knowvia Frontend app on the same EC2 host
- [#295](https://github.com/rish106-hub/CoverSaath/pull/295) ops(aws): move production from Fly to AWS (API + FSS hosts)
- [#296](https://github.com/rish106-hub/CoverSaath/pull/296) docs: production work targets AWS only, Fly retired
- [#297](https://github.com/rish106-hub/CoverSaath/pull/297) ops(aws): nightly database backups to S3 on both hosts
- [#298](https://github.com/rish106-hub/CoverSaath/pull/298) docs: production holds real user data from launch; everything else stays synthetic
- [#299](https://github.com/rish106-hub/CoverSaath/pull/299) docs(aws): FSS documents on AWS S3, Razorpay webhook setup
- [#300](https://github.com/rish106-hub/CoverSaath/pull/300) docs: production is AWS only; README data points, FSS instance role, laptop env helper

**Frontend**

- [#131](https://github.com/rish106-hub/CoverSaath-Frontend/pull/131) feat(app): flat redesign of the signed-in app to canvas v6 (Phase 1, part 1)

**FSS**

- [#36](https://github.com/rish106-hub/insurance-data-api/pull/36) feat(s3): sign with the EC2 instance role; README for AWS hosting

## 2026-11-27

**Backend**

- [#281](https://github.com/rish106-hub/CoverSaath/pull/281) docs(payments): Razorpay test-mode payments and P1-P9 task split
- [#282](https://github.com/rish106-hub/CoverSaath/pull/282) docs(payments): remove refunds and the P1-P9 split
- [#283](https://github.com/rish106-hub/CoverSaath/pull/283) docs(evals): rewrite payments P1-P4 evals for the no-refund design
- [#284](https://github.com/rish106-hub/CoverSaath/pull/284) feat(chat-eval): offline V08 harness with a stub model and a saved baseline (T6)

## 2026-11-26

**Backend**

- [#268](https://github.com/rish106-hub/CoverSaath/pull/268) chore(deps): Bump actions/dependency-review-action from 5.0.0 to 5.0.1 in the actions-minor-patch group
- [#269](https://github.com/rish106-hub/CoverSaath/pull/269) chore(deps): Bump the npm-minor-patch group with 8 updates
- [#270](https://github.com/rish106-hub/CoverSaath/pull/270) chore(deps): Bump posthog-node from 5.74.0 to 6.0.5
- [#271](https://github.com/rish106-hub/CoverSaath/pull/271) chore(build): add the /build completion gate and the chat accuracy plan
- [#272](https://github.com/rish106-hub/CoverSaath/pull/272) chore(docs): remove superseded two-squad drafts and hand-off notes
- [#273](https://github.com/rish106-hub/CoverSaath/pull/273) feat(memory): household cover memory file, route and insurer contacts
- [#274](https://github.com/rish106-hub/CoverSaath/pull/274) feat(chat): answer owner cover questions from the household cover memory (flagged)
- [#275](https://github.com/rish106-hub/CoverSaath/pull/275) Add Claude Code GitHub Workflow
- [#276](https://github.com/rish106-hub/CoverSaath/pull/276) fix(chat): off-topic decline, no stray insurer quotes, chat eval in CI (T3-T5)
- [#277](https://github.com/rish106-hub/CoverSaath/pull/277) fix(memory): keep the cover memory file in sync across insurer wording, digest and own PDF
- [#278](https://github.com/rish106-hub/CoverSaath/pull/278) fix(security): harden local scripts and workflows flagged by CodeQL
- [#279](https://github.com/rish106-hub/CoverSaath/pull/279) docs(readme): bring status, flags, CI gates and changelog up to date
- [#280](https://github.com/rish106-hub/CoverSaath/pull/280) feat(chat): compare one cover term across the owner's policies from cited memory lines (flagged)

**Frontend**

- [#127](https://github.com/rish106-hub/CoverSaath-Frontend/pull/127) feat(cover): household cover memory page
- [#128](https://github.com/rish106-hub/CoverSaath-Frontend/pull/128) fix(a11y): main landmark on sign-in and theme toggle accessible name (#84)
- [#129](https://github.com/rish106-hub/CoverSaath-Frontend/pull/129) fix: clear CodeQL notes and the minimatch dev advisory

## 2026-11-25

**Backend**

- [#243](https://github.com/rish106-hub/CoverSaath/pull/243) V08: policy digest, chat answer quality fixes, eval harness
- [#244](https://github.com/rish106-hub/CoverSaath/pull/244) Chat: schedule-question pointers (policy dates, nominee, add-ons, payout)
- [#246](https://github.com/rish106-hub/CoverSaath/pull/246) Chat: strip identifiers from a question and answer the rest (W4b)
- [#247](https://github.com/rish106-hub/CoverSaath/pull/247) Digest: looser section selection, honest fallback reasons, build failure codes (#240)
- [#248](https://github.com/rish106-hub/CoverSaath/pull/248) Privacy gate: mask spaced ID numbers after ID labels (#241)
- [#249](https://github.com/rish106-hub/CoverSaath/pull/249) Eval: count digest-served turns from source ids (#240 F1)
- [#251](https://github.com/rish106-hub/CoverSaath/pull/251) Privacy gate: bump version to v12 for the labelled spaced-ID rule (#241)
- [#252](https://github.com/rish106-hub/CoverSaath/pull/252) Insurer pack: own label filter so cancel and notice sentences reach chat (#242)
- [#254](https://github.com/rish106-hub/CoverSaath/pull/254) Chat: send partly answered questions past code; not-found after model unknown
- [#255](https://github.com/rish106-hub/CoverSaath/pull/255) Chat retrieval: character budget, same-page chunk join, lay-term expansion
- [#256](https://github.com/rish106-hub/CoverSaath/pull/256) test(fss): boot tick and interval tick never overlap
- [#257](https://github.com/rish106-hub/CoverSaath/pull/257) eval-v08: resolve the adult id from journey state, not a dead response path
- [#258](https://github.com/rish106-hub/CoverSaath/pull/258) Load test: loopback-only script and first local measurements
- [#259](https://github.com/rish106-hub/CoverSaath/pull/259) fix(chat): restore PG tests broken by #254, reject off-topic fact citations
- [#260](https://github.com/rish106-hub/CoverSaath/pull/260) fix(privacy): gate v13 masks spaced, dashed and long labelled IDs
- [#261](https://github.com/rish106-hub/CoverSaath/pull/261) fix(pdf): read 1-byte ToUnicode keys in simple fonts with a 2-byte codespace
- [#262](https://github.com/rish106-hub/CoverSaath/pull/262) feat(ops): read-only health check script and monitoring runbook
- [#264](https://github.com/rish106-hub/CoverSaath/pull/264) feat(chat): grounded-v5 prompt, unquoted numbers and best-match page reference (W6)
- [#265](https://github.com/rish106-hub/CoverSaath/pull/265) fix(logging): log levels follow what an operator must act on (#201)
- [#266](https://github.com/rish106-hub/CoverSaath/pull/266) fix(chat-guard): stop false drops on fact lines, refusals and claim procedure (W5)
- [#267](https://github.com/rish106-hub/CoverSaath/pull/267) chore(ops): scheduled health check alerts and owner runbook for blocked items (#207)

**Frontend**

- [#94](https://github.com/rish106-hub/CoverSaath-Frontend/pull/94) chore(deps-dev): Bump @testing-library/jest-dom from 7.0.1 to 8.0.0
- [#99](https://github.com/rish106-hub/CoverSaath-Frontend/pull/99) Show insurer terms loading while the pack pull is pending
- [#100](https://github.com/rish106-hub/CoverSaath-Frontend/pull/100) Policy view: tier badges, quotes, citations and load/empty/error states
- [#101](https://github.com/rish106-hub/CoverSaath-Frontend/pull/101) Lock colour and type tokens; remove sample and demo labels
- [#103](https://github.com/rish106-hub/CoverSaath-Frontend/pull/103) Chat: per-turn states, slow notice, hang deadlines, single-flight submit
- [#111](https://github.com/rish106-hub/CoverSaath-Frontend/pull/111) Core flows: loading, empty and error-with-retry states
- [#113](https://github.com/rish106-hub/CoverSaath-Frontend/pull/113) perf(mobile): fix /home layout shift, lighter sign-in on phones
- [#114](https://github.com/rish106-hub/CoverSaath-Frontend/pull/114) fix(nav): real accounts get a nav with no dead ends
- [#115](https://github.com/rish106-hub/CoverSaath-Frontend/pull/115) feat(real): designed home and policy cards on real holdings
- [#116](https://github.com/rish106-hub/CoverSaath-Frontend/pull/116) fix(a11y): 3:1 field borders and per-field error wiring
- [#117](https://github.com/rish106-hub/CoverSaath-Frontend/pull/117) fix(design): clear colour leftovers after token lock (#107)
- [#118](https://github.com/rish106-hub/CoverSaath-Frontend/pull/118) fix(nav): keep Emergency on /emergency until the account is confirmed (#104)
- [#119](https://github.com/rish106-hub/CoverSaath-Frontend/pull/119) fix(a11y): chat live region and cover picker labels (#108)
- [#120](https://github.com/rish106-hub/CoverSaath-Frontend/pull/120) fix(a11y): pause control and larger dot targets on sign-in showcase (#109)
- [#121](https://github.com/rish106-hub/CoverSaath-Frontend/pull/121) fix(a11y): stop sign-in lanes on low-capacity devices; fix showcase e2e (#109)
- [#122](https://github.com/rish106-hub/CoverSaath-Frontend/pull/122) fix(ui): remaining loading, empty and error states (#112)
- [#123](https://github.com/rish106-hub/CoverSaath-Frontend/pull/123) fix(a11y): stop sign-in lanes on low-capacity devices; fix showcase e2e (#109)
- [#124](https://github.com/rish106-hub/CoverSaath-Frontend/pull/124) perf(web): lazy blob client, LCP without delay, 44px mobile targets (#84)
- [#125](https://github.com/rish106-hub/CoverSaath-Frontend/pull/125) Smooth loading, truthful policy facts, no dummy data, honest Soon states
- [#126](https://github.com/rish106-hub/CoverSaath-Frontend/pull/126) Fix e2e: accept the shortened fade under reduced motion

**FSS**

- [#32](https://github.com/rish106-hub/insurance-data-api/pull/32) Fix lint errors and apply prettier (CI lint/format gates)
- [#34](https://github.com/rish106-hub/insurance-data-api/pull/34) Pack: room rent limit for 'At Actuals' and 'any room' wording
- [#35](https://github.com/rish106-hub/insurance-data-api/pull/35) CI: register the workflow; skip the ingest test locally when pdfplumber is missing

## 2026-11-23

**Backend**

- [#214](https://github.com/rish106-hub/CoverSaath/pull/214) fix(fss): fold newlines in pack evidence quotes before the control check
- [#215](https://github.com/rish106-hub/CoverSaath/pull/215) docs(runbook): make Podman pgvector the default local test DB
- [#219](https://github.com/rish106-hub/CoverSaath/pull/219) fix(chat): map free-look questions to the free_look_period fact
- [#220](https://github.com/rish106-hub/CoverSaath/pull/220) fix(chat): per-turn deadline with CHAT_TURN_TIMEOUT and heartbeat
- [#221](https://github.com/rish106-hub/CoverSaath/pull/221) feat(memory): owner confirms a printed personal-value reading (#217)
- [#222](https://github.com/rish106-hub/CoverSaath/pull/222) feat(memory): confirm product-term readings via reading_confirm (#218)
- [#225](https://github.com/rish106-hub/CoverSaath/pull/225) fix(ready): fail readiness while a shipped migration is unapplied
- [#227](https://github.com/rish106-hub/CoverSaath/pull/227) fix(fss): fold line breaks in facts-endpoint evidence quotes
- [#229](https://github.com/rish106-hub/CoverSaath/pull/229) test: leave rate_limit_buckets out of tableCounts (flaky window boundary)
- [#230](https://github.com/rish106-hub/CoverSaath/pull/230) feat(analytics): reading_confirmed event for the confirm-a-reading route
- [#231](https://github.com/rish106-hub/CoverSaath/pull/231) fix(chat): attach insurer terms reliably and send wording to the model
- [#232](https://github.com/rish106-hub/CoverSaath/pull/232) docs: README architecture (3 repos), 2026-11-23 beta run, changelog
- [#233](https://github.com/rish106-hub/CoverSaath/pull/233) docs: fix README sequence diagram parse error
- [#236](https://github.com/rish106-hub/CoverSaath/pull/236) fix(chat): answer quality, 8 gaps from the 2026-11-23 live run

**Frontend**

- [#25](https://github.com/rish106-hub/CoverSaath-Frontend/pull/25) chore(deps-dev): Bump typescript from 6.0.3 to 7.0.2
- [#88](https://github.com/rish106-hub/CoverSaath-Frontend/pull/88) fix(ci): ignore public Cloudflare beacon token in gitleaks
- [#90](https://github.com/rish106-hub/CoverSaath-Frontend/pull/90) feat(chat): timeout message and Retry for chat turns
- [#91](https://github.com/rish106-hub/CoverSaath-Frontend/pull/91) feat: Confirm action for printed readings
- [#93](https://github.com/rish106-hub/CoverSaath-Frontend/pull/93) fix(ci): pin typescript to ~6.0.3 so lint runs again
- [#95](https://github.com/rish106-hub/CoverSaath-Frontend/pull/95) chore(deps): Bump the minor-and-patch group with 4 updates
- [#97](https://github.com/rish106-hub/CoverSaath-Frontend/pull/97) feat(analytics): mirror reading_confirmed in the backend allowlist

## 2026-11-22

**Backend**

- [#177](https://github.com/rish106-hub/CoverSaath/pull/177) chore(deps): Bump the npm-minor-patch group with 8 updates
- [#189](https://github.com/rish106-hub/CoverSaath/pull/189) feat(fss): backfill handoffs for old holdings; consent re-check in send
- [#190](https://github.com/rish106-hub/CoverSaath/pull/190) Feat/relationships aliases
- [#191](https://github.com/rish106-hub/CoverSaath/pull/191) feat(fss): redrive handoffs, fix allow-list match, handoff indexes
- [#210](https://github.com/rish106-hub/CoverSaath/pull/210) fix(eval): real mode uses chat v1 and scores insurer wording sources
- [#211](https://github.com/rish106-hub/CoverSaath/pull/211) fix(holdings): re-check consent before OCR retry creates a holding (F6)
- [#212](https://github.com/rish106-hub/CoverSaath/pull/212) test: fix main CI — other-household grant passed as OCR grant
- [#213](https://github.com/rish106-hub/CoverSaath/pull/213) fix(fss): link from fresh pack cache, reschedule busy pulls, boot poll tick

**Frontend**

- [#74](https://github.com/rish106-hub/CoverSaath-Frontend/pull/74) fix(chat): size chat timeouts to the backend's slowest turn
- [#75](https://github.com/rish106-hub/CoverSaath-Frontend/pull/75) fix(chat): literal maxDuration so the build passes

**FSS**

- [#27](https://github.com/rish106-hub/insurance-data-api/pull/27) Handoffs: UIN pins one version, name aliases, no guessed version

## 2026-11-21

**Backend**

- [#188](https://github.com/rish106-hub/CoverSaath/pull/188) feat: member relationship aliases, holding overview, network hospital analytics; README status

**FSS**

- [#25](https://github.com/rish106-hub/insurance-data-api/pull/25) Host FSS on Fly (Dockerfile, fly.toml, webhook IPv4 guard fix, Supabase CA)
- [#26](https://github.com/rish106-hub/insurance-data-api/pull/26) docs: FSS README (what, how, when, how much, architecture, diagrams)

## 2026-11-20

**Backend**

- [#182](https://github.com/rish106-hub/CoverSaath/pull/182) feat(policy-facts): show unchecked insurer facts
- [#183](https://github.com/rish106-hub/CoverSaath/pull/183) feat(fss): pull UIN pack on matched handoff, hourly poll, link and collate
- [#184](https://github.com/rish106-hub/CoverSaath/pull/184) feat(passages): insurer wording passages from linked FSS pack (C4)
- [#185](https://github.com/rish106-hub/CoverSaath/pull/185) feat(policy-md): insurer tier and guarded prose pass (C5)
- [#187](https://github.com/rish106-hub/CoverSaath/pull/187) fix(security): resolve code-scanning alerts

**Frontend**

- [#70](https://github.com/rish106-hub/CoverSaath-Frontend/pull/70) feat(beta): insurer wording tier, passages, policy.md, handoff waiting state (C7)
- [#71](https://github.com/rish106-hub/CoverSaath-Frontend/pull/71) fix(codeql): resolve open code-scanning alerts
- [#72](https://github.com/rish106-hub/CoverSaath-Frontend/pull/72) fix(ics): escape semicolons (code-scanning #1)
- [#73](https://github.com/rish106-hub/CoverSaath-Frontend/pull/73) feat(analytics): Cloudflare Web Analytics beacon

**FSS**

- [#18](https://github.com/rish106-hub/insurance-data-api/pull/18) feat(api): UIN reference pack route and render-md CLI
- [#19](https://github.com/rish106-hub/insurance-data-api/pull/19) feat(ingestion): UIN backfill and coverage report
- [#20](https://github.com/rish106-hub/insurance-data-api/pull/20) feat(handoffs): FSS handoff v1 with signed notice
- [#21](https://github.com/rish106-hub/insurance-data-api/pull/21) feat(factcheck): shown-fact gate sampler, reviewer UI, scorer
- [#22](https://github.com/rish106-hub/insurance-data-api/pull/22) data(registry): 78 PDF-stated UINs, extracted_unverified
- [#24](https://github.com/rish106-hub/insurance-data-api/pull/24) fix(deps): minimatch ReDoS (Dependabot #1)

## 2026-11-19

**Backend**

- [#180](https://github.com/rish106-hub/CoverSaath/pull/180) fix(chat): waiting periods list and history question
- [#181](https://github.com/rish106-hub/CoverSaath/pull/181) feat(policy-facts): numbered schedule rows, text limits, waits, product UIN

**Frontend**

- [#61](https://github.com/rish106-hub/CoverSaath-Frontend/pull/61) fix: no sample content on /tools or onboarding reading for real accounts
- [#62](https://github.com/rish106-hub/CoverSaath-Frontend/pull/62) fix(real): /family, /money and command palette use real data
- [#63](https://github.com/rish106-hub/CoverSaath-Frontend/pull/63) fix(real): compare, stress test and review for real accounts
- [#64](https://github.com/rish106-hub/CoverSaath-Frontend/pull/64) fix(chat): Ask panel go-ahead, fail-closed consent check, withdraw control
- [#65](https://github.com/rish106-hub/CoverSaath-Frontend/pull/65) Make trial vs Google sign-in plain
- [#66](https://github.com/rish106-hub/CoverSaath-Frontend/pull/66) fix(real): returning accounts keep docs, consent, gates and sign-in path
- [#67](https://github.com/rish106-hub/CoverSaath-Frontend/pull/67) fix(covers): advance timeout, resume in-progress upload, no sample household
- [#68](https://github.com/rish106-hub/CoverSaath-Frontend/pull/68) fix(onboarding): hide sample wallet card and wins from real sessions
- [#69](https://github.com/rish106-hub/CoverSaath-Frontend/pull/69) fix(onboarding): real sessions on any welcome step go to the upload flow

## 2026-11-18

**Backend**

- [#156](https://github.com/rish106-hub/CoverSaath/pull/156) fix(chat,passages): per-topic answers; benefit lines are not schedule
- [#157](https://github.com/rish106-hub/CoverSaath/pull/157) fix(chat): label-like line wins ties; honest not-found wording
- [#158](https://github.com/rish106-hub/CoverSaath/pull/158) fix(chat): waiting-period questions match; headings bring their line; honest not-found
- [#159](https://github.com/rish106-hub/CoverSaath/pull/159) docs: FSS async handoff and mapped insurer/product/UIN tables
- [#160](https://github.com/rish106-hub/CoverSaath/pull/160) fix(chat): say the plan is not confirmed instead of searching passages
- [#161](https://github.com/rish106-hub/CoverSaath/pull/161) fix(chat): one block per topic; general waiting question searches passages too
- [#162](https://github.com/rish106-hub/CoverSaath/pull/162) docs: chat source router
- [#163](https://github.com/rish106-hub/CoverSaath/pull/163) fix(chat): 4 concurrent model calls and a 5 s busy answer
- [#164](https://github.com/rish106-hub/CoverSaath/pull/164) feat(chat): holding questions from the confirmed plan; source labels
- [#165](https://github.com/rish106-hub/CoverSaath/pull/165) feat(fss): handoff v1 contract, signed notice and client
- [#166](https://github.com/rish106-hub/CoverSaath/pull/166) fix(fss): CI: product-name check and test secret literal
- [#167](https://github.com/rish106-hub/CoverSaath/pull/167) fix(chat): fixed answer for policy number/UIN questions; log failed turns
- [#168](https://github.com/rish106-hub/CoverSaath/pull/168) fix(chat): what is not covered lists the exclusion clauses
- [#169](https://github.com/rish106-hub/CoverSaath/pull/169) feat(chat): optional router rewrites typo/Hinglish questions and routes history and scope
- [#170](https://github.com/rish106-hub/CoverSaath/pull/170) feat(fss): fss_handoffs and holding_fss_links tables, repository, erasure (step 3a)
- [#171](https://github.com/rish106-hub/CoverSaath/pull/171) feat(fss): holding.fss_handoff job and signed notice receiver (step 3b)
- [#172](https://github.com/rish106-hub/CoverSaath/pull/172) Potential fix for code scanning alert no. 110: Server-side request forgery
- [#173](https://github.com/rish106-hub/CoverSaath/pull/173) chore(ci): allowlist synthetic test secret in fss handoff test history
- [#174](https://github.com/rish106-hub/CoverSaath/pull/174) Potential fix for code scanning alert no. 76: Uncontrolled data used in path expression
- [#175](https://github.com/rish106-hub/CoverSaath/pull/175) Potential fix for code scanning alert no. 75: Inefficient regular expression
- [#176](https://github.com/rish106-hub/CoverSaath/pull/176) Potential fix for code scanning alert no. 72: Uncontrolled data used in path expression
- [#178](https://github.com/rish106-hub/CoverSaath/pull/178) fix(ci): main verify green again; set DATABASE_SSL_CA_ROOT in fly.toml
- [#179](https://github.com/rish106-hub/CoverSaath/pull/179) fix(chat): Hinglish questions go to the router even when a topic word matches

**Frontend**

- [#55](https://github.com/rish106-hub/CoverSaath-Frontend/pull/55) fix(shell): welcome redirect, voice hold, legal pages, nav at 1024px
- [#56](https://github.com/rish106-hub/CoverSaath-Frontend/pull/56) fix(upload): real failures, 90 s reading, backend page numbers
- [#57](https://github.com/rish106-hub/CoverSaath-Frontend/pull/57) fix(chat): chat consent names gemini, not anthropic
- [#58](https://github.com/rish106-hub/CoverSaath-Frontend/pull/58) fix(chat): consent wording names Google Gemini
- [#59](https://github.com/rish106-hub/CoverSaath-Frontend/pull/59) fix(ui): chat voice button off while voice is on hold; tabs do not wrap
- [#60](https://github.com/rish106-hub/CoverSaath-Frontend/pull/60) fix(chat): chat turns cannot hang; idle and total timeouts on server and client

## 2026-11-17

**Backend**

- [#154](https://github.com/rish106-hub/CoverSaath/pull/154) fix: real-policy end to end (chat model, UIN match, schedule tables, clauses, 067 gaps)
- [#155](https://github.com/rish106-hub/CoverSaath/pull/155) fix: gate clause passages, guard clause derivation, one-cell text values

**Frontend**

- [#51](https://github.com/rish106-hub/CoverSaath-Frontend/pull/51) chore(deps): Bump the minor-and-patch group across 1 directory with 10 updates
- [#52](https://github.com/rish106-hub/CoverSaath-Frontend/pull/52) fix(covers): finish choosing the plan without a payment wall
- [#53](https://github.com/rish106-hub/CoverSaath-Frontend/pull/53) Animations follow real operations
- [#54](https://github.com/rish106-hub/CoverSaath-Frontend/pull/54) Remove sample numbers for real users; demo login off

**FSS**

- [#17](https://github.com/rish106-hub/insurance-data-api/pull/17) chore: bring the parsing-v2 stack (#9-#16) onto master

## 2026-11-15

**Backend**

- [#148](https://github.com/rish106-hub/CoverSaath/pull/148) docs: review fixes (quote end to end, erasure scope, filters, labels)
- [#149](https://github.com/rish106-hub/CoverSaath/pull/149) Potential fix for code scanning alert no. 108: Server-side request forgery
- [#150](https://github.com/rish106-hub/CoverSaath/pull/150) Potential fix for code scanning alert no. 93: Server-side request forgery
- [#151](https://github.com/rish106-hub/CoverSaath/pull/151) fix(reference): accept a null FSS product name
- [#152](https://github.com/rish106-hub/CoverSaath/pull/152) test(reference): stricter null-name detection assertion
- [#153](https://github.com/rish106-hub/CoverSaath/pull/153) feat(payments): Rs 199 Razorpay slot for a second policy

**Frontend**

- [#50](https://github.com/rish106-hub/CoverSaath-Frontend/pull/50) feat(covers): Rs 199 Razorpay payment for a second policy; real upload from welcome

**FSS**

- [#8](https://github.com/rish106-hub/insurance-data-api/pull/8) feat(ingestion): stage 5 reference export, catalog products, stage 3 OCR
- [#11](https://github.com/rish106-hub/insurance-data-api/pull/11) Profile facts in the CoverSaath export; hours durations
- [#12](https://github.com/rish106-hub/insurance-data-api/pull/12) Parsing v2: tables kept apart, cid decode, word gaps; keep every model answer
- [#13](https://github.com/rish106-hub/insurance-data-api/pull/13) feat(golden): validator quote rule in golden-check; 44 v3 quote fixes
- [#15](https://github.com/rish106-hub/insurance-data-api/pull/15) feat(golden): golden fixes since #13 plus pilot golden UINs
- [#16](https://github.com/rish106-hub/insurance-data-api/pull/16) feat(golden): 3 more pilot golden UINs (Star, RSA x2)

## 2026-11-14

**Backend**

- [#134](https://github.com/rish106-hub/CoverSaath/pull/134) fix: green main, unblock live Sarvam OCR, live-run audit and target flow
- [#135](https://github.com/rish106-hub/CoverSaath/pull/135) feat(chat): honest unknown and clause-level answers (A3)
- [#136](https://github.com/rish106-hub/CoverSaath/pull/136) Sanitise active PDF content; reject non-insurance PDFs at upload (A1+A2)
- [#137](https://github.com/rish106-hub/CoverSaath/pull/137) feat(memory): owner memory document rendered on demand (A5)
- [#138](https://github.com/rish106-hub/CoverSaath/pull/138) feat(chat): answer-card/v1 contract and deterministic answer guard (C0-C10)
- [#139](https://github.com/rish106-hub/CoverSaath/pull/139) feat(intake): question catalogue v1 and deterministic planner
- [#140](https://github.com/rish106-hub/CoverSaath/pull/140) feat(voice): Gnani STT/TTS adapter with single-flight queue
- [#141](https://github.com/rish106-hub/CoverSaath/pull/141) docs(arch): architecture v1, both squads, red-teams merged
- [#142](https://github.com/rish106-hub/CoverSaath/pull/142) feat(intake): intake questions and answers per holding
- [#143](https://github.com/rish106-hub/CoverSaath/pull/143) feat(holdings): product name search over the cached registry
- [#144](https://github.com/rish106-hub/CoverSaath/pull/144) feat(reference): import-mode jobs read owner_approved registry and export imports
- [#145](https://github.com/rish106-hub/CoverSaath/pull/145) feat(chat): chat turns return a guard-released answer card
- [#146](https://github.com/rish106-hub/CoverSaath/pull/146) docs(lanes): production v26 and OCR re-export
- [#147](https://github.com/rish106-hub/CoverSaath/pull/147) docs: show model-extracted insurer facts as not checked

**FSS**

- [#1](https://github.com/rish106-hub/insurance-data-api/pull/1) B1: unify feature branches into one service
- [#2](https://github.com/rish106-hub/insurance-data-api/pull/2) B5: real public insurer data
- [#3](https://github.com/rish106-hub/insurance-data-api/pull/3) feat(registry): real insurer registry importer (migration 020)
- [#4](https://github.com/rish106-hub/insurance-data-api/pull/4) Real wordings fetch and ingest (B4)
- [#5](https://github.com/rish106-hub/insurance-data-api/pull/5) feat(products): real product registry importer (B3)
- [#6](https://github.com/rish106-hub/insurance-data-api/pull/6) Raw document downloader + real insurer metadata (no parsing)
- [#7](https://github.com/rish106-hub/insurance-data-api/pull/7) feat(storage): document store, R2 loader, insurer contacts
- [#9](https://github.com/rish106-hub/insurance-data-api/pull/9) feat(extraction): extraction-v1 offline core

## 2026-11-12

**Backend**

- [#115](https://github.com/rish106-hub/CoverSaath/pull/115) fix: chat integrity (audit F2, F5, F7) and wording sources
- [#116](https://github.com/rish106-hub/CoverSaath/pull/116) fix(limits): shared per-adult limits, fail closed on store error
- [#117](https://github.com/rish106-hub/CoverSaath/pull/117) feat(worker): run job worker in Fly container; prod journey test
- [#118](https://github.com/rish106-hub/CoverSaath/pull/118) fix(ci): main CI red (data-purposes, W4 restart body)
- [#119](https://github.com/rish106-hub/CoverSaath/pull/119) feat(chat): no-key wording funnel and per-provider failover
- [#120](https://github.com/rish106-hub/CoverSaath/pull/120) feat: grounded XML prompt pack for every model purpose
- [#121](https://github.com/rish106-hub/CoverSaath/pull/121) feat(holdings): link wording to a holding; chat cites wording page and own-PDF readings
- [#122](https://github.com/rish106-hub/CoverSaath/pull/122) fix(ci): green main after shared limits and in-container worker
- [#123](https://github.com/rish106-hub/CoverSaath/pull/123) feat: provider SDK adapters (openai, deepseek, kimi, anthropic) and SDK upgrades
- [#124](https://github.com/rish106-hub/CoverSaath/pull/124) docs: refresh README (product, engineering, built and left)
- [#125](https://github.com/rish106-hub/CoverSaath/pull/125) fix(ci): green main after two-doc, prompt pack and routing merges
- [#126](https://github.com/rish106-hub/CoverSaath/pull/126) docs: demo journey runbook and sync docs to main
- [#127](https://github.com/rish106-hub/CoverSaath/pull/127) fix: pipeline reliability (keyword fallback, holding creation retry)
- [#128](https://github.com/rish106-hub/CoverSaath/pull/128) fix: one policy is one holding, holdings summary
- [#129](https://github.com/rish106-hub/CoverSaath/pull/129) feat(eval): 100-question policy evaluation harness
- [#130](https://github.com/rish106-hub/CoverSaath/pull/130) feat(holdings): linked wording facts join the holding; log embedding failure
- [#131](https://github.com/rish106-hub/CoverSaath/pull/131) feat(reference): FSS family coverage, peek, error codes and test stub
- [#132](https://github.com/rish106-hub/CoverSaath/pull/132) feat(holdings): insurer terms from FSS attach automatically; wordingState

**Frontend**

- [#40](https://github.com/rish106-hub/CoverSaath-Frontend/pull/40) feat: complete e2e journey (chat go-ahead, two-doc upload, citations)
- [#41](https://github.com/rish106-hub/CoverSaath-Frontend/pull/41) feat: one add-cover journey (schedule + terms on one holding)
- [#42](https://github.com/rish106-hub/CoverSaath-Frontend/pull/42) feat: real holdings and facts on home and policies
- [#43](https://github.com/rish106-hub/CoverSaath-Frontend/pull/43) feat: journey glue (return path, pipeline failures, policy end target)
- [#44](https://github.com/rish106-hub/CoverSaath-Frontend/pull/44) feat: dashboard shows real insurer, product and headlines
- [#46](https://github.com/rish106-hub/CoverSaath-Frontend/pull/46) fix(e2e): add-cover selects and journey waitForURL
- [#47](https://github.com/rish106-hub/CoverSaath-Frontend/pull/47) feat(covers): one upload slot, insurer terms state and per-fact source
- [#48](https://github.com/rish106-hub/CoverSaath-Frontend/pull/48) fix(copy): PDF active-content rejection says what happened, no print-and-save step
- [#49](https://github.com/rish106-hub/CoverSaath-Frontend/pull/49) feat(resolve): schedule vs insurer terms conflict shows both readings

## 2026-11-11

**Backend**

- [#91](https://github.com/rish106-hub/CoverSaath/pull/91) chore(docs): delete completed and superseded plans
- [#92](https://github.com/rish106-hub/CoverSaath/pull/92) feat(auth): web sessions, JWT access tokens, rotating refresh tokens (migration 045)
- [#93](https://github.com/rish106-hub/CoverSaath/pull/93) feat(sync): household change log, snapshot and batched push (migration 046)
- [#94](https://github.com/rish106-hub/CoverSaath/pull/94) feat(capture): person records and member details (migration 047)
- [#96](https://github.com/rish106-hub/CoverSaath/pull/96) feat(memory): holdings and household memory schema (migrations 048-052)
- [#97](https://github.com/rish106-hub/CoverSaath/pull/97) feat(holdings): IDA reference fetch and insurer detection (S-A3)
- [#98](https://github.com/rish106-hub/CoverSaath/pull/98) feat(model-gateway): provider routing, Anthropic adapter, redaction gate, provider_calls (S-A2)
- [#99](https://github.com/rish106-hub/CoverSaath/pull/99) feat(holdings): collate, conflicts and pipeline orchestration (O-A4)
- [#101](https://github.com/rish106-hub/CoverSaath/pull/101) feat: synthetic demo seed (npm run seed:demo)
- [#102](https://github.com/rish106-hub/CoverSaath/pull/102) feat: memory chunks, Voyage embeddings, chat v1 (053-054)
- [#104](https://github.com/rish106-hub/CoverSaath/pull/104) feat(holdings): declaration and premium routes, holding on OCR completion
- [#105](https://github.com/rish106-hub/CoverSaath/pull/105) feat(hospitals): network hospitals ingest and lookup (S-C2)
- [#106](https://github.com/rish106-hub/CoverSaath/pull/106) feat(analytics): consent-gated analytics outbox + PostHog drain (S-C3)
- [#108](https://github.com/rish106-hub/CoverSaath/pull/108) ci: pinned pgvector Postgres 17 image and gitleaks false-positive allowlist
- [#109](https://github.com/rish106-hub/CoverSaath/pull/109) ci(gitleaks): allowlist declarations/v1 schema label false positive
- [#110](https://github.com/rish106-hub/CoverSaath/pull/110) docs: Wave D S-D2 current state, data model, runbooks
- [#111](https://github.com/rish106-hub/CoverSaath/pull/111) fix: holdings consent on PUT/pay, drain shutdown (S-D4)
- [#112](https://github.com/rish106-hub/CoverSaath/pull/112) docs: Wave E audit of complete.md run
- [#113](https://github.com/rish106-hub/CoverSaath/pull/113) fix: hospital lookup filters by the holding's insurer (audit F3)
- [#114](https://github.com/rish106-hub/CoverSaath/pull/114) fix: consent before chat and embed provider calls (audit F1, P0)

**Frontend**

- [#33](https://github.com/rish106-hub/CoverSaath-Frontend/pull/33) feat(bff): consolidate evidence BFF routes into the app
- [#34](https://github.com/rish106-hub/CoverSaath-Frontend/pull/34) feat: app screens 2-4 (Add cover, Declarations and money, Review)
- [#35](https://github.com/rish106-hub/CoverSaath-Frontend/pull/35) feat(app): chat and network hospitals screens (S-C1)
- [#37](https://github.com/rish106-hub/CoverSaath-Frontend/pull/37) feat(analytics): mirror backend event allowlist with drift test (S-C3)
- [#38](https://github.com/rish106-hub/CoverSaath-Frontend/pull/38) feat(bff): align holdings routes with backend #104/#105
- [#39](https://github.com/rish106-hub/CoverSaath-Frontend/pull/39) feat(bff): align holdings routes with backend household-scoped paths (land #38 on main)

## 2026-11-10

**Backend**

- [#86](https://github.com/rish106-hub/CoverSaath/pull/86) fix(structuring): store distinct failure codes and return priorErrorCode on restart-required
- [#87](https://github.com/rish106-hub/CoverSaath/pull/87) docs: personal memory layer (Proposed) and build plan
- [#88](https://github.com/rish106-hub/CoverSaath/pull/88) feat(policy): policy-type tag on cases (migration 041) and deterministic policy identification module (R2)
- [#89](https://github.com/rish106-hub/CoverSaath/pull/89) feat: policy profile (UIN, insurer, confirmed name) and page count
- [#90](https://github.com/rish106-hub/CoverSaath/pull/90) feat: policy facts and fact evidence (slice 2, migration 044)

**Frontend**

- [#23](https://github.com/rish106-hub/CoverSaath-Frontend/pull/23) feat: real upload workflow, demo gate, large-PDF path, read-grant fixes
- [#26](https://github.com/rish106-hub/CoverSaath-Frontend/pull/26) chore(deps-dev): Bump jsdom from 30.1.3 to 31.0.0
- [#27](https://github.com/rish106-hub/CoverSaath-Frontend/pull/27) fix(documents): move the case to processing before the analysis run (R0.0)
- [#28](https://github.com/rish106-hub/CoverSaath-Frontend/pull/28) fix(documents): show a failed structuring step instead of polling a restart refusal
- [#29](https://github.com/rish106-hub/CoverSaath-Frontend/pull/29) feat(documents): honest copy when the structuring step is unavailable (provider down)
- [#30](https://github.com/rish106-hub/CoverSaath-Frontend/pull/30) feat(reference): BFF proxy, typed client, mock and quiet consumer for reference/products
- [#31](https://github.com/rish106-hub/CoverSaath-Frontend/pull/31) fix(ci): gitleaks allowlist syntax honoured by pinned 8.21.2
- [#32](https://github.com/rish106-hub/CoverSaath-Frontend/pull/32) feat(upload): required policy-type selector before upload (R2)

## 2026-11-09

**Backend**

- [#82](https://github.com/rish106-hub/CoverSaath/pull/82) feat(reference): GET /api/v1/reference/products (import-only)
- [#83](https://github.com/rish106-hub/CoverSaath/pull/83) feat(chat): deterministic cited chat v0 backend (P7a)
- [#84](https://github.com/rish106-hub/CoverSaath/pull/84) feat(reference): IDA export v2 to reference-import-v1 converter
- [#85](https://github.com/rish106-hub/CoverSaath/pull/85) feat(ops): clamd-ready container, required upload scanner, honest scanner errors, scale notes

**Frontend**

- [#21](https://github.com/rish106-hub/CoverSaath-Frontend/pull/21) feat: chat backed by CoverSaath + Gnani STT (P7b)
- [#22](https://github.com/rish106-hub/CoverSaath-Frontend/pull/22) fix(voice,chat): review follow-ups (privacy copy, spend gate, size caps, audio capture)

## 2026-11-08

**Backend**

- [#71](https://github.com/rish106-hub/CoverSaath/pull/71) M2: metrics registry, scrape route and alert rules
- [#72](https://github.com/rish106-hub/CoverSaath/pull/72) S5: itemised data-purpose notices and drift guard
- [#73](https://github.com/rish106-hub/CoverSaath/pull/73) feat(d3): reference cache and refresh lease (migration 033)
- [#74](https://github.com/rish106-hub/CoverSaath/pull/74) B3: ReferenceDataPort over the D3 reference cache
- [#75](https://github.com/rish106-hub/CoverSaath/pull/75) docs: AWS KMS envelope keys design (S4)
- [#76](https://github.com/rish106-hub/CoverSaath/pull/76) docs(db): independent PostgreSQL schema review (001-032)
- [#77](https://github.com/rish106-hub/CoverSaath/pull/77) feat(queue): Postgres job queue and worker (migration 034)
- [#78](https://github.com/rish106-hub/CoverSaath/pull/78) fix(db): policy_answers erasure scope, FK indexes, job_queue hardening (035-037)
- [#79](https://github.com/rish106-hub/CoverSaath/pull/79) fix(auth): sign-in capacity uses live-expiry index, expires_at format check (039)
- [#80](https://github.com/rish106-hub/CoverSaath/pull/80) feat(reference): import-only reference data and IDA contract test
- [#81](https://github.com/rish106-hub/CoverSaath/pull/81) fix(db): idempotency_keys household/case scope columns for erasure (migration 038)

**Frontend**

- [#18](https://github.com/rish106-hub/CoverSaath-Frontend/pull/18) F5: PostHog analytics proxy (consent-gated, allow-listed, off by default)
- [#19](https://github.com/rish106-hub/CoverSaath-Frontend/pull/19) Demo login (read-only, synthetic, flag-gated)
- [#20](https://github.com/rish106-hub/CoverSaath-Frontend/pull/20) Demo login hardening (IP, kill switch, CodeQL hash alert)

## 2026-11-07

**Backend**

- [#57](https://github.com/rish106-hub/CoverSaath/pull/57) fix(ai): Gemini smoke test dry-run default and live-run runbook (B2 prep)
- [#58](https://github.com/rish106-hub/CoverSaath/pull/58) fix(ai): Gemini smoke test dry-run default and live-run runbook (B2 prep)
- [#59](https://github.com/rish106-hub/CoverSaath/pull/59) fix(ai): Gemini smoke test dry-run default and live-run runbook (B2 prep)
- [#60](https://github.com/rish106-hub/CoverSaath/pull/60) fix(ai): Gemini smoke test dry-run default and live-run runbook (B2 prep)
- [#61](https://github.com/rish106-hub/CoverSaath/pull/61) fix(ai): Gemini smoke test dry-run default and live-run runbook (B2 prep)
- [#62](https://github.com/rish106-hub/CoverSaath/pull/62) fix(ai): Gemini smoke test dry-run default and live-run runbook (B2 prep)
- [#63](https://github.com/rish106-hub/CoverSaath/pull/63) fix(ai): Gemini smoke test dry-run default and live-run runbook (B2 prep)
- [#64](https://github.com/rish106-hub/CoverSaath/pull/64) patch(ai-safety): branded GatedText, sealed model input, gate v10 (S2)
- [#65](https://github.com/rish106-hub/CoverSaath/pull/65) docs(security): incident response, processor register (S6)
- [#66](https://github.com/rish106-hub/CoverSaath/pull/66) fix(security): encrypt remaining sensitive columns at rest, migration 030 (D2)
- [#67](https://github.com/rish106-hub/CoverSaath/pull/67) X1: insurance-data-api audit
- [#68](https://github.com/rish106-hub/CoverSaath/pull/68) fix(ci): follow-up to Q1 (migration gate and secret scan)
- [#69](https://github.com/rish106-hub/CoverSaath/pull/69) test(ai): follow-up to B2 (review findings on the live-run prep tests)
- [#70](https://github.com/rish106-hub/CoverSaath/pull/70) fix(erasure): follow-up to S3 (review findings, cap refusal, erased-row leaks)

**Frontend**

- [#15](https://github.com/rish106-hub/CoverSaath-Frontend/pull/15) test(visual): CSS fixes from 23-route viewport sweep (F1)
- [#16](https://github.com/rish106-hub/CoverSaath-Frontend/pull/16) patch(data): persistence gaps, feature flags and conservative mock cleanup (F2, F3)
- [#17](https://github.com/rish106-hub/CoverSaath-Frontend/pull/17) patch(security): cookie hardening and Google sign-in merge (F4)

## 2026-11-06

**Backend**

- [#56](https://github.com/rish106-hub/CoverSaath/pull/56) chore(deps): bump the npm-minor-patch group with 2 updates

## 2026-11-05

**Frontend**

- [#2](https://github.com/rish106-hub/CoverSaath-Frontend/pull/2) chore(deps): Bump actions/upload-artifact from 4 to 7
- [#4](https://github.com/rish106-hub/CoverSaath-Frontend/pull/4) chore(deps): Bump actions/checkout from 4 to 7
- [#6](https://github.com/rish106-hub/CoverSaath-Frontend/pull/6) chore(deps-dev): Bump typescript from 6.0.3 to 7.0.2
- [#12](https://github.com/rish106-hub/CoverSaath-Frontend/pull/12) feat(access): prefill email and name from waitlist link
- [#13](https://github.com/rish106-hub/CoverSaath-Frontend/pull/13) feat(access): auto sign-in for waitlist links
- [#14](https://github.com/rish106-hub/CoverSaath-Frontend/pull/14) Install and Configure Vercel Web Analytics

## 2026-11-03

**Frontend**

- [#7](https://github.com/rish106-hub/CoverSaath-Frontend/pull/7) chore(deps): Bump github/codeql-action from 3 to 4
- [#8](https://github.com/rish106-hub/CoverSaath-Frontend/pull/8) chore(deps-dev): Bump eslint from 9.39.5 to 10.14.0
- [#10](https://github.com/rish106-hub/CoverSaath-Frontend/pull/10) chore: add security headers and Speed Insights
- [#11](https://github.com/rish106-hub/CoverSaath-Frontend/pull/11) feat: Google sign-in via backend identity sessions

## 2026-11-02

**Frontend**

- [#1](https://github.com/rish106-hub/CoverSaath-Frontend/pull/1) Vercel setup, security headers, CI hardening, overload protection
- [#9](https://github.com/rish106-hub/CoverSaath-Frontend/pull/9) fix: route guard, honest sign-in, mobile landing layout

## 2026-11-01

**Backend**

- [#53](https://github.com/rish106-hub/CoverSaath/pull/53) UI backend stack + E1 encryption (runs C, V1a, U11, V3a, V3b, E1)
- [#54](https://github.com/rish106-hub/CoverSaath/pull/54) Backend ops: encrypted app events, shared rate limiter and spend ledger, hot-path indexes
- [#55](https://github.com/rish106-hub/CoverSaath/pull/55) copy: confident wording in client-facing API strings

## 2026-10-29

**Backend**

- [#48](https://github.com/rish106-hub/CoverSaath/pull/48) Bump the npm-minor-patch group across 1 directory with 2 updates
- [#50](https://github.com/rish106-hub/CoverSaath/pull/50) chore(repo): README, AI.md, secret-scan config, stop hiding docs
- [#51](https://github.com/rish106-hub/CoverSaath/pull/51) Feat/supabase postgres

## 2026-10-28

**Backend**

- [#49](https://github.com/rish106-hub/CoverSaath/pull/49) feat(api): idempotent consent grants and one in-flight question per key

## 2026-10-22

**Backend**

- [#47](https://github.com/rish106-hub/CoverSaath/pull/47) test: verify backend session isolation

## 2026-10-21

**Backend**

- [#38](https://github.com/rish106-hub/CoverSaath/pull/38) feat: Harden curated source verification and reviewer authorization
- [#39](https://github.com/rish106-hub/CoverSaath/pull/39) fix: resolve CodeQL security alerts
- [#40](https://github.com/rish106-hub/CoverSaath/pull/40) Potential fix for code scanning alert no. 40: Uncontrolled data used in path expression
- [#41](https://github.com/rish106-hub/CoverSaath/pull/41) fix: close remaining CodeQL migration alerts
- [#42](https://github.com/rish106-hub/CoverSaath/pull/42) fix: suppress guarded migration CodeQL false positives
- [#43](https://github.com/rish106-hub/CoverSaath/pull/43) Potential fix for code scanning alert no. 40: Uncontrolled data used in path expression
- [#44](https://github.com/rish106-hub/CoverSaath/pull/44) Block 3 closeout: fix migration CI, signed curated approvals, byte-derived PDF text, read-only product contract
- [#45](https://github.com/rish106-hub/CoverSaath/pull/45) Block 4: household reasoning and adaptive context-gathering backend
- [#46](https://github.com/rish106-hub/CoverSaath/pull/46) Bump the npm-minor-patch group with 2 updates

## 2026-10-20

**Backend**

- [#34](https://github.com/rish106-hub/CoverSaath/pull/34) Codex/backend first layout
- [#35](https://github.com/rish106-hub/CoverSaath/pull/35) Ground claims, independent override sweep, consent-first document limit
- [#36](https://github.com/rish106-hub/CoverSaath/pull/36) Harden evidence retrieval: gateway budgets, completeness, discoverability, honest recall
- [#37](https://github.com/rish106-hub/CoverSaath/pull/37) Block 3 gap fixes: per-topic rules, rule groups A/C/G/H/I, curated so…

## 2026-10-19

**Backend**

- [#1](https://github.com/rish106-hub/CoverSaath/pull/1) Claude/happy turing omsfrt
- [#18](https://github.com/rish106-hub/CoverSaath/pull/18) Potential fix for code scanning alert no. 3: Uncontrolled data used in path expression
- [#20](https://github.com/rish106-hub/CoverSaath/pull/20) Claude/s1 pdf sandbox
- [#21](https://github.com/rish106-hub/CoverSaath/pull/21) Potential fix for code scanning alert no. 8: Database query built from user-controlled sources
- [#22](https://github.com/rish106-hub/CoverSaath/pull/22) Potential fix for code scanning alert no. 10: Improper code sanitization
- [#23](https://github.com/rish106-hub/CoverSaath/pull/23) Improve Block 1 document selection and test fixture paths
- [#24](https://github.com/rish106-hub/CoverSaath/pull/24) Potential fix for code scanning alert no. 11: Improper code sanitization
- [#25](https://github.com/rish106-hub/CoverSaath/pull/25) Fix Sarvam live page shape, add parse-accuracy eval and Gemini field …
- [#26](https://github.com/rish106-hub/CoverSaath/pull/26) Whole-document policy structuring
- [#27](https://github.com/rish106-hub/CoverSaath/pull/27) fix: close table PII leaks to Gemini and separate conflicts from variations
- [#28](https://github.com/rish106-hub/CoverSaath/pull/28) Potential fix for code scanning alert no. 23: Server-side request forgery
- [#29](https://github.com/rish106-hub/CoverSaath/pull/29) Potential fix for code scanning alert no. 32: Incomplete string escaping or encoding
- [#30](https://github.com/rish106-hub/CoverSaath/pull/30) Potential fix for code scanning alert no. 33: Server-side request forgery
- [#31](https://github.com/rish106-hub/CoverSaath/pull/31) Potential fix for code scanning alert no. 30: Double escaping or unescaping
- [#32](https://github.com/rish106-hub/CoverSaath/pull/32) Potential fix for code scanning alert no. 24: Clear-text logging of sensitive information
- [#33](https://github.com/rish106-hub/CoverSaath/pull/33) Potential fix for code scanning alert no. 22: Uncontrolled data used in path expression

## 2026-10-18

**Backend**

- [#11](https://github.com/rish106-hub/CoverSaath/pull/11) fix(db): S3.1 review hardening for PostgreSQL schema and runner
- [#12](https://github.com/rish106-hub/CoverSaath/pull/12) feat(intake): Block 1 document upload with quarantine and scanning
- [#13](https://github.com/rish106-hub/CoverSaath/pull/13) fix(db): evidence fact erasure path (S3.1 P2-2)
- [#14](https://github.com/rish106-hub/CoverSaath/pull/14) Block 1 verification: real clamd, browser fixes, Azure staging runbook
- [#15](https://github.com/rish106-hub/CoverSaath/pull/15) fix(server): return /api/v1/ready schema detail to loopback callers only
- [#16](https://github.com/rish106-hub/CoverSaath/pull/16) fix(db): forward-fix migrations for evidence fact erasure review
- [#17](https://github.com/rish106-hub/CoverSaath/pull/17) Potential fix for code scanning alert no. 2: Uncontrolled data used in path expression
- [#19](https://github.com/rish106-hub/CoverSaath/pull/19) Potential fix for code scanning alert no. 5: Uncontrolled data used in path expression

## 2026-10-16

**Backend**

- [#5](https://github.com/rish106-hub/CoverSaath/pull/5) Phase 1: workflow v6 contracts, CI security, API error hardening
- [#6](https://github.com/rish106-hub/CoverSaath/pull/6) chore(deps): bump the npm-minor-patch group with 4 updates
- [#7](https://github.com/rish106-hub/CoverSaath/pull/7) Lean AGENTS.md, architecture docs, and legacy demo API removal
- [#8](https://github.com/rish106-hub/CoverSaath/pull/8) feat(db): PostgreSQL schema foundation and Section 3 plan (S3.1)
- [#9](https://github.com/rish106-hub/CoverSaath/pull/9) Potential fix for code scanning alert no. 7: Database query built from user-controlled sources
- [#10](https://github.com/rish106-hub/CoverSaath/pull/10) Potential fix for code scanning alert no. 6: Database query built from user-controlled sources

## 2026-10-14

**Backend**

- [#2](https://github.com/rish106-hub/CoverSaath/pull/2) Claude/p0 integration
- [#3](https://github.com/rish106-hub/CoverSaath/pull/3) Phase 0 close: review 3 fixes and iteration handoff
- [#4](https://github.com/rish106-hub/CoverSaath/pull/4) fix(deps): patch source-map-js to 1.2.2 (Dependabot alert #1)
