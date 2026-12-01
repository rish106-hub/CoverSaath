# S1 Verdict: design and task split (2026-12-02)

Status: DRAFT, ready for builders once the owner answers the two open questions at the end (both have a pinned default, so builders do not need to wait). The decision record is ADR 0045 (`docs/reference/adr/0045-verdict-on-as-printed-schedule-facts.md`). Parent plan: `chat-verdict-2026-12-02.md`, S1 row. Red-team: `chat-verdict-2026-12-02-redteam.md`, "S1 Verdict" FILES.

End user: an Indian family member asking in English or Hinglish, for example "Rs 9,000/day room for 2 days, full paid hoga?". They want: "Yes. Your room rent is covered at actuals, so there is no per-day cap on the room. As printed on your policy schedule, page 6." followed by "The final claim decision is your insurer's."

## Context

- Base measurement (2026-12-02, this worktree, `scripts/eval-chat-paths.mjs` plus a card probe, stub model `ok`, no network): all 44 corpus rows carry card verdict `unknown`. Paths: model+router 17, model 12, not-found+router 7, decline-claim-decision 4, facts 2, facts+router 2.
- Under the pinned question-shape rule (section 2), 20 of the 44 rows are coverage yes/no questions. Three of them hit the claim-decision decline, which S1 leaves alone (S2 changes it). That leaves **17 verdict-eligible rows in S1**. The other 24 rows are value, contact, member or process questions, and they must keep their answers byte for byte.
- The harness's own facts are only `sum_insured`, `policy_period`, `waiting_initial` and `waiting_ped` (`tests/fixtures/chat-quality/optima-like-pack.mjs:108-111`), and its `ownFactSources` returns an empty map (`scripts/lib/chat-quality-harness.mjs:124`), so it has no page. A "Yes" or "No" from the schedule therefore needs a second fact set with pages (arm B, task T0).

## Decision

### 1. Where the verdict comes from

```
question --(verdict-question.js)--> verdict-shaped?  no  -> today's answer, no lead
                                         | yes
fact-verdict.js over context facts of the ONE topic group -> decided (covered / not_covered / depends)?
     | yes: code answer = "<reason>. <source sentence>."   model NOT called   rule result fact_verdict:<factId>
     | no : today's path (model, insurer quotes, planner, fact lines); if status is evidence_found
     |      -> rule result answer_depends:<turn> with verdict depends (the model's leading yes/no word is removed)
card builder: lead = ANSWER_CARD_VERDICT_LEADS[final verdict]; answer = lead + " " + text (+ claim line)
guard (C9 as amended) -> released card; the service streams and stores guarded.card.answer
```

### 2. Question shape (new `src/features/insurance-rules/verdict-question.js`, pure)

The rule tests the last sentence of the question (split on `(?<=[.?!])\s+`, last non-empty part), after NFKC normalisation. Pinned regexes, taken from the probe that produced the 20/44 count:

```js
const EN_OPENER = /(?:^|[,;]\s*)(?:(?:and|so|but|also|then)\s+)?(?:is|are|does|do|did|will|would|can|could|shall|am|has|have)\b/i;
const HI_MARKER = /\bkya\b|\b(?:hoga|hogi|honge|milega|milegi|milenge)\s*(?:kya\s*)?[?.!]*\s*$|\b(?:hota|hoti)\s+hai\b/i;
const VALUE = /\bkya\s+hai\b|\bprocess\b|\bnumber\b|\bhelpline\b|\b(?:what|which|when|where|who|how|kitn[aie]|kab|kaun|kahan|kaise|kis|kisko)\b/i;
const COVER = /\bcover(?:s|ed|age)?\b|\binclud\w*|\bpa(?:y|ys|id|yable)\b|\breimburs\w*|\bmil(?:ega|egi|enge)\b|\bclaim\b/i;
const INVERT = /\bexclu\w*|\bnot\s+(?:covered|payable|paid|included)\b|\bcover\s+nahi\b|\bnahi\s+(?:milega|hoga)\b/i;
const LIMIT = /\bco-?\s?pay\w*|\bdeductible\b|\bhissa\b|\bkhud\b|\bjeb\b|\bown\s+pocket\b|\bwaiting\b|\bsub-?\s?limit\b|\bcap\b|\blimit\b/i;
export const isVerdictQuestion = q => { const a = lastAsk(q); return (EN_OPENER.test(a) || HI_MARKER.test(a)) && !VALUE.test(a) && COVER.test(a) && !INVERT.test(a) && !LIMIT.test(a); };
// D6 claim line: a verdict question that also names a claim, payment or reimbursement (whole question).
const CLAIM_SHAPE = /\b(?:claims?|paid|pays?|payable|reimburs\w*|settle\w*|approv\w*|mil(?:ega|egi|enge)|de(?:ga|gi))\b/i;
export const isClaimShaped = q => CLAIM_SHAPE.test(String(q ?? '').normalize('NFKC'));
// Cross-cutting money conditions apply only to a "fully paid" question.
export const FULL_ASK = /\b(?:full|fully|whole|entire|complete|poora|pura|poori|puri|100\s*%)\b/i;
```

Pinned rows: the `V` rows of the 2026-12-02 probe (verdict corpus) plus these. Shaped: "Rs 9,000/day room for 2 days, full paid hoga?", "papa ka diabetic foot ulcer cover hoga?", "Is knee replacement covered from day one?". Not shaped: "Is cosmetic surgery excluded?", "Is there a waiting period for cataract?", "Is there any co-payment?", "Claim file karne ka process kya hai aur insurer ka helpline number kya hai?", "Does the policy pay for a single room stay, and is there a daily cap?". That last one has the limitation word "cap". This is a known miss, kept on purpose: no lead is better than a wrong lead.

