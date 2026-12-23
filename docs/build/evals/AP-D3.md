# AP-D3: say the insurer wording was not read, instead of "not in the insurer's wording" (answer path, single policy)

Flag `CHAT_WORDING_NOT_READ_ENABLED`, off unless exactly `true`. Flag off: every answer byte-identical to today.

## 1. Why
A holding whose product UIN never matched an FSS pack has handoff state `final` (`fss-handoff-service.js:370`). Chat then searches no insurer wording and the not-found line says the answer "isn't in your documents or the insurer's wording" (`chat-answer.js:41`, `111-116`). That is false: nobody read the wording. Offline dev measure (counts only, answer-path MAP): 429 of 519 turns in the no-pack world show that line.

## 2. Gate (every condition true)
G1 flag exactly `true`. G2 `context.holdingIds.length === 1`. G3 the turn searches insurer wording (`insurerSearched`). G4 the pack is not ready (`insurerWording.readyFor` false). G5 a handoff service is present and enabled. G6 the expedite states list has exactly one entry and it is `'final'`. G7 not pending, not unavailable (follows from G6).
State `off` (unconfirmed plan, revoked consent), `pending`, `queued`, `error`, `ready`, an absent or disabled handoff, two or more holdings: today's answer.

## 3. Texts (FOR LEGAL REVIEW)
- T1 named: `I could not find <names> in your policy documents. Your insurer's policy wording for this plan has not been read, so I can't say what it says about this. Your insurer's policy wording would settle it.` (`<names>` = the same `named.join(' or ')` as today's named line)
- T2 plain: `This isn't in your policy documents, and your insurer's policy wording for this plan has not been read, so I can't say what it says about this. Your insurer's policy wording would settle it.`
- They replace only the two lines of the `insurerSearched` not-found branch of `buildDeterministicAnswer`. No "yet": a `final` handoff may never change.

## 4. Rows (tests/chat-wording-not-read-d3.test.mjs)
| Id | Setup | Expected |
|---|---|---|
| D3-01 | unit: `buildDeterministicAnswer`, `insurerSearched: true`, no facts, no clauses, a topic that has a name, `wordingNotRead: true` | text = T1 with that name; status `unknown` |
| D3-02 | unit: same, no nameable topic | text = T2 |
| D3-03 | unit: same as D3-01 with `wordingNotRead: false` | text = today's named line (byte-identical) |
| D3-04 | unit: `wordingNotRead: true`, clauses present | today's clause lines, no T1/T2 |
| D3-05 | unit: `wordingNotRead: true` with `wordingPending: true` / with `wordingUnavailable: true` | WORDING_PENDING_TEXT / WORDING_UNAVAILABLE_TEXT |
| D3-06 | service: one holding, no linked pack, handoff `final`, flag on | answer contains `policy wording for this plan has not been read`, does not contain `the insurer's wording`; status `unknown`; guard released (no `chat_answer_dropped` event) |
| D3-07 | as D3-06, flag off | answer identical to the same turn with no flag set; contains no T1/T2 text |
| D3-08 | as D3-06, handoff `off` | answer identical to flag off |
| D3-09 | as D3-06, handoff `pending`, `CHAT_WORDING_WAIT_MS=0` | answer contains WORDING_PENDING_TEXT; identical to flag off |
| D3-10 | as D3-06, no handoff service | answer contains WORDING_UNAVAILABLE_TEXT; identical to flag off |
| D3-11 | pack linked (ready), flag on vs off, 3 questions | answer, card, sources, status deep-equal |
| D3-12 | two holdings (`holdingIds`), pack linked to neither, handoff `final`, flag on vs off | deep-equal |
| D3-13 | declines, flag on, setup of D3-06: personal data, medical advice, claim decision, product advice, registry id, off-topic (one question each) | each answer deep-equal to flag off |
| D3-14 | as D3-06 with the model stub `unknown` (gateway on) | answer contains T1 or T2 text; no `the insurer's wording` |
| D3-15 | as D3-06 with `CHAT_CLARIFY_ENABLED=true` too | turn answers (no error event); answer contains `has not been read` |
| D3-16 | scorer: `declineText(T, item)` true and `wrongTopicDecline(item, T)` false for T1 (name from the item question) and T2, items `wording`, `unanswerable`, `out_of_scope`, `schedule` | as stated |
| D3-17 | harness: `createOfflineChat` with no `fssHandoff` | service gets no `fssHandoff` (today's default) |

## 5. Measure (main thread, after the build, counts only)
`measure.mjs` dev worlds: flag off = 0 hash diffs vs base in every world; flag on = hash diffs only in `no_pack_final`; `not_read_text` replaces the not-found lines there; strict_v3 and wrong_verdict_v3 not lower in any world.
