# Chat verdict plan (2026-12-02)

Source: two live prod runs on 2026-12-01 (owner account, owner's real PDF, uploaded through the app with Playwright).
Run 1 = 10 fact questions (#313 list). Run 2 = 12 case questions, 6 English + 6 Hinglish.
Status: DRAFT. Needs owner answers on D1 and D2, then an Opus red-team against the code, before any builder starts.

## 1. Owner goal (2026-12-02)

Every answer gives:
1. A verdict first: **Yes**, **No**, or **Depends / check with your insurer** (when the documents carry a condition or are unclear).
2. The reason in one or two plain sentences, with the condition that changes the answer.
3. The page it rests on.

Example (owner's own): "Rs 9,000 a day room for 2 days, is it fully paid?" today returns "room rent at actuals".
Wanted: "**Yes.** Your room rent is covered at actuals, so there is no per-day cap on the room. Your policy schedule, page 6."

## 2. Observations from both runs

### Run results

| Run | Questions | Usable answer with source | Unclear (no yes/no) | Failed | Model calls failed | p50 / max latency |
|---|---|---|---|---|---|---|
| 1 (facts) | 10 | 5 (sum insured, room rent, PED, renewal, cataract) | 3 (maternity, co-pay, cancer) | 2 (who is covered, helpline) | 1 `model_unknown`, 1 `invalid_schema` | 4.6 s / 8.9 s |
| 2 (cases) | 12 | 4 (room rent, non-network accident, pre-hospitalisation, ambulance) | 1 likely wrong (18 lakh bill on 15 lakh cover) | 7 | 3 `model_unknown`, 2 `invalid_schema` | 7.8 s / 9.6 s |

Hinglish and English failed at the same rate (3 each in run 2). Language is not the problem; the path a question takes is.

### Failure causes (log + code evidence)

| # | Symptom | Questions | Cause | Evidence |
|---|---|---|---|---|
| F1 | Answer is a fact, not a verdict | every passing answer | Prompt `chat_answer@grounded-v7` asks for "yes, no, a number..." in the first sentence but has no verdict field; code fact answers (`buildDeterministicAnswer`) print the value only | `src/features/ai-analysis/prompt-pack.js:98-180`, `src/features/insurance-rules/chat-answer.js` |
| F2 | Case question gets "I can't decide or predict a claim" | R2 Q1 (diabetic father), Q4 (mummy cataract, kitna milega) | `CLAIM_DECISION` regex matches "will the claim be paid" / "claim milega" and returns a fixed decline with no policy content | `src/features/insurance-rules/chat-intent.js:84-91` |
| F3 | Model returns `unknown`, user sees "not in your documents" although the fact exists | R1 Q2; R2 Q5 dengue, Q7 knee (PED fact exists), Q9 day care | Story words dilute retrieval; embeddings are off (`provider_calls embed|none|provider_unavailable` x16 across both runs), so retrieval is keyword-only and the model gets lines off the topic | `chat-v1-service.js:1235` (`modelSaidUnknown` -> fixed not-found), provider_calls since T0 |
| F4 | Model reply rejected for schema | R1 Q6, R2 Q2 maternity, Q10 | `invalid_schema` on `gemini-3.6-flash`; maternity then fell to "could not find" although run 1 found the Parenthood clause | api log `chat_model_failed code=invalid_schema` x3 |
| F5 | Helpline: "Your documents don't say." | R1 Q9, R2 Q12 | The `show_contact` action (#362) lives only on the memory-first path, gated by `CHAT_MEMORY_FIRST_ENABLED` (off in prod). The model path writes the number and the guard drops it | `chat-v1-service.js:246-283, 412-413, 943`; log `chat_answer_dropped checks=no_identifier_echo` |
| F6 | "Who is covered" gets the generic help line | R1 Q2 | Upload stored 3 members (`holding_members_refreshed count=3`), but the question did not reach the member-table path; model said unknown | api log; `MEMBER_TABLE_TRACE_ID` path at `chat-v1-service.js:894` |
| F7 | Over-cap bill answer ignores the plan's restore/bonus cover | R2 Q8 | Only the base sum insured fact was used; plan bonus lines not retrieved (same root as F3) | answer text |
| F8 | Signing in again with the same name and email opens a new, empty household | run 2 setup | Sign-in is name + email with no verification, so the app cannot safely re-attach an existing household | `/signin` flow; "No policies yet" after re-sign-in |
| F9 | Noise: FE calls `structuring-runs`, gets 503 `STRUCTURING_DISABLED` | both uploads | FE calls an endpoint whose flag is off | api log |

## 3. What works, what improved

Works on prod today:
- Upload -> virus scan -> OCR -> plan match -> FSS handoff: 2/2 succeeded, plan matched by UIN, about 10 s end to end.
- Schedule facts (sum insured, room rent, PED wait, pre/post hospitalisation, renewal date) answer in 0.1 to 3 s with page citations.
- Non-network reimbursement and ambulance answers quote the right wording page.
- No timeouts in 22 questions. No false decline on plain fact questions (the #365 fix holds).

Improved since the 2026-12-01 handoff baseline:

| Metric | M4 (before) | M5 (handoff, V08 15 items) | Today run 1 | Today run 2 | How |
|---|---|---|---|---|---|
| Timeouts | 7 | 0 | 0 | 0 | Model switched 3.8 -> 3.6 flash |
| p50 latency | - | 3.8 s | 4.6 s | 7.8 s | case questions take the model path more often |
| Correct / usable | 2/15 | 7/15 (47%) | 5/10 clear (50%) | 4/12 (33%) | facts path strong; model path weak |
| Cost per question | - | $0.0027 | about $0.0022 | about $0.0033 | - |
| False declines on fact questions | 23 (round 1 of #360) | 0 | 0 | 2 (claim-shape, F2) | #365 shapes; claim shape still too wide |

Read: the system answers stored facts well and fast. It does not yet answer a real-life case, and it never gives a verdict.

## 4. Metrics to add (NPS and usage)

Today there is no per-answer feedback and no NPS. Add:

| Metric | Definition | Where | Target |
|---|---|---|---|
| Verdict rate | share of answers with yes/no/depends (not "not found", not decline) | `chat_turns` meta `verdict` | > 80% |
| Fallback rate | turns with `modelStatus` in (model_unknown, invalid_schema, dropped) | `chat_turns` meta | < 10% |
| Helpful rate | thumbs up / (up + down) on the answer card | new FE control + event | > 75% |
| Questions per active user per week | chat turns / distinct adults | PostHog | grows week on week |
| D7 return | adults who ask again 7 days after first upload | PostHog | baseline first |
| NPS | 0-10 survey after the 3rd answered question, once per user | PostHog survey | baseline first |

NPS and usage move most on: a clear verdict (F1), answering the real case (F2, F3), and not losing the account (F8).

## 5. Stages

Every stage: own branch and PR (7 headings), `node --test` on the named files only, CI `verify` green, Opus review (AI path), deploy, then replay the same 22 questions on prod with Playwright and compare.

| Stage | Fixes | Change | Files (to confirm in red-team) | Verify | Agent |
|---|---|---|---|---|---|
| S0 Measure | premise check | Replay harness: 22 questions (both runs) + 22 paraphrases on `synthetic-optima-secure-schedule.pdf` facts, stub model; record path taken per question (decline / facts / model / not-found / guard drop) on base | `scripts/live-run/` new replay file, `tests/fixtures/` corpus | prints path table; matches the prod causes above | Sonnet |
| S1 Verdict | F1 | Add `verdict: yes|no|depends|not_found` to chat_answer schema (prompt v8), first sentence starts with the verdict word; code fact answers get a verdict from the fact type (room rent "At Actuals" -> Yes, no cap; waiting period -> "Yes, after N"); FE card shows the verdict pill, reason, page. "Depends" allows "check with your insurer" | `prompt-pack.js`, `gateway-contract.js` schema, `chat-answer.js`, `chat-v1-service.js`, `contracts/answer-card.js`, FE answer card | pinned evals on the S0 corpus: every answer has a verdict; numbers still grounded | Opus design, Sonnet build |
| S2 Case questions | F2 | Claim-shaped question: answer the coverage part (verdict + reason + page), then one fixed line "The final claim decision is your insurer's." Keep the decline only for pure outcome asks with no treatment named | `chat-intent.js`, `chat-v1-service.js` | must-not-decline rows reusing every trigger word (paid, milega, kitna, approve) base vs branch | Sonnet |
| S3 Retrieval + model | F3, F4, F6, F7 | Retrieve on the classifier's `canonical_question` (story stripped) as well as the raw text; check why `embed` model is `none` on prod and turn Voyage on (owner `!` command); log which schema field fails and add a repair for that field; route "who is covered" to the member table | `chat-v1-service.js`, embed config, gateway schema check | S0 replay: model_unknown on the 7 failed cases -> answered; one paid probe then capped paid run (< $0.25) | Opus diagnose, Sonnet build |
| S4 Helpline | F5 | Serve contact questions through the contact lines and `show_contact` action without `CHAT_MEMORY_FIRST` | `chat-v1-service.js`, `tests/chat-show-contact-i362.test.mjs` | helpline question in EN and Hinglish shows the insurer number | Sonnet |
| S5 Metrics | section 4 | `verdict` + fallback reason on stored turn meta; thumbs up/down on the card; PostHog NPS survey | FE card, analytics events | events land in PostHog on prod | Sonnet |
| S6 Account recovery | F8 | Email one-time code (or magic link) so a returning user gets their household back | auth routes, FE sign-in | sign in twice -> same policies | Opus design first (security), needs D2 |

Order: S0 -> S1 + S4 (independent) -> S2 -> S3 -> S5. S6 runs on its own track after D2.

## 6. Owner decisions (2026-12-02)

- D1 (decided): policy verdict + fixed line. The verdict is about what the policy says ("Yes, your policy covers this, after the 3-year pre-existing wait (page 6)"), never about the claim outcome, and every case answer ends with "The final claim decision is your insurer's." FOR LEGAL REVIEW: that sentence is draft wording.
- D2 (decided): returning users who signed in with Google get their household back through the Google identity (the `identity-sessions` route already takes an allow-listed issuer); email users get a one-time magic link. S6 design goes to Opus first (security-sensitive).
- D3 (decided): start now with S0, then S1 + S4. Opus red-team on this plan before any builder starts.
- D4 (decided 2026-12-02): an uploaded-schedule fact not yet confirmed backs a verdict "Yes, as printed on your schedule (page N)". Needs ADR 0045 (supersedes ADR 0036 D6 for this case only) and a security re-review of guard C9 before S1 ships.
- D5 (decided by main thread, reversible): contact and "who is covered" answers in S4 go behind a new narrow flag `CHAT_CONTACT_MEMBERS_ENABLED` (default off, on in prod after deploy), not the whole memory-first flag. ADR note required.
- Prod chat flags read on host 2026-12-02 (names on/off only): CHAT_ROUTER_ENABLED=true; CHAT_QUESTION_BANK_ENABLED, CHAT_DIGEST_ENABLED, CHAT_MEMORY_FIRST_ENABLED, CHAT_STAGE_EVENTS_ENABLED unset (off).

Red-team corrections: see `chat-verdict-2026-12-02-redteam.md` (S1 reuses the existing answer-card verdict set by code, no model schema field; F6 cause is member rows stored as `read`; S4 gate at `chat-v1-service.js:938`; S0 extends `scripts/lib/chat-quality-harness.mjs`).