The service calls `isVerdictQuestion(asked) || isVerdictQuestion(declineAsked)` (`chat-v1-service.js:973`, `:975`).

### 3. Verdict derivation table (new `src/features/insurance-rules/fact-verdict.js`, pure)

Inputs: `{ question, topicGroups, facts, conflictKeys, places, today, beyondFacts }`. `topicGroups` and `beyondFacts` are the values the service already computes (`chat-v1-service.js:1019`, `:1042`); `facts` is `context.facts`, and `places` is `context.places`.

Output: `null` (no decision), or `{ ruleResult: { ruleResultId: 'fact_verdict:<first input factId>', verdict, values, inputs }, text, factsUsed }`. Here `text` is `<reason>. <source sentence>.` with no lead.

The module decides only when there is exactly one topic group and the question is verdict-shaped. For any key in `conflictKeys` it returns null. Values in a rule result use the guard's shapes: `{ kind: 'money', amountMinor }`, `{ kind: 'duration', days }`, `{ kind: 'date', iso }`, `{ kind: 'percent_bps', value }`.

Money is printed with `formatFactValue` (`INR 10,000`). Dates are printed as `D Mon YYYY`, the same format as the guard's `formatIsoDate` (`chat-answer-guard/index.js:43-46`). Amount asked:

- per day (room and ICU): `/(?:rs\.?|₹|inr)?\s*(\d[\d,]*)\s*(?:\/-)?\s*(?:\/|per|a|an|each|every|prati)\s*(?:day|din|night)\b/i`, value at least 100 rupees;
- per event (ambulance): one `(?:rs\.?|₹|inr)\s*(\d[\d,]*(?:\.\d+)?)\s*(lakh|lac|k)?` match.

If two different amounts match, there is no amount. All reason strings are FOR LEGAL REVIEW.

| Topic group (`TOPIC_RULES` keys) | Fact and value | Extra condition | Verdict | Reason (code template, no full stop) |
|---|---|---|---|---|
| room (`room_rent_text`, `room_rent_limit`, `room_category`) | `room_rent_text` whole value in NO_CAP = `at actuals`, `actuals`, `actual`, `no limit`, `no cap`, `no capping`, `no sub-limit`, `no sub limit`, `any room`, `up to sum insured`, `upto sum insured` (lower-cased, punctuation stripped) | none. Room rent does not depend on the story ("story-insensitive") | covered | actuals forms: `Your room rent is covered at actuals, so there is no per-day cap on the room`; other forms: `Your policy schedule prints no per-day cap on room rent` |
| room | `room_rent_limit` money cap per day | per-day amount asked, at or below the cap | covered | `Your room rent limit is ${cap} a day, which covers the daily amount you named` |
| room | `room_rent_limit` | amount asked above the cap | depends | `Your room rent is capped at ${cap} a day, which is less than the daily amount you named` |
| room | `room_rent_limit` | no amount asked | depends | `Your room rent is covered up to ${cap} a day` |
| room | `room_rent_text` any other text | none | depends | `Your policy schedule prints the room rent limit as "${text cut to 80 characters at a word}"` |
| room | `room_category` | none | depends | `Your policy schedule covers this room category: ${value}` |
| room | both a NO_CAP text and a money cap held | the two disagree | depends | the money-cap reason |
| ICU (`icu_limit`, `icu_limit_text`) | same rules as room | same | same | the same templates with `Your ICU charges` / `ICU charge limit` in place of the room words |
| ambulance (`ambulance_limit`) | money cap | amount asked at or below the cap / above it / none | covered / depends / depends | `Your ambulance cover is ${cap}, which covers the amount you named` / `Your ambulance cover is capped at ${cap}, less than the amount you named` / `Your ambulance cover is up to ${cap}` |
| initial, preexisting, specific, maternity waits (`waiting_initial`, `waiting_ped`, `waiting_specific`, `waiting_maternity`) | days > 0 | day-one question (`DAY_ONE_QUESTION`, `fact-answer-phrases.js:50`, now exported) | not_covered | ped: `Cover for pre-existing diseases starts only after a ${d}-day (${y}-year) waiting period` (years only when whole, as `fact-answer-phrases.js:57-64`); initial: `Cover starts only after a ${d}-day initial waiting period`; maternity: `Maternity cover starts only after a ${d}-day waiting period`; specific: `Cover for the named diseases and procedures starts only after a ${d}-day waiting period` |
| same | days > 0 | not a day-one question. A waiting period on its own never makes something covered | depends | `Your policy has a ${d}-day waiting period for ${topic}`, plus `; counted from the policy start on your schedule, it ${ends\|ended} on ${date}` when `start_date` or `policy_period.startIso` is held (`addCalendarDays`, `ped-waiting.js:24`) |
| maternity (`maternity_covered`, `waiting_maternity`) | `maternity_covered` true | no wait held, or the wait has ended, and `!beyondFacts` | covered | `Your policy schedule lists maternity as covered` |
| maternity | `maternity_covered` true | wait held and not ended (or no start date) | depends | `Your policy schedule lists maternity as covered after a ${d}-day waiting period` plus the ends-on clause |
| day care, mental health, restoration, cashless at non-network (`day_care_covered`, `mental_health_covered`, `restoration_available`, `cashless_non_network`) and maternity | bool true | `!beyondFacts` (the question names nothing beyond the category) | covered | `Your policy schedule lists ${topic} as covered` |
| same | bool true | `beyondFacts` (a named treatment or story; category facts depend on the story) | depends | `Your policy schedule lists ${topic} as covered; whether this exact treatment is included is set out in your policy wording` |
| same | bool false | none | not_covered | `Your policy schedule lists ${topic} as not covered` |
| any decided `covered` above | plus `copay_percent` or `copay_zone_percent` above 0, or `deductible` above 0, held in context | `FULL_ASK` matches | depends | `${reason}, but you pay ${n}% of each claim yourself as co-payment` or `${reason}, but the first ${amount} of a claim is yours to pay as a deductible`. Co-pay wins over the deductible; that fact is added to the inputs |
| sum insured, sub-limit, co-pay, deductible as the topic; clauses, exclusions, AYUSH text; any other key | none | none | null | no code verdict. If the answer is `evidence_found`, it gets `answer_depends` |
| nothing found | none | none | null | no lead; today's not-found text |

Topic words (`${topic}`): maternity → `maternity`, day care → `day-care procedures`, mental health → `mental health treatment`, restoration → `restoring the sum insured after it is used up`, cashless → `cashless treatment at non-network hospitals`, ped → `pre-existing diseases`, initial → `the first days of cover` (initial wait reason only), specific → `the named diseases and procedures`.

**Tier gate, applied inside `fact-verdict.js` before returning.** It mirrors C9, so the guard does not need to downgrade in normal operation. A `covered` or `not_covered` verdict becomes `depends`, with the same reason and a source sentence from the real tier, unless every input fact meets one of these:

- (a) status `user_confirmed` or `reviewed_reference`, or
- (b) tier `own_pdf`, status `extracted_unverified`, `places.get(id)` has an integer page of 1 or more and a non-empty quote, the quote holds the value, and no other fact in `facts` has the same key with a different value. The quote holds the value when: `quoteHoldsValue` passes for money, duration and percent; for NO_CAP text, the quote contains the matched phrase; for a bool, the quote contains the stem (`/maternity|delivery/i`, `/day\s*-?\s*care/i`, `/mental/i`, `/restor|recharge|reinstat|refill/i`, `/cashless/i`).

`checkWithInsurer` is true for every unreviewed product_term (collate.js:193), so as-printed own readings are exempt; insurer-tier facts still need it false.

Inputs passing through (b) carry `{ factId, status, tier: 'own_pdf', basis: 'as_printed', page }`. All other inputs carry `{ factId, status, tier }`.

### 4. Text templates

Every code verdict answer has the form `<Lead> <reason>. <source sentence>.` The claim line is added when D6 applies.

- Lead: added by the card builder only (`ANSWER_CARD_VERDICT_LEADS`, new in `src/contracts/answer-card.js`, FOR LEGAL REVIEW): `{ covered: 'Yes.', not_covered: 'No.', depends: 'Depends - check with your insurer.', partly_covered: 'Depends - check with your insurer.' }`. `unknown` has no lead.
- Source sentence (`fact-verdict.js`), chosen by the tier and status of the first input:
  - `own_pdf` + `extracted_unverified`: `As printed on your policy schedule, page ${p}` (several distinct pages: `pages ${a} and ${b}`, at most 2; no page, which only happens on depends: `As printed on your policy schedule`);
  - `user_confirmed`: `As confirmed by you`;
  - `reviewed_reference`: `From the insurer's published terms` + `, page ${p}` when a page is known;
  - `ida_wording` + `extracted_unverified`: `From the insurer's wording` + `, page ${p}`.
- Claim line: `FINAL_CLAIM_DECISION_LINE = "The final claim decision is your insurer's."` (new in `src/contracts/answer-card.js`, FOR LEGAL REVIEW). It goes in `card.claimNote` and at the end of `card.answer` after `\n\n`.
- Model answers: `text = stripLeadingYesNo(model.text)`. `stripLeadingYesNo` removes `^(?:yes|no|haan|nahi|nahin)\b[\s,.:;—–-]*` (case-insensitive) and capitalises the next letter. The model headline is not used (`headline: null`), so the card headline is the first sentence of the stripped body. The lead comes from the `answer_depends` rule.
- Insurer-quote answers (`insurerPassageAnswer`, `chat-v1-service.js:212-221`) get a new option `{ verdictLead: true }`. With it, the B6 polarity sentence uses a reason form: `The insurer's wording lists this as an exclusion (page N).` and `The insurer's wording lists this as an exclusion, with exceptions in the insurer's wording (page N).` (new exports in `yes-no-polarity.js`; `polarityLine` also returns `reason`). Without the option, the output is byte-identical (`tests/yes-no-polarity.test.mjs:46-53`).

Worked example, arm B (the owner's case). The text is `Yes. Your room rent is covered at actuals, so there is no per-day cap on the room. As printed on your policy schedule, page 6.\n\nThe final claim decision is your insurer's.` The card has:

- `verdict: 'covered'`, `ruleResultId: 'fact_verdict:<id>'`;
- `headline: 'Your room rent is covered at actuals, so there is no per-day cap on the room.'` (77 characters);
- `claimNote` set to the claim line;
- `sources[0]` = `{ tier: 'own_pdf', status: 'extracted_unverified', page: 6, quote: 'Room Rent: At Actuals', label: 'Read from your policy schedule, not yet confirmed by you' }`;
- `actions[0]` = `{ kind: 'answer_question', label: 'Is this right?', factId }`.

### 5. Where it plugs in (file:function:line, current tree)

| Step | Place | Change |
|---|---|---|
| Switch | `chat-v1-service.js:createChatV1Service`, next to `memoryOn` `:412-413` | `const verdictOn = () => env.CHAT_VERDICT_ENABLED === 'true';` |
| Shape | after `declineAsked` `:975` | `const verdictAsk = verdictOn() && (isVerdictQuestion(asked) \|\| isVerdictQuestion(declineAsked));` |
| Code verdict | after `factsAnswerAll` `:1214-1215` | `const codeVerdict = verdictAsk && intent !== 'procedure_planning' && holdingLines.length === 0 && memoryAnswer === null && !digestAnswer ? factVerdict({ question: asked, topicGroups, facts: context.facts, conflictKeys, places: context.places, today: clock().toISOString().slice(0, 10), beyondFacts }) : null;` |
| Skip model | model gate `:1222` | add `&& !codeVerdict` |
| Code text | `:1237-1239` | when `codeVerdict`: `text = codeVerdict.text; usedFacts = codeVerdict.factsUsed; showInsurerDeterministic = false;` |
| No stray clauses | `shownOwnClauses` `:1276` | `codeVerdict ? []` : today's expression |
| Insurer quotes | `insurerDeterministic` `:1192` | pass `verdictLead: verdictAsk` to `insurerPassageAnswer` |
| Model text | after `text = model.text` (`:1248`) | `if (verdictAsk) text = stripLeadingYesNo(text)` before `insurerModelAnswer` framing |
| Rule results and lead | `guardTurnAnswer` call `:1328` | `ruleResults: [...(memoryAnswer?.ruleResults ?? []), ...verdictRules]`, where `verdictRules = codeVerdict ? [codeVerdict.ruleResult] : verdictAsk && memoryAnswer === null && holdingLines.length === 0 ? [{ ruleResultId: 'answer_depends:turn', verdict: 'depends', values: [], inputs: [] }] : []`; `verdictLead: verdictAsk`; `claimNote: verdictAsk && isClaimShaped(asked)`; `headline: verdictAsk ? null : <today's expression>` |
| One text everywhere | right after the guard call `:1328-1332` | `if (verdictAsk && guarded.released) text = guarded.card.answer;` (the drop branch already does this) |
| Card builder | `chat-answer-card.js:buildTurnCardDraft` `:101`, verdict `:140-150`, card `:145-162` | new params `verdictLead = false`, `claimNote = false`. Headline and explanation are split from `text` as today. When `verdictLead` is set and the backing verdict is not `unknown`: `answer = \`${ANSWER_CARD_VERDICT_LEADS[verdict]} ${text}\``. When `claimNote` is set and the verdict is not `unknown`: `card.claimNote = FINAL_CLAIM_DECISION_LINE` and `answer += \`\n\n${FINAL_CLAIM_DECISION_LINE}\``. A card with neither keeps its exact shape (no `claimNote` key) |
| `guardTurnAnswer` | `chat-answer-card.js:170-179` | pass the two params through. The headline retry keeps them |
| Guard C9 | `chat-answer-guard/index.js:downgradeIfUnverified` `:187-203` | ADR 0045 D5 (the predicate is below). On a pass through as-printed, add the "Is this right?" action. On a downgrade, rewrite the lead prefix of `answer` from the old verdict's lead to the `depends` lead |
| Guard texts | `cardTexts` `:107-114` | push `card.claimNote` when it is a string (C5/C6/C7/C10 cover it) |
| Contract | `answer-card.js:validateAnswerCardShape` `:43` | optional `claimNote`: when present it must `===` `FINAL_CLAIM_DECISION_LINE`, otherwise the error is `claim_note` |
| Shared helper | `chat-v1-service.js:quoteHoldsValue` `:390-405` | move it unchanged to `src/features/insurance-rules/quote-holds-value.js`, and import it back in the service |

C9 predicate (only `index.js` changes):

```js
const asPrinted = (card, rr, i) => typeof card.ruleResultId === 'string' && card.ruleResultId.startsWith('fact_verdict:')
  && (card.verdict === 'covered' || card.verdict === 'not_covered')
  && i?.basis === 'as_printed' && i.tier === 'own_pdf' && i.status === 'extracted_unverified'
  && typeof i.factId === 'string' && i.factId.length > 0 && Number.isInteger(i.page) && i.page >= 1
  && (card.sources ?? []).some(s => (s.factIds ?? []).includes(i.factId) && s.tier === 'own_pdf' && s.status === 'extracted_unverified'
      && s.page === i.page && typeof s.quote === 'string' && s.quote.length > 0 && s.label === OWN_UNCONFIRMED_CHIP);
// unverified = inputs failing BOTH VERIFIED_STATUSES and asPrinted; as-printed passes collect their factIds for the "Is this right?" action.
```

`OWN_UNCONFIRMED_CHIP` is imported from `../insurance-rules/fact-source-label.js` (feature-to-feature imports are allowed by `scripts/check-architecture.mjs`).

### 6. FE contract

- No new top-level SSE key: `card` already carries `verdict` (`answer-card.js:5`), and `src/contracts/chat.js` does not change.
- Additive: the optional `card.claimNote` (a fixed string), the exported `ANSWER_CARD_VERDICT_LEADS`, and `FINAL_CLAIM_DECISION_LINE`. When the switch is on, `card.answer` starts with the lead, and `card.headline` is the reason sentence without the lead.
- Pill mapping for the website: `covered` → Yes, `not_covered` → No, `depends` / `partly_covered` → Depends, `unknown` → no pill. The existing fixture `tests/fixtures/fe-contract/chat-sse/v1/turn-waiting-period.json` is a value question and stays byte-identical. T5 adds a real-route fixture for a verdict turn.
- The pill UI is a separate task in the sibling website repository (follow-up F-W1, not here).

### 7. S2 hook

S2 only narrows `CLAIM_DECISION` (`chat-intent.js:85-90`) and its four call sites. Once a claim-shaped question is no longer declined, it reaches the code above unchanged and gets the verdict, the lead and `claimNote`, because `isClaimShaped` already covers "paid", "milega" and "claim". S2 adds no new verdict, field or template.

## Options considered

- **Model-written verdict** (prompt v8 plus a schema field): rejected. It breaks the authority invariant and the exact-key validator; see ADR 0045.
- **Lead inside the code text before the card builder** (the service writes "Yes." itself): rejected. A C9 downgrade would leave "Yes." in the streamed text while the card says `depends`. Deriving the lead in the builder from the final verdict, with a guard rewrite on downgrade, keeps one source of truth.
- **No switch, ship straight on**: rejected. About 60 test files hold verdict-shaped questions (scan of `tests/` on 2026-12-02), and several ban "check with your insurer" outright (`tests/chat-r3-fixes.test.mjs:35`, `tests/chat-family-pipeline.test.mjs:35`, `tests/unchecked-insurer-facts.test.mjs:206-208`, `tests/unchecked-insurer-chat.test.mjs:97`, `tests/chat-wording-sync.test.mjs:283,338`). The switch keeps all of them green unchanged and gives a one-line rollback.

## Consequences

- With the switch on in arm A (harness facts, no schedule pages), all 17 eligible rows answer `Depends - check with your insurer.`. Arm B (synthetic schedule with pages) adds the `Yes` / `No` answers. Real `Yes` / `No` rates depend on what production schedules print. Measure after deploy with the S0 replay plus the 22 production questions.
- Residual risk R1: a room-rent `Yes` does not check whether the stay itself is excluded or in a waiting period. Contained by the claim line and S3; never on value questions.
- Residual risk R2: the shape rule misses compound questions that have a limitation word ("…and is there a daily cap?"). They get no lead, which is safe.
- Not in S1: the member and memory paths (the card verdict already comes from PED rules; no lead text), the digest path (switch off in production; follow-up F-D1, a one-line reuse of `verdictRules`), and S5 logging of the verdict.
- `.env.example` is not edited by any builder (AGENTS.md: never read `.env*`). The main thread decides whether a commented `CHAT_VERDICT_ENABLED` line is added.

## Task split

Order: T0 → (T1 ∥ T2) → T3 → T4 ∥ T5 → T6 (optional). T7 runs only if the owner answers "keep No" to Q2. An Opus read-only review runs after T1 and after T3 (security plus AI path), each on its own commit.

- [ ] T0 Evals first: S1 eval test, verdict fact fixture, flag-off snapshot (fails on base, committed before T1) | tests, scripts/lib | `tests/chat-verdict-s1.test.mjs`, `tests/fixtures/chat-quality/verdict-facts-v1.mjs`, `tests/fixtures/chat-quality/verdict-flag-off-v1.json`, `scripts/lib/chat-quality-harness.mjs` | sonnet
- [ ] T1 Contract leads and claimNote, card builder lead, guard C9 as-printed and lead rewrite | contracts, chat-answer-guard, backend/services | `src/contracts/answer-card.js`, `src/backend/services/chat-answer-card.js`, `src/features/chat-answer-guard/index.js`, tests below | sonnet build, opus review
- [ ] T2 Pure rules: question shape, fact verdict table, shared quote check, polarity reason form | insurance-rules | `src/features/insurance-rules/verdict-question.js`, `fact-verdict.js`, `quote-holds-value.js`, `fact-answer-phrases.js`, `yes-no-polarity.js`, tests below | sonnet
- [ ] T3 Wire the switch into the chat turn; eval runner arms; flag table | backend/services, scripts | `src/backend/services/chat-v1-service.js`, `scripts/eval-chat-paths.mjs`, `docs/STATE.md`, tests below | sonnet build, opus review
- [ ] T4 Live scorer: strip the Depends lead and claim line before polarity scoring | scripts/live-run | `scripts/live-run/v08-score.mjs`, `tests/eval-v08-scorer.test.mjs` | sonnet
- [ ] T5 FE contract fixture for a verdict turn (real route, switch on) and contract doc | tests, docs/build | `tests/fe-contract-fixtures.test.mjs`, new `tests/fixtures/fe-contract/chat-sse/v1/turn-verdict-day-one.json`, `docs/build/fe-backend-contract-2026-12.md` | sonnet
- [ ] T6 (optional, own PR) Room topic from "Rs N/day room" phrasing | insurance-rules | `src/features/insurance-rules/chat-intent.js`, `tests/chat-quality-intent.test.mjs`, `tests/chat-intent-topics.test.mjs` | sonnet
- [ ] T7 (only if Q2 = keep No) B6 coded exclusion as card `not_covered` | insurance-rules, guard | `yes-no-polarity.js`, `chat-v1-service.js`, `chat-answer-guard/index.js` + tests | opus design delta below, sonnet build

### T0 Evals (written from this doc; no src change)

- FILES (write): `tests/chat-verdict-s1.test.mjs`; `tests/fixtures/chat-quality/verdict-facts-v1.mjs`; `tests/fixtures/chat-quality/verdict-flag-off-v1.json`; `scripts/lib/chat-quality-harness.mjs`.
- Harness change (opt-in, so every existing caller stays byte-identical):
  - each `ownFacts` entry may carry `page` and `quote`, and `ownFactSources` returns `Map('fact-<i>' → { documentId: DOCUMENT, page, quote })` for entries that have them;
  - new option `clock` (the family clock still wins when `family` is true).
- Fixture `verdict-facts-v1.mjs` (synthetic). Every entry is own tier:

  | Key | Value | Page | Quote |
  |---|---|---|---|
  | `sum_insured` | 10,00,000 | 1 | `Sum Insured: Rs. 10,00,000` |
  | `policy_period` | 2026-01-01 to 2026-12-31 | 1 | `Period of Insurance: 01/01/2026 to 31/12/2026` |
  | `room_rent_text` | `At Actuals` | 6 | `Room Rent: At Actuals` |
  | `maternity_covered` | true | 6 | `Maternity Cover: Yes` |
  | `waiting_maternity` | 730 days | 6 | `Maternity waiting period: 730 days` |
  | `waiting_initial` | 30 days | 6 | `Initial waiting period: 30 days` |
  | `waiting_ped` | 1095 days | 6 | `Pre-existing disease waiting period: 1095 days` |
  | `day_care_covered` | true | 6 | `Day Care Procedures: Covered` |

  Clock: `2026-12-02T09:00:00Z`.
- EVALS (pins):
  1. Shape: `isVerdictQuestion` over the 44 corpus rows gives exactly the 20 `V` rows of section 2, plus the extra pinned rows.
  2. Flag off: all 44 answers and cards (stub `ok`, default harness) deep-equal `verdict-flag-off-v1.json`. The snapshot is captured on base in T0 before any src edit. It is an identity pin, not a quality pin.
  3. Arm A, flag on (`env.CHAT_VERDICT_ENABLED = 'true'`), default facts: the 17 eligible rows have `card.verdict === 'depends'` and an answer that starts with `Depends - check with your insurer. `. Each of the 24 non-verdict rows and the 3 declined rows deep-equals its flag-off answer and card in the same run. No row has `chat_answer_dropped` that did not have it flag-off.
  4. Arm B, flag on, verdict facts plus clock:
     - the room-rent row equals the worked example of section 4 exactly (text and card fields);
     - "Is maternity covered?" is `depends` with reason `Your policy schedule lists maternity as covered after a 730-day waiting period; counted from the policy start on your schedule, it ends on 1 Jan 2028`;
     - "Is knee replacement covered from day one?" (extra row) is `No.`, with no model call and an empty `sent`;
     - the day-care row (`My son had a day-care chemotherapy session…`) is `depends` with the "whether this exact treatment" reason.
  5. Arm B with the room quote changed to `Room Rent: Category A` (the value no longer in the quote), or with the page removed: the room row is `depends`, never `Yes.`.
  6. Arm B with `copay_percent` 20% (own, p6, quote `Co-payment: 20%`): the room row is `depends` with `…, but you pay 20% of each claim yourself as co-payment`.
  7. "check with your insurer" appears in a flag-on answer only as the exact lead at index 0, never in `headline`, `explanation` or any model text.
  8. A stub model answer `Yes, it is covered.` on a verdict row gives `Depends - check with your insurer. It is covered.`
  9. Non-owner (`mayReadHoldingFacts` false): no `fact_verdict:` rule and no `Yes.`/`No.` on any row.
- PASS: T0 tests fail on base only on the new pins (2 passes on base). FAIL: a pin cannot be written from this doc → stop and report the line.

### T1 Contract, card builder, guard

- FILES (edit): `src/contracts/answer-card.js`, `src/backend/services/chat-answer-card.js`, `src/features/chat-answer-guard/index.js`.
- Tests (write): `tests/answer-card.test.mjs` (`claimNote` valid and invalid; leads map closed over every `ANSWER_CARD_VERDICTS` value), `tests/chat-answer-card.test.mjs` (lead from backing verdict only; no lead on `unknown`; no `claimNote` key when off; headline excludes the lead), `tests/chat-answer-guard.test.mjs` (C9 matrix below).
- Must stay green unchanged (they import the touched modules): `tests/chat-answer-fact-lines.test.mjs`, `tests/chat-conflict-choices.test.mjs`, `tests/chat-no-call-insurer-rm45.test.mjs`, `tests/chat-prompt-v6.test.mjs`, `tests/chat-quality-intent.test.mjs`, `tests/chat-r3-fixes.test.mjs`, `tests/chat-r3b-fixes.test.mjs`, `tests/chat-show-contact-i362.test.mjs`, `tests/fact-answer-phrases.test.mjs`, `tests/guard-false-positives-w5.test.mjs`, `tests/source-view.test.mjs`, `tests/unchecked-insurer-facts.test.mjs`, `tests/chat-memory-first.test.mjs`, `tests/evidence-span.test.mjs`, `tests/insurer-contact.test.mjs`, `tests/quote-window.test.mjs`, `tests/insurer-wording-ranked.test.mjs`, `tests/log-levels-201.test.mjs`, `tests/policy-md-insurer-tier.test.mjs`, `tests/number-format-golden.test.mjs`; scripts `scripts/eval-chat-quality.mjs`, `scripts/live-run/v08-score.mjs`. The existing C9 pins `tests/chat-answer-guard.test.mjs:201-221`, `:244-257` keep passing as written.
- Closed registries: `ANSWER_CARD_VERDICTS` unchanged; `GUARD_CHECK_IDS` (`index.js:10-22`) unchanged; `RETRYABLE_GUARD_CHECKS` (`src/shared/logging/logger.js:44`) unchanged; `src/contracts/index.js:14` re-exports everything, so no edit.
- C9 test matrix: loop over every `ANSWER_CARD_SOURCE_TIERS` × `ANSWER_CARD_SOURCE_STATUSES` × basis (`as_printed`, none) × verdict (`covered`, `not_covered`, `partly_covered`). Only `own_pdf` / `extracted_unverified` / `as_printed` / `covered|not_covered` with a matching source keeps the verdict. Separate rows for: wrong rule id prefix (`ped_waiting:`), page mismatch, label `Not confirmed`, missing source, empty inputs, a mixed verified + as-printed pass, and a lead rewrite on downgrade (`Yes. …` → `Depends - check with your insurer. …`).
- Fence: no other src file.

### T2 Pure rules

- FILES (write): `src/features/insurance-rules/verdict-question.js`, `src/features/insurance-rules/fact-verdict.js`, `src/features/insurance-rules/quote-holds-value.js` (copy of `chat-v1-service.js:390-405`, exported; the service switch-over is T3).
- FILES (edit): `src/features/insurance-rules/fact-answer-phrases.js` (export `DAY_ONE_QUESTION` only), `src/features/insurance-rules/yes-no-polarity.js` (add the reason-form exports and the `reason` field; existing `text` byte-identical).
- Tests (write): `tests/verdict-question.test.mjs`, `tests/fact-verdict.test.mjs`. The latter loops over every key the table names and every status in `ANSWER_CARD_SOURCE_STATUSES` and tier; it covers every row of the table, the tier gate, conflict keys, two holdings that disagree, the amount parse (`Rs 9,000/day`, `9000 a day`, `2 days` not an amount, two amounts → none), a guard-release check of each template through `guardTurnAnswer` (numbers grounded, no banned phrase), and adversarial shapes that must give no verdict.
- Tests (edit): `tests/yes-no-polarity.test.mjs` (the reason form; old text unchanged). `tests/fact-answer-phrases.test.mjs` must stay green.
- Fence: no service or guard edits.

### T3 Wire the switch

- FILES (edit): `src/backend/services/chat-v1-service.js` (every row of section 5's plug table that is in the service, plus the `quoteHoldsValue` import swap), `scripts/eval-chat-paths.mjs`, `docs/STATE.md` (flag table row after `:57`: `CHAT_VERDICT_ENABLED` | Code-owned verdict lead on coverage yes/no answers (ADR 0045)).
- `scripts/eval-chat-paths.mjs`:
  - `replayCorpus({ mode, corpus, env = {}, facts = null, clock = null })` merges `env` over `corpus.flags`;
  - CLI `node scripts/eval-chat-paths.mjs [--verdict] [--facts verdict-v1]`, written in the header usage line. With no flags the output is unchanged;
  - adds a `verdict` column and a summary line `verdict-shaped: N, with lead: M, yes: a, no: b, depends: c`.
  The corpus `flags` key set stays as it is (`tests/chat-paths-replay.test.mjs:10` pins it).
- Tests: `tests/chat-verdict-s1.test.mjs` (from T0) passes.
- Must stay green unchanged:
  - every importer of `chat-v1-service.js`: `tests/chat-off-topic-citation.test.mjs`, `tests/chat-digest.test.mjs`, `tests/chat-memory-first.test.mjs`, `tests/chat-quality-answers.test.mjs`, `tests/chat-show-contact-i362.test.mjs`, `tests/chat-model-failure-code-t39.test.mjs`, `tests/chat-no-call-insurer-rm45.test.mjs`, `tests/chat-procedure-wording.test.mjs`, `tests/chat-r3-fixes.test.mjs`, `tests/chat-turn-deadline-t38e.test.mjs`, `tests/insurer-ranked-chat.test.mjs`, `tests/insurer-retrieval-t310.test.mjs`, `tests/insurer-wording-recall.test.mjs`, `tests/policy-md-insurer-tier.test.mjs`, `tests/retrieval-r1-r3-r2.test.mjs`, `tests/prompt-pack.test.mjs`, `tests/quote-window.test.mjs`, `tests/yes-no-polarity.test.mjs`;
  - route-level chat: `tests/memory-chat.test.mjs`, `tests/prod-journey.test.mjs`, `tests/fe-contract-fixtures.test.mjs`, `tests/unchecked-insurer-chat.test.mjs`, `tests/chat-wording-sync.test.mjs`, `tests/chat-family-pipeline.test.mjs`;
  - harness importers: `tests/chat-code-fully-answers.test.mjs`, `tests/chat-member-answers.test.mjs`, `tests/chat-paths-replay.test.mjs`, `tests/chat-provider-retry.test.mjs`, `tests/chat-router-scope.test.mjs`, `tests/holding-setup-v2-rm24.test.mjs`, `tests/provider-error-class.test.mjs`, `tests/v08-offline-harness.test.mjs`; scripts `scripts/eval-chat-quality.mjs`, `scripts/eval-family.mjs`, `scripts/live-run/v08-offline.mjs`;
  - `tests/evals/safety-evaluator.test.mjs` (`npm run eval:safety`).
- Closed registries: flag table `docs/STATE.md:50-60`; `CHAT_STAGE_IDS` (`src/contracts/chat.js:41`) unchanged (no new stage); logger `FIELD_SHAPES` unchanged (no new log field in S1).
- A day-one question that names several waiting-period groups ("knee replacement" + "day one") is decided across them: the most specific held wait wins (maternity, specific, ped, initial).
- Fence: no prompt, schema, gateway or intent change; digest path untouched.

### T4 Live scorer

- FILES: `scripts/live-run/v08-score.mjs` (trailer list `:16-21`: strip a leading `Depends - check with your insurer. ` and a trailing `The final claim decision is your insurer's.` before polarity scoring; `DECLINE` `:73` must not match either), `tests/eval-v08-scorer.test.mjs`. `scripts/eval-family.mjs` `HEDGES` (`:27`) is not changed: the family eval runs with the switch off.

### T5 FE contract fixture

- FILES:
  - `tests/fe-contract-fixtures.test.mjs`: a new test case with `CHAT_VERDICT_ENABLED: 'true'`, reusing the `waiting_initial` `reviewed_reference` fact of the existing case. Question `Is treatment covered from day one?`; expected `No.` with `From the insurer's published terms.`;
  - new `tests/fixtures/fe-contract/chat-sse/v1/turn-verdict-day-one.json`, written by the test's own fixture writer (copied from real output, never by hand);
  - `docs/build/fe-backend-contract-2026-12.md`: card type (`:488`) adds `claimNote?: string` and the leads map.
- The existing fixture `turn-waiting-period.json` stays byte-identical.

### T6 Room phrasing (optional)

- `TOPIC_RULES` room pattern (`chat-intent.js:13`) adds `|\broom\b[^?.]{0,30}\b(?:per\s*day|a\s*day|\/\s*day|daily)\b|(?:per\s*day|\/\s*day|daily)\s+room\b`.
- Must-match rows: "Rs 9,000/day room for 2 days, full paid hoga?", "a room at 7,500 per day".
- Must-not-match rows: "waiting room", "room for my mother", "ICU room charges" (stays ICU only), "2 days in hospital".
- Tests: `tests/chat-quality-intent.test.mjs`, `tests/chat-intent-topics.test.mjs`, plus every `chat-intent.js` importer listed in T1/T3 must stay green.
- This changes switch-off routing for those phrasings (the router no longer runs for them), so it ships as its own PR with a base-vs-branch replay.

### T7 (only if Q2 = keep No): Opus design delta

- `polarityLine` returns `{ polarity: 'no', code }`. The service builds `{ ruleResultId: 'fact_verdict:excl:<line hash>', verdict: 'not_covered', inputs: [{ factId: '<line ref>', tier: 'ida_wording', status: 'extracted_unverified', basis: 'irdai_exclusion_code', page }] }` only when the code is not in a closed waiting / buy-back set (`Excl01`, `Excl02`, `Excl03`, `Excl18`; verify the numbering against the IRDAI standard exclusions list before the build, FOR LEGAL REVIEW).
- C9 gains a second, separately tested basis that requires a card source of tier `ida_wording` whose quote contains the code.
- This widens C9 to insurer text and needs its own Opus security review.

## Evals summary (base vs branch, same harness, same process)

| Measure | Base (2026-12-02) | Branch, switch on | Branch, switch off |
|---|---|---|---|
| Verdict-eligible rows with a lead (arm A) | 0 / 17 | 17 / 17 (all Depends) | 0 / 17 |
| Non-verdict and declined rows unchanged | n/a | 27 / 27 equal to switch off | 44 / 44 equal to snapshot |
| Owner room-rent row (arm B) | no lead | exact worked example | identical to base |
| Guard drops | baseline set | no new drop | baseline set |
| `Yes.`/`No.` backed by an input failing the C9 predicate | n/a | 0 | n/a |

## Security review points for C9 (Opus, read-only, after T1 and again after T3)

1. The as-printed pass needs every condition of the predicate in section 5. Try each one alone and check it is not enough (matrix in T1).
2. No path other than `fact-verdict.js` can create a `fact_verdict:` rule id or `basis: 'as_printed'`. Grep: the model's output never reaches rule results; the memory and member paths build only `ped_waiting:`.
3. `ida_wording` never passes, whatever basis or label. ADR 0036 D6 still holds for planning (`procedure-planning.js:13-16`).
4. Owner only: non-owner turns have no facts (`chat-v1-service.js:436-440`), so they have no code verdict (T0 pin 9).
5. Quote holds value: a page without the value in its quote gives `depends` (T0 pin 5).
6. Lead consistency: the lead comes only from the final card verdict; a downgrade rewrites it; the service streams `guarded.card.answer`. Probe: the streamed `delta` text, the stored assistant text and `card.answer` are equal on every flag-on row.
7. Switch off is byte-identical (T0 pin 2). The C9 change alone does not alter any existing card (the existing C9 tests pass unedited).
8. `claimNote` accepts only the constant; the guard's phrase, identifier and contact checks see it.
9. No new log fields, no new stored data, no migration. Rollback is the switch.
10. Differential probe before the PR (lesson #250): base vs branch on the 44 rows plus arm B. Any `Yes.`/`No.` on the branch whose input is not `user_confirmed`, `reviewed_reference` or a passing as-printed input is FIX-FIRST.

## Open questions for the owner (both have a pinned default)

1. **Waiting period wording (D1 vs this design).** D1's example reads "Yes, your policy covers this, after the 3-year pre-existing wait (page 6)". The S1 brief says a waiting period not yet served gives "Depends - check with your insurer". The design follows the brief: a wait never makes something covered by itself, and the reason names the wait and its end date. Keep it that way?
2. **Insurer coded exclusions (B6).** Today, for an IRDAI-coded exclusion, the text says "No — the insurer's wording lists this as an exclusion (page N)". Under ADR 0045 it becomes a `Depends` lead with that reason (the default). Or keep "No" as a card verdict through T7, which widens C9 to insurer text?
