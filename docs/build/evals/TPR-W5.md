# TPR-W5 evals - verdict engine (decide, combineHoldings, wordAnswer)

Source: `CoverSaath.private/hub/plan/tpr/W5-design-v2.md` section H (lines 829-1135) plus lead pins `W5-pins.md` (P1-P25; P23 wins over the v2 month-clamp wording). Written from the spec text only, no src/ or tests/ read.
Counts (r2, after the lead rulings and `W5-design-v2.md` appendix I): 344 rows, 0 QUESTION, 0 todo. DE file: 256 tests (248 run, 8 skipped: C15 E18 F01 F03 F06 F10 L09 M11). CW file: 88 tests (88 run, 0 skipped). Expected totals: DE `tests 256, pass 248, skipped 8, fail 0`; CW `tests 88, pass 88, skipped 0, fail 0`.
Synthetic only: every id, name, date, amount and quote below is invented. No real policy, person or key.

## Command legend (copied from W5-files.txt)

```
write:
src/features/policy-record/decision-table.js
src/features/policy-record/decide.js
src/features/policy-record/combine-holdings.js
src/features/policy-record/word-answer.js
tests/policy-record-decide.test.mjs
tests/policy-record-combine-word.test.mjs

DE = `node --test tests/policy-record-decide.test.mjs`
CW = `node --test tests/policy-record-combine-word.test.mjs`

purity grep (must print 0 lines):
rg -n "new\s+Date|\bDate\.|Math\.random|console\.|process\.env|import\(" src/features/policy-record/decide.js src/features/policy-record/decision-table.js src/features/policy-record/combine-holdings.js src/features/policy-record/word-answer.js
```

Command column: `DE#A01` means `node --test --test-name-pattern="^A01:" tests/policy-record-decide.test.mjs`; `CW#P01` likewise on the CW file. Every row is one test (or one test with named subtests) whose name starts `<id>:`. A row PASSES only if the run reports at least 1 test matched AND 0 failed (a pattern that matches nothing exits 0 and proves nothing). SKIP rows are data rows: the test is `test.skip(name, reason)`, and the row passes if it is present as skipped with the reason. QUESTION rows have no test until the lead answers; they must not be coded as a guess. Run only these two files, no `npm test`, no `scripts/verify.sh`, leave no background process.

## Fixtures and notation (used by every row)

- Records are always built through `buildPolicyRecord`; rows give only the delta. Values: `bool(x)`, `amt(paise)`, `pct(n)`, `days(n)`, `text('..')`.
- S(fact, term, status, tier, value) = schedule entry. Status words: user_confirmed, extracted_unverified, conflicting, unknown, reviewed_reference, not_stated. Tier words: own, insurer, reference. P(term, trust, plain, status, value, cond[], exc[], cite) = product term; trust words: reviewed, extracted_unverified, conflicting, unknown.
- BAR1 = `|` U+007C, BAR2 = U+FF5C, BAR3 = U+2502, BAR4 = U+00A6 (written by name so the table stays valid).
- T0 = `2026-12-22`.
- F0 = form `{ask:is_covered, term_keys:[cover.daycare], item:{category:none,text:''}, member:self, holding:all, setting:unspecified, confidence:high, signals:{negation:false, full_ask:false, amount_named:false}}`. Signals are explicit on purpose (missing ones count as true).
- R0 = complete record: recordVersion `policy-record/v1`, complete true, one member M1 `{state:confirmed, relationToOwner:self, insuredSince:2020-01-01, listedConditionIds:[]}` (listed `[]` explicit, because null gives ped_listed per P24), holdingFacts add-ons unset, schedule `[S(day_care_covered, cover.daycare, user_confirmed, own, bool(true), page 3 quote "synthetic quote")]`, product.terms `[]`, no share terms, no waits.
- Baseline B-yes = decide(F0, R0, T0) = yes / covered / R11 / complete=true. Baseline B-stated = how_much on `limit.room_rent`, S confirmed own amt(500000) per day, signals false/false = stated / value_stated / detail limit_value.
- WM (maternity base) = F0 with term_keys `[cover.maternity]`, R0 plus `S(maternity_covered, cover.maternity, user_confirmed, own, bool(true))` plus a confirmed own wait entry on `wait.maternity` = days(N), and a confirmed continuous-cover date C when the row says `C=`. Rows set M1 insuredSince as `I=`.
- Expected column format: `verdict / reason / row / detail / complete / gaps`. `-` = not asserted. `gaps+` = gaps array contains the code. `row` is asserted on every row that names it: pre-checks use P01-P06 (spec v2 C.6), table rows R1-RV, R13, R14, the multi-term combine H01.
- Term keys and the fact-to-term map are the real ones from `src/contracts/policy-terms.js` (TERM_KEYS, FACT_KEY_TO_TERM_FAMILY, termKeyFor), rulings r2. Keys used: `cover.daycare` (day_care_covered), `cover.maternity` (maternity_covered), `cover.opd`, `cover.restoration`, `cover.mental_illness`, `wait.maternity` (waiting_maternity), `wait.initial` (waiting_initial), `wait.ped` (waiting_ped), `wait.specific`, `wait.specific.<cataract|hernia|tonsil|joint_replacement>` (waiting_specific with that scope), `limit.room_rent` (room_rent_limit, room_rent_text, room_category, room_rent_proportional), `limit.icu` (icu_limit), `sublimit.ophthalmic` (sub_limit scope cataract; no `sublimit.cataract` key exists), `share.copay` (copay_percent), `share.copay_zone` (copay_zone_percent), `share.deductible` (deductible), `share.copay_age` and `share.voluntary_copay` (no fact key: product-term only), `excl.08` (clause_exclusion scope excl08; the cosmetic exclusion), `admin.claim_intimation` (claim_intimation_window), `admin.cashless` (cashless_non_network), `admin.portability` (portability_allowed). The continuous-cover date C is the holding key `continuous_coverage_since`. A key outside TERM_KEYS is form_invalid (row Q01).
- Pins applied: P4 (R4, R5, R6, mixed_terms unreachable, SKIP rows), P6, P11 (confirmed "not covered" is depends no_rule), P15, P23 (wait end = later of day-count end and calendar-month end; served only when today is after end), P24, P25.
- Date arithmetic below was worked by hand; day-count end / calendar end / served end are written in the row so the builder can check them.

## DE rows - decide

| id | input | expected | command |
| --- | --- | --- | --- |
| A01 | F0 plus extra key `extra:1`; R0; T0 | depends / form_invalid / - / - / complete=false | DE#A01 |
| A02 | F0 with key `setting` removed (6 non-signals keys) | depends / form_invalid / complete=false | DE#A02 |
| A03 | near-miss for A01: F0 with the `signals` key removed (7 keys, valid) | depends / guarded / R2 / negation_signal_missing / complete=true / gaps+ negation_signal_missing (not form_invalid) | DE#A03 |
| A04 | form values outside every closed list, one subtest each: ask `covered`, ask `IS_COVERED`, member `Self`, member `parent`, holding `-1`, holding `1.5`, holding `'2'`, holding `NaN`, setting `online`, confidence `medium`, item.category `term`, item.category `named_other`, item.category `Cardiac` | depends / form_invalid / complete=false (each) | DE#A04 |
| A05 | item shape: `{category:none}` (no text), `{category:none,text:'',x:1}`, text of 61 chars, text with a control char `\u0007`, text with a format char `\u200b`, item `null`, item a string | depends / form_invalid / complete=false (each) | DE#A05 |
| A06 | item.text of exactly 60 chars, category cardiac, otherwise F0 (near-miss: valid) | not form_invalid (item is not the term, so category_not_item / R9n) | DE#A06 |
| A07 | signals shape: unknown key `signals:{negation:false,extra:true}`, `signals:{negation:'false'}`, `signals:{full_ask:1}`, `signals:[]`, `signals:null` | depends / form_invalid / P01 / complete=false (each, all five subtests; `signals:null` is a present `signals` key whose value is not a plain object, spec v2 C.1) | DE#A07 |
| A08 | term_keys shape: 4 distinct keys, duplicate keys `[cover.daycare, cover.daycare]`, not an array, key that is not a string | depends / form_invalid / complete=false (each) | DE#A08 |
| A09 | whole form not an object: `null`, `undefined`, `[]`, `'x'`, `5`; and form with `ask` missing | depends / form_invalid / complete=false | DE#A09 |
| A10 | record invalid: `null`, `{}`, recordVersion `policy-record/v0`, recordVersion missing, product.terms missing, members not an array, schedule not an array | depends / form_invalid / complete=false (each) | DE#A10 |
| A11 | ask `process`, then `schedule_fact`, then `other`, each with valid keys, R0, T0 | depends / ask_not_handled / complete=false (each) | DE#A11 |
| A12 | F0 with confidence `low` | depends / ask_not_handled / complete=false | DE#A12 |
| A13 | F0 with `term_keys:[]` (0 keys, valid form, P21) | depends / ask_not_handled / complete=false; not form_invalid | DE#A13 |
| A14 | near-miss for A11-A13: ask is_covered, confidence high, 1 key, R0 with complete=false | depends / record_incomplete (not ask_not_handled) / complete=false | DE#A14 |
| A15 | today invalid, one subtest each: `''`, `null`, `undefined`, `20261222`, `22-12-2026`, `2026-12-22T00:00:00Z`, `2026-2-3`, `2026-13-01`, `2026-00-10`, `2026-04-31`, `2026-02-29`, `2027-02-29`, number `1`, Date object | depends / bad_today / complete=false (each) | DE#A15 |
| A16 | near-miss for A15: today `2028-02-29` (real leap day) with B-yes | yes / covered / R11 / complete=true | DE#A16 |
| A17 | R0 with `complete:false`; also `complete:'true'`, `complete` missing, `complete:1` | depends / record_incomplete / complete=false (each) | DE#A17 |
| A18 | ask_term_mismatch, one subtest per pair: is_covered with `share.copay`; is_covered with `admin.claim_intimation`; how_much with `wait.initial`; how_much with `excl.08`; waiting with `cover.daycare`; waiting with `limit.room_rent`; cost_share with `limit.room_rent`; cost_share with `cover.daycare`; cost_share with `wait.initial` | depends / ask_term_mismatch / complete=false (each) | DE#A18 |
| A19 | near-miss for A18, allowed pairs reach a table row (not mismatch): is_covered with `excl.08`; is_covered with `wait.initial`; is_covered with `limit.icu`; how_much with `admin.claim_intimation`; how_much with `share.copay`; waiting with `wait.initial`; cost_share with `share.deductible` (source present, confirmed) | reason is not ask_term_mismatch for any | DE#A19 |
| A20 | mixed groups: term_keys `[cover.daycare, share.copay]` ask is_covered | depends / ask_term_mismatch / complete=false (one bad key is enough) | DE#A20 |
| A21 | member `spouse`, members `[M1 self]` only | depends / member_not_on_holding / complete=false | DE#A21 |
| A22 | member `spouse`, the only spouse member has state `not_on_policy` | depends / member_not_on_holding / complete=false | DE#A22 |
| A23 | member `spouse`, two spouse members both state `active` | depends / member_ambiguous / complete=false | DE#A23 |
| A24 | member `self`, two members with relation self (state active and pending) | depends / member_ambiguous / complete=false | DE#A24 |
| A25 | near-miss for A23: two spouses, one `not_on_policy`, one `active` (insuredSince 2020-01-01, listed []) | yes / covered / R11; member.resolvedCount 1 | DE#A25 |
| A26 | member `son` whose state is `pending` (any state except not_on_policy counts), listed [] | yes / covered / R11; member {asked:son, resolvedCount:1} | DE#A26 |
| A27 | member `all` with 2 active members; then `unspecified` with the same 2 | yes / covered / R11 for both; member.resolvedCount 2; member.asked echoes the form value | DE#A27 |
| A28 | precedence, one subtest per pair (first check wins): invalid form + bad today -> form_invalid; ask process + bad today -> ask_not_handled; 0 keys + record incomplete -> ask_not_handled; bad today + record incomplete -> bad_today; record incomplete + mismatched key -> record_incomplete; mismatched key + member not on holding -> ask_term_mismatch; member_not_on_holding + conflict term -> member_not_on_holding | reason as named in each pair, complete=false | DE#A28 |
| B01 | R1 schedule_conflicting: F0, schedule entry status `conflicting` (own, bool(true)) | depends / conflict / R1 / schedule_conflicting / complete=true | DE#B01 |
| B02 | near-miss: same entry with status `unknown` | depends / not_stated / R13 / complete=false / gaps+ no_term_row (records are built through buildPolicyRecord, which drops a slot whose status is unknown, spec A row :36; read_unknown is for read terms only) (not conflict) | DE#B02 |
| B03 | R1 term_conflicting: no schedule entry, P(cover.daycare, trust conflicting) | depends / conflict / R1 / term_conflicting | DE#B03 |
| B04 | near-miss: P trust `unknown` | depends / unverified / R3 / read_unknown | DE#B04 |
| B05 | R1 sibling_slots: two schedule entries on cover.daycare, both extracted_unverified, values bool(true) and bool(false) | depends / conflict / R1 / sibling_slots | DE#B05 |
| B06 | near-miss: two entries with the same bool(true), both extracted_unverified | not conflict; depends / unverified / R3 / schedule_uncited | DE#B06 |
| B07 | unclear counts as different: two entries both `text('Nil')` | depends / conflict / R1 / sibling_slots | DE#B07 |
| B08 | R1 schedule_vs_term: unconfirmed own entry bool(true) (page and quote present) and P(extracted_unverified, plain, status covered) with value bool(false) | depends / conflict / R1 / schedule_vs_term | DE#B08 |
| B09 | near-miss, confirmed entry is never compared with the product term: confirmed S bool(true) and P(extracted_unverified, status covered, bool(false), no cond) | yes / covered / R11 | DE#B09 |
| B10 | P15: two fact keys that map to one term key and disagree (two entries, different fact keys, same term, values bool(true) / bool(false), both own unconfirmed) | depends / conflict / R1 / sibling_slots | DE#B10 |
| B11 | R1 beats later rows: conflicting entry plus signals missing plus P with exceptions | depends / conflict / R1 (not guarded) | DE#B11 |
| C01 | R2 negation_signal_missing: F0 without `signals` | depends / guarded / R2 / negation_signal_missing / complete=true / gaps+ negation_signal_missing | DE#C01 |
| C02 | `signals:{full_ask:false,amount_named:false}` (no negation key) | same as C01 | DE#C02 |
| C03 | `signals:{}` | same as C01 | DE#C03 |
| C04 | R2 negation_question: `signals.negation:true` on F0 | depends / guarded / R2 / negation_question / complete=true | DE#C04 |
| C05 | near-miss: `signals.negation:false`, item `{none,''}` | yes / covered / R11 (not guarded) | DE#C05 |
| C06 | negation_question applies to every handled ask: how_much on B-stated with negation true; waiting on a confirmed wait with negation true; cost_share on confirmed `share.copay` with negation true | depends / guarded / negation_question (each) | DE#C06 |
| C07 | signals missing on how_much, waiting and cost_share fixtures | depends / guarded / negation_signal_missing (each) | DE#C07 |
| C08 | R2 waiver_status: no schedule entry, P(excl.08, extracted_unverified, plain, status `covered`), ask is_covered, key excl.08 | depends / guarded / R2 / waiver_status | DE#C08 |
| C09 | near-miss: same P with status `not covered` | not waiver_status; depends / unverified / R3 | DE#C09 |
| C10 | R2 buyback_status: P(excl.08, extracted_unverified, status `add-on`) | depends / guarded / R2 / buyback_status | DE#C10 |
| C11 | R2 exception_list: confirmed S bool(true) plus P(extracted_unverified, status covered, exc `['synthetic exception']`) | depends / guarded / R2 / exception_list | DE#C11 |
| C12 | near-miss: same P with exc `[]` and cond `[]` | yes / covered / R11 | DE#C12 |
| C13 | R2 guard_flags_unseen: P(cover.daycare, reviewed, plain answer yes, no cond, no exc) and no schedule entry | depends / guarded / R2 / guard_flags_unseen / gaps+ guard_flags_unseen | DE#C13 |
| C14 | near-miss: same P with trust `extracted_unverified` | depends / unverified / R3 / read_unverified (not guarded) | DE#C14 |
| C15 | guard_flag_<name> must-fire: P carrying guard flags | SKIP (P3: the record carries no guard_flags, so this row cannot fire in S3) | DE#C15 |
| C16 | guard order: R2 runs after R1 and before R3 (conflict beats guarded, guarded beats unverified): P reviewed plus conflicting schedule entry -> conflict; P reviewed plus extracted_unverified entry -> guarded | conflict then guarded | DE#C16 |
| N01 | negation word in item.text, English list, one subtest per word, item `{cardiac, 'bypass <word> stent'}`, signals false: no, not, never, none, nothing, neither, nor, without, wo, non, except, excluding, excluded, exclude, excludes, exclusion, unless, besides, barring, cannot | depends / guarded / R2 / negation_item_text / complete=true (each) | DE#N01 |
| N02 | contractions without apostrophe, one subtest per word: dont, doesnt, didnt, isnt, arent, wasnt, werent, wont, cant, couldnt, shouldnt, wouldnt, havent, hasnt, hadnt, aint | negation_item_text (each) | DE#N02 |
| N03 | straight apostrophe: `doesn't`, `don't`, `isn't`, `wasn't`, `aren't`, `won't`, `can't`, `ain't`, `couldn't` | negation_item_text (each; apostrophe removed before split) | DE#N03 |
| N04 | apostrophe-like characters, word `doesn?t` once per char: `’` (curly right), `‘` (curly left), backtick, `´`, `ʼ`, `′` | negation_item_text (each) | DE#N04 |
| N05 | contraction stems as whole words: `doesn`, `don`, `isn`, `wasn`, `aren`, `won`, `can`; and `can I get this`, `can bypass` | negation_item_text (each; "can" counts) | DE#N05 |
| N06 | Hinglish, one subtest per word: nahi, nahin, nahee, nhi, nhin, nai, na, naa, mat, bina, bagair, bagaer, alawa, alava, siwa, siwaay, sivay, chhodkar, chodke | negation_item_text (each) | DE#N06 |
| N07 | Devanagari, one subtest per word: `नहीं`, `नही`, `न`, `मत`, `बिना`, `सिवा`, `अलावा`; also inside a sentence `दांत का बिना` | negation_item_text (each) | DE#N07 |
| N08 | phrases: `other than`, `but not`, `instead of`, `apart from`, `save for`, `aside from`, `ke alawa`, `ke siva` | negation_item_text (each) | DE#N08 |
| N09 | `w/o` anywhere: `w/o stent`, `stent w/o`, `knee-w/o-x`, `W/O`, `w/out` (contains w/o) | negation_item_text (each) | DE#N09 |
| N10 | case and punctuation: `NOT`, `Not.`, `no,thanks`, `non-network` (splits to `non`), `(never)`, `Excluded:` | negation_item_text (each) | DE#N10 |
| N11 | near-misses that must NOT be read as negation (item `{cancer, '<text>'}`): `maternity`, `cancer`, `organ donor`, `nasal`, `noted`, `nonstop`, `cannon`, `another`, `nano`, `knot`, `onset`, `canal`, `donate` | depends / category_not_item / R9n (not guarded, not negation_item_text) | DE#N11 |
| N12 | Devanagari near-misses: `नाभि`, `मतदान`, `नया`, `बिनाका` (start with a negation word but are whole other words) | category_not_item / R9n (not negation) | DE#N12 |
| N13 | negation text in item.text but signals.negation false and category none: item `{none,'no stent'}` | negation_item_text (non-empty text; it is not the term either way) | DE#N13 |
| N14 | `signals:{negation:false}` only: missing full_ask and amount_named count as true. (a) on a capped confirmed limit.icu amt(500000) ask is_covered; (b) on plain cover.daycare bool(true) | (a) depends / limit_vs_amount / R9a / amount_named; (b) yes / covered / R11 | DE#N14 |
| N15 | Nil and dash cells in item text are not negation: item.text `-`, `nil`, `n/a` (category cardiac) | category_not_item / R9n (no negation_item_text) | DE#N15 |
| E01 | trust: schedule entry extracted_unverified own cited bool(true) | depends / unverified / R3 / schedule_uncited; never yes or no | DE#E01 |
| E02 | schedule entry status unknown | depends / not_stated / R13 / complete=false / gaps+ no_term_row (records are built through buildPolicyRecord, which drops a slot whose status is unknown, spec A row :36; read_unknown is for read terms only) | DE#E02 |
| E03 | schedule entry tier insurer, status extracted_unverified, value bool(true) | depends / unverified / R3 / schedule_insurer | DE#E03 |
| E04 | schedule entry status reviewed_reference, tier reference | depends / unverified / R3 / schedule_reference | DE#E04 |
| E05 | P8: insurer-tier entry (tier insurer = ida_wording) with status reviewed_reference, value bool(true), on cover.daycare | depends / unverified / R3 / schedule_reference / complete=true | DE#E05 |
| E06 | P(cover.daycare, extracted_unverified, plain yes, no cond) only, no schedule | depends / unverified / R3 / read_unverified | DE#E06 |
| E07 | P trust unknown | depends / unverified / R3 / read_unknown | DE#E07 |
| E08 | P trust conflicting | depends / conflict / R1 / term_conflicting | DE#E08 |
| E09 | reviewed P with cond `['plan_variant:gold']`, no schedule | depends / guarded / R2 / guard_flags_unseen (R2 fires before R9); never yes | DE#E09 |
| E10 | reviewed P with exc `['synthetic exception']`, no schedule | depends / guarded / R2 / exception_list / complete=true (exception_list is checked before guard_flags_unseen); never yes or no | DE#E10 |
| E11 | machine read: schedule entry status extracted_unverified plus page and quote, own tier | depends / unverified (same as E01) | DE#E11 |
| E12 | positive control, trusted source: B-yes | yes / covered / R11 | DE#E12 |
| E13 | confirmed schedule entry wins over an untrusted product term that differs | yes / covered / R11 (same as B09) | DE#E13 |
| E14 | sweep: for every source in E01-E11 run asks how_much, waiting, cost_share on matching term types | verdict never yes and never no; each is depends | DE#E14 |
| E15 | sweep: every fixture in this file run through decide | verdict is always one of yes, depends, stated; `no` is never output (P4, P11) | DE#E15 |
| E16 | own entry extracted_unverified with no page and no quote (P2) | depends / unverified / R3 / schedule_uncited / complete=true / gaps+ schedule_uncited | DE#E16 |
| E17 | confirmed own entry without page or quote | yes / covered / R11 (a user-confirmed entry is trusted) | DE#E17 |
| E18 | reviewed P that has plain answer and `status` not derivable | SKIP (R3 reviewed_not_plain and status_not_derived sit behind R2 guard_flags_unseen for every reviewed term; unreachable in S3) | DE#E18 |
| F01 | R4 member_excluded must-fire | SKIP (P6: always false in v1) | DE#F01 |
| F02 | R4 near-miss: member with listedConditionIds `['c-synth-1']`, ask is_covered | depends / ped_listed / R8p; never member_excluded | DE#F02 |
| F03 | R5 excluded must-fire (is_covered, exclusion term, trusted, status not covered) | SKIP (P4: unreachable in S3) | DE#F03 |
| F04 | R5 near-miss: key excl.08, confirmed S bool(false) | depends / no_rule / R14 (exclusion status is always unclear); never no | DE#F04 |
| F05 | R5 near-miss: key excl.08, confirmed S bool(true) | depends / no_rule / R14 | DE#F05 |
| F06 | R6 addon_not_bought must-fire | SKIP (P4: unreachable in S3) | DE#F06 |
| F07 | R6 near-miss: confirmed S bool(true), P(extracted_unverified, status `add-on`), holdingFacts addOnsSectionRead confirmed true and addOnsOpted confirmed false | depends / addon_unknown / R7; never no | DE#F07 |
| F08 | R7 must-fire: confirmed S bool(true) plus P(extracted_unverified, plain, status `add-on`, no cond) | depends / addon_unknown / R7 / complete=true | DE#F08 |
| F09 | R7 near-miss: same P with status `covered` | yes / covered / R11 | DE#F09 |
| F10 | mixed_terms must-fire (yes plus no) | SKIP (P4: no `no` verdict exists in S3) | DE#F10 |
| H01 | R8a must-fire: WM with no wait.maternity entry, T0 | depends / wait_not_read / R8a / complete=true | DE#H01 |
| H02 | R8a: wait.maternity entry extracted_unverified days(0) | depends / wait_not_read / R8a | DE#H02 |
| H03 | R8a: wait.maternity entry extracted_unverified status not_stated | depends / wait_not_read / R8a | DE#H03 |
| H04 | R8a near-miss: wait.maternity confirmed days(0) (trusted, length 0 skipped) | yes / covered / R11 | DE#H04 |
| H05 | R8a near-miss: wait.maternity untrusted days(270) says a wait, I=2026-01-01, T=2026-06-01 (not "not stated or 0") | depends / wait_running / R8 / anchor_printed (not wait_not_read); end iso 2026-10-01 | DE#H05 |
| H06 | R8a near-miss: non-maternity cover.daycare with no wait data | yes / covered / R11 | DE#H06 |
| H07 | wait passed but source untrusted: wait.maternity extracted_unverified days(270), I=2026-01-01, T0 | depends / wait_date_unknown / R8 / wait_unverified; gaps+ wait_unverified | DE#H07 |
| H08 | wait passed, trusted wait, no C (start printed only): confirmed days(270), I=2026-01-01, T0 | depends / wait_anchor_unconfirmed / R8 | DE#H08 |
| H09 | wait passed, trusted, confirmed C=2026-01-01 (equal to I), T0 | yes / covered / R11 (R8 does not apply) | DE#H09 |
| H10 | C earlier than I: C=2025-06-01, I=2026-01-01, days(270), T0 (start = I, unconfirmed) | depends / wait_anchor_unconfirmed / R8 | DE#H10 |
| H11 | C later than I: I=2026-01-01, C=2026-06-01, days(270), T0. Day-count end 2027-02-26, calendar end 2027-03-01, served end 2027-03-01 | depends / wait_running / R8 / anchor_confirmed; end iso 2027-03-01 | DE#H11 |
| H12 | boundary day before: I=2026-01-01 C=2026-01-01 days(270) (9 months). Day-count end 2026-09-28, calendar end 2026-10-01, served end 2026-10-01 (P23). T=2026-09-30 | depends / wait_running / R8 / anchor_confirmed; end iso 2026-10-01 | DE#H12 |
| H13 | same fixture, end day T=2026-10-01 (today is not after end) | depends / wait_running / R8 / anchor_confirmed | DE#H13 |
| H14 | same fixture, day after T=2026-10-02 | yes / covered / R11 | DE#H14 |
| H15 | 730 days (24 months), I=2024-01-01 C=I. Day-count end 2025-12-31, calendar end 2026-01-01, served 2026-01-01. Subtests T=2025-12-31 and T=2026-01-01 then T=2026-01-02 | running, running, then yes / covered / R11 | DE#H15 |
| H16 | 24 months across 29 February: I=2023-03-01 C=I days(730). Day-count end 2025-02-28, calendar end 2025-03-01, served 2025-03-01. T=2025-03-01 (a day-count-only rule would call this passed) then T=2025-03-02 | wait_running / anchor_confirmed, then yes / covered / R11 | DE#H16 |
| H17 | start on a leap day: I=2024-02-29 C=I days(1460) (48 months). Day-count end 2028-02-28, calendar end 2028-02-29, served 2028-02-29. T=2028-02-29 then T=2028-03-01 | wait_running, then yes / covered / R11 | DE#H17 |
| H18 | P23, 30 days from 31 January: I=2027-01-31 C=I days(30) (1 month). Day-count end 2027-03-02, calendar end 2027-02-28 (clamped), served 2027-03-02. T=2027-03-01 (a clamp-only rule would call this passed), T=2027-03-02, T=2027-03-03 | wait_running, wait_running, then yes / covered / R11 | DE#H18 |
| H19 | length that is not whole months: days(45), I=2026-01-01 C=I; end 2026-02-15 by days. T=2026-02-15 then T=2026-02-16 | wait_running, then yes / covered / R11 | DE#H19 |
| H20 | length unclear: wait.maternity confirmed text('two years'); and a wait entry with status conflicting | depends / wait_date_unknown / R8 / wait_n_unknown (each) | DE#H20 |
| H21 | anchor missing, one subtest per bad insuredSince: null, key absent, `''`, `'2020-02-30'`, `'20200101'`, `'yesterday'`, number 20200101, `'2020-1-1'`, `'2020-13-01'`, `'2020-01-01T00:00:00Z'`; days(270) confirmed | depends / wait_date_unknown / R8 / anchor_missing / gaps+ anchor_missing (each) | DE#H21 |
| H22 | future member date: WM, I=`2031-01-01`, no C, confirmed days(270), T0. Day-count end 2031-09-28, calendar end (9 months) 2031-10-01, served end 2031-10-01 | depends / wait_running / R8 / anchor_printed / complete=true; end iso 2031-10-01 (a future insuredSince is a valid date) | DE#H22 |
| H23 | invalid continuous-cover date ignored: C=`2026-13-40`, I=2026-01-01, days(270), T0 | depends / wait_anchor_unconfirmed / R8 (start = I, unconfirmed) | DE#H23 |
| H24 | policy start and renewal never anchor: I=null, schedule also holds a policy start date 2020-01-01 and a renewal date 2026-04-01 (confirmed), days(270), T0 | depends / wait_date_unknown / R8 / anchor_missing | DE#H24 |
| H25 | same, I=2026-01-01 and policy start 2019-01-01, renewal 2020-01-01, T=2026-06-01: end must come from I | wait_running / R8 / anchor_printed; end iso 2026-10-01 (a policy-start anchor would read as passed) | DE#H25 |
| H26 | where the wait date is passed but a renewal date sits later: I=2020-01-01, renewal 2026-12-01, T0, trusted days(270), no C | depends / wait_anchor_unconfirmed (renewal not used) | DE#H26 |
| H27 | no resolved member (member all, every member not_on_policy), days(270) trusted | depends / wait_date_unknown / R8 / anchor_missing | DE#H27 |
| H28 | member all, 2 members: M1 insuredSince null, M2 valid and running | depends / wait_date_unknown / R8 / anchor_missing (date_unknown first) | DE#H28 |
| H29 | member all, M1 I=2026-01-01, M2 I=2026-03-01, days(270), C absent, T=2026-06-01. Served ends 2026-10-01 and 2026-12-01 (M2 day-count end 2026-11-26, calendar 2026-12-01) | depends / wait_running / R8; latest end iso 2026-12-01 | DE#H29 |
| H30 | outcome order: M1 I=2020-01-01 (passed, unconfirmed) and M2 I=2026-06-01 (running), T0 | depends / wait_running / R8 (running beats anchor_unconfirmed) | DE#H30 |
| H31 | member spouse unique with own I=2026-06-01; self I=2020-01-01; member spouse; days(270), T0 | wait_running / R8 (spouse's own date used, not self's) | DE#H31 |
| H32 | trusted source via reviewed P wait: P(wait.maternity, reviewed, plain, status after a wait, days(270)), I=2026-01-01 C=I, T0 | yes / covered / R11 | DE#H32 |
| H33 | wait.initial held, form does not name it: term_keys `[cover.daycare]`, R0 plus confirmed waiting_initial days(30) (wait.initial), M1 I=2026-12-10, no C, T0. Day-count end 2027-01-09, calendar end (1 month) 2027-01-10, served end 2027-01-10 | depends / wait_running / R8 / anchor_printed / complete=true; end iso 2027-01-10 (spec v2: wait.initial applies to every is_covered ask when any source holds it) | DE#H33 |
| H34 | PED wait only when a term key: wait.ped confirmed days(730) held, term_keys `[cover.daycare]`, T0 | yes / covered / R11 (ped wait ignored) | DE#H34 |
| H35 | PED wait as the term: term_keys `[wait.ped]`, confirmed days(730), I=2026-06-01, T0 | depends / wait_running / R8 | DE#H35 |
| H36 | a wait term itself, passed and trusted: term_keys `[wait.initial]`, days(30), I=2020-01-01, C=I, T0, ask is_covered | depends / no_rule / R14 (no yes for a wait term) | DE#H36 |
| H37 | named condition wait: item `{ophthalmic,'cataract'}`; wait.specific.cataract confirmed days(365) and wait.specific confirmed days(730); I=2025-06-01 C=I; T0. Ends 2026-06-01 (passed) and 2027-06-01 (running) | depends / wait_running / R8; latest end iso 2027-06-01 | DE#H37 |
| H38 | category joint_replacement with text `''`: wait.specific confirmed days(730), I=2025-06-01 C=I | wait_running / R8 / anchor_confirmed | DE#H38 |
| H39 | text underscore form: item `{orthopaedic,'joint_replacement'}`, same waits | wait_running / R8 | DE#H39 |
| H40 | category names the condition but text is empty: item `{ophthalmic,''}` with wait.specific.cataract confirmed days(730) running (P20: category alone does not select the named wait) | depends / category_not_item / R9n (no wait considered) | DE#H40 |
| H41 | near-miss: item `{orthopaedic,'knee'}` with wait.specific running | depends / category_not_item / R9n | DE#H41 |
| H42 | wait phrase matching, one subtest per phrase in text: `cataract`, `hernia`, `joint replacement`, `hysterectomy`, `piles`, `tonsil` (category other) with the matching held wait running | wait_running / R8 (each) | DE#H42 |
| H43 | phrase must match whole tokens, category other, I=2025-06-01, C=I, T0: (a) text `tonsillectomy` with confirmed waiting_specific scope tonsil (wait.specific.tonsil) days(730); (b) text `hernia repair` with confirmed waiting_specific scope hernia (wait.specific.hernia) days(730). Day-count end 2027-06-01, calendar end (24 months) 2027-06-01, served end 2027-06-01 | (a) depends / category_not_item / R9n (`tonsillectomy` is not the token `tonsil`, no wait applies); (b) depends / wait_running / R8 / anchor_confirmed; end iso 2027-06-01 | DE#H43 |
| H44 | named wait not held: item `{ophthalmic,'cataract'}`, no wait entries | depends / category_not_item / R9n (not-held waits are skipped) | DE#H44 |
| H45 | wait length 0 untrusted on a named condition: wait.specific.cataract extracted_unverified days(0), item cataract | depends / wait_date_unknown / R8 / wait_unverified | DE#H45 |
| H46 | wait from insurer-tier source (untrusted) with days(0) on the maternity wait | depends / wait_not_read / R8a | DE#H46 |
| I01 | R8p must-fire: member listedConditionIds null; also key absent | depends / ped_listed / R8p / gaps+ ped_list_unknown (P24) | DE#I01 |
| I02 | listedConditionIds `['c-synth-1']` | depends / ped_listed / R8p | DE#I02 |
| I03 | near-miss: listedConditionIds `[]` | yes / covered / R11 | DE#I03 |
| I04 | no member resolved (member all, all not_on_policy), no waits | depends / ped_listed / R8p | DE#I04 |
| I05 | member all, M1 listed `[]`, M2 listed `['c-synth-2']` | depends / ped_listed / R8p | DE#I05 |
| I06 | near-miss: ask how_much on B-stated with listed `['c-synth-1']` (R8p is is_covered only) | stated / value_stated / limit_value | DE#I06 |
| I07 | order: wait_running before ped_listed (running wait plus listed condition) | wait_running / R8 | DE#I07 |
| J01 | R9 reason names, one subtest per first condition, on confirmed S plus P(extracted_unverified, plain, status covered, cond `[<c>]`): `plan_variant:gold`, `si_band=5l`, `age_band:60+`, `zone=a`, `member_type:child`, `addon_required:x` | depends / R9 / limit_needs_plan_variant, limit_needs_si_band, limit_needs_age_band, limit_needs_zone, limit_needs_member_type, limit_needs_addon_required | DE#J01 |
| J02 | untyped conditions: `other:x`, `plan_variant` (no colon or equals), `zone2:b`, `age_band` | depends / limit_needs_condition / R9 | DE#J02 |
| J03 | only the first condition counts: `['other:x','zone=a']` then `['zone=a','other:x']` | limit_needs_condition, then limit_needs_zone | DE#J03 |
| J04 | near-miss: cond `[]` | yes / covered / R11 | DE#J04 |
| J05 | P5 any condition beside a user-confirmed fact gives depends: confirmed S bool(true) plus P cond `['zone=a']` | depends / limit_needs_zone / R9; not yes | DE#J05 |
| J06 | R9 beats R9a on how_much: confirmed limit.room_rent amt(500000), P cond `['si_band=5l']`, amount_named true | depends / limit_needs_si_band / R9 | DE#J06 |
| J07 | R9 beats R9s: share.copay confirmed pct(20) plus P cond | limit_needs_* / R9 | DE#J07 |
| J08 | R9 applies when D is not covered: confirmed S bool(false) plus P cond `['zone=a']` | depends / limit_needs_zone / R9 | DE#J08 |
| K01 | R9s must-fire: B-yes plus confirmed share.copay pct(20) | depends / covered_with_share / R9s | DE#K01 |
| K02 | share.deductible confirmed amt(1000000) | depends / covered_with_share / R9s | DE#K02 |
| K03 | co-pay or deductible on a covered limit: limit.icu confirmed amt(500000), share.copay pct(10), signals false | depends / covered_with_share / R9s (before R9a and R10) | DE#K03 |
| K04 | share unclear: share.copay confirmed text('Nil') | depends / covered_with_share / R9s (unclear is not clear) | DE#K04 |
| K05 | share conflicting: share.copay entry status conflicting | depends / covered_with_share / R9s | DE#K05 |
| K06 | near-miss: share.copay confirmed pct(0) | yes / covered / R11; shareClear true | DE#K06 |
| K07 | near-miss: no share term at all; and share.copay status not_stated | yes / covered / R11; shareClear true | DE#K07 |
| K08 | near-miss: how_much on limit.room_rent amt(500000) confirmed plus share.copay pct(20) (R9s is is_covered only) | stated / value_stated / limit_value; shareClear false | DE#K08 |
| K09 | R9n must-fire, item category other than none: item `{cardiac,''}` | depends / category_not_item / R9n | DE#K09 |
| K10 | item `{none,'knee'}` (text present) | depends / category_not_item / R9n | DE#K10 |
| K11 | named treatment in a covered category: item `{joint_replacement,'knee_replacement'}`, no waits held | depends / category_not_item / R9n | DE#K11 |
| K12 | near-miss: item `{none,''}` | yes / covered / R11 | DE#K12 |
| K13 | R12 must-fire: how_much on confirmed admin.claim_intimation days(2), item `{cardiac,''}`; and cost_share on share.copay pct(20) with item `{cardiac,''}` | depends / category_not_item / R12 (each, not value_stated) | DE#K13 |
| K14 | near-miss for R12: waiting on wait.initial confirmed days(30), item `{cardiac,'bypass'}` (a wait status is not covered) | stated / value_stated / wait_value | DE#K14 |
| K15 | R9n beats R9a: limit.icu confirmed amt(500000), item `{cardiac,''}`, amount_named true | depends / category_not_item / R9n | DE#K15 |
| K16 | R9a must-fire, is_covered: limit.icu confirmed amt(500000), signals amount_named true, full_ask false | depends / limit_vs_amount / R9a / amount_named | DE#K16 |
| K17 | R9a must-fire, how_much on limit.room_rent confirmed amt(500000) per day, amount_named true | depends / limit_vs_amount / R9a / amount_named | DE#K17 |
| K18 | amount_named true with other asks on a capped item: waiting; cost_share; process; schedule_fact; other | waiting and cost_share: depends / ask_term_mismatch; process, schedule_fact, other: depends / ask_not_handled; none give limit_vs_amount | DE#K18 |
| K19 | R9f must-fire: capped confirmed, full_ask true, amount_named false, ask is_covered and again how_much | depends / limit_vs_amount / R9f / full_ask | DE#K19 |
| K20 | both signals true on a capped item | depends / limit_vs_amount / R9a / amount_named (R9a listed first) | DE#K20 |
| K21 | near-miss: capped confirmed, both false. is_covered then how_much | yes / covered_limit / R10; then stated / value_stated / limit_value | DE#K21 |
| K22 | near-miss: amount_named true on a plain cover.daycare bool(true) (not capped) | yes / covered / R11 | DE#K22 |
| K23 | cover term with an amount: cover.daycare confirmed amt(500000) (covered with a limit), signals false | yes / covered_limit / R10 | DE#K23 |
| K24 | cover with a day count above 0: confirmed days(30), signals false | yes / covered_limit / R10 | DE#K24 |
| K25 | limit with percent above 0: limit.icu confirmed pct(50), signals false | yes / covered_limit / R10 | DE#K25 |
| K26 | limit with 0 amount: limit.icu confirmed amt(0) | depends / no_rule / R14 | DE#K26 |
| K27 | cover with amount 0: cover.daycare confirmed amt(0) | depends / no_rule / R14 | DE#K27 |
| K28 | sublimit key: sublimit.ophthalmic confirmed amt(2500000), signals false | yes / covered_limit / R10 | DE#K28 |
| K29 | R10 with a non-share wait nothing: limit.room_rent confirmed amt(500000), is_covered, signals false, listed `[]` | yes / covered_limit / R10 | DE#K29 |
| K30 | share line of R10: K29 plus share.copay pct(10) | depends / covered_with_share / R9s (R9s beats R10) | DE#K30 |
| L01 | RV share percent: cost_share on confirmed share.copay pct(20), item none | stated / value_stated / RV / share_percent / complete=true | DE#L01 |
| L02 | RV share amount: cost_share on share.deductible confirmed amt(1000000) | stated / value_stated / share_amount | DE#L02 |
| L03 | RV share none: cost_share on share.copay confirmed pct(0) | stated / value_stated / share_none (never yes, never "covered") | DE#L03 |
| L04 | how_much on share.copay confirmed pct(20) | stated / value_stated / share_percent | DE#L04 |
| L05 | RV wait value: waiting on wait.initial confirmed days(730) | stated / value_stated / wait_value | DE#L05 |
| L06 | RV wait none: waiting on wait.initial confirmed days(0) | stated / value_stated / wait_none | DE#L06 |
| L07 | RV limit value: B-stated | stated / value_stated / limit_value; value with per `day` | DE#L07 |
| L08 | RV limit value on a cover term with an amount: how_much on cover.daycare confirmed amt(500000) | stated / value_stated / limit_value | DE#L08 |
| L09 | RV limit none: how_much on a limit term printed with no cap | SKIP (no trusted source can derive status covered on a limit term in S3: registry text values derive unclear, read terms are untrusted, reviewed terms are guarded by P3; spec v2 section E row B10, a skipped row) | DE#L09 |
| L10 | RV admin value: how_much on admin.claim_intimation confirmed days(2), item none, signals false | stated / value_stated / admin_value (P25: admin value rows stay dormant in the W6 router but decide still handles them) | DE#L10 |
| L11 | near-miss for RV: how_much on cover.daycare bool(true) (covered with no limit, no value to state) | depends / no_rule / R14 | DE#L11 |
| L12 | near-miss: waiting on wait.initial text('Nil') | depends / no_rule / R14 | DE#L12 |
| L13 | near-miss: waiting on an extracted_unverified wait.initial days(730) | depends / unverified / R3 / read_unverified (no stated from an untrusted source) | DE#L13 |
| L14 | near-miss: cost_share on share.copay extracted_unverified pct(20) | depends / unverified / R3 (never stated) | DE#L14 |
| L15 | RV with named item: cost_share on share.copay pct(20), item `{cardiac,''}` | depends / category_not_item / R12 (no stated) | DE#L15 |
| L16 | how_much on a capped item with a confirmed share term: limit.room_rent amt(500000) plus share.copay pct(20) | stated / value_stated / limit_value; shareClear false | DE#L16 |
| L17 | R13 must-fire, no source, one subtest per ask (is_covered, how_much, waiting, cost_share) on a key with no entry and no product term | depends / not_stated / R13 / complete=false / gaps+ no_term_row | DE#L17 |
| L18 | R13 with a schedule entry whose status is not_stated | depends / not_stated / R13 / complete=false | DE#L18 |
| L19 | R13 near-miss: entry present with unclear text('hello') | depends / no_rule / R14 / complete=true (not not_stated) | DE#L19 |
| L20 | R14 Nil values, one subtest per cell on cover.daycare confirmed text: `nil`, `nill`, `null`, `na`, `n/a`, `n.a`, `n. a`, `not applicable`, `not available`, `none`, `not opted`, `-`, `--`, `---`, `—`, `–`, `''` (empty) | depends / no_rule / R14 / complete=true (each; never yes, never not_stated) | DE#L20 |
| L21 | NA cells on a limit term for how_much (limit.room_rent confirmed text from the L20 list) | depends / no_rule / R14 (never stated) | DE#L21 |
| L22 | values with a column bar, one subtest per character: `500000 BAR1 250000`, `500000 BAR2 250000`, `500000 BAR3 250000`, `500000 BAR4 250000`, `Yes BAR1 No`, and a bar at the start and the end, on cover.daycare (is_covered) and limit.room_rent (how_much) | depends / no_rule / R14 (is_covered) and depends / no_rule / R14 (how_much); never yes, never stated | DE#L22 |
| L23 | near-miss: the same number with no bar, amt(500000) | yes / covered_limit / R10 (is_covered); stated / limit_value (how_much) | DE#L23 |
| L24 | P11 confirmed "not covered": cover.daycare confirmed bool(false) | depends / no_rule / R14; never no | DE#L24 |
| L25 | boolean from a fact outside the six-key list, confirmed bool(true) (fact `room_rent_proportional`, term limit.room_rent, a real bool fact outside the list; `synthetic_other_flag` is not a registry key and would be dropped) | depends / no_rule / R14 | DE#L25 |
| L26 | the six boolean facts, one subtest per fact, confirmed bool(true), on the term the real fact map gives: day_care_covered, maternity_covered, restoration_available, mental_health_covered, cashless_non_network, portability_allowed | terms: day_care_covered->cover.daycare, maternity_covered->cover.maternity (fixture adds confirmed waiting_maternity days(0)), restoration_available->cover.restoration, mental_health_covered->cover.mental_illness: yes / covered / R11; cashless_non_network->admin.cashless, portability_allowed->admin.portability run as how_much: depends / no_rule / R14 (covered, no value to state; is_covered on admin is ask_term_mismatch) | DE#L26 |
| L27 | the six boolean facts confirmed bool(false) | depends / no_rule / R14 (never no) | DE#L27 |
| L28 | text values are always unclear: confirmed text('Covered'), text('Yes'), text('Not covered') | depends / no_rule / R14 | DE#L28 |
| L29 | reviewed boolean is unclear and reviewed terms are guarded: P(cover.daycare, reviewed, plain, status derived, bool(true)) | depends / guarded / R2 / guard_flags_unseen | DE#L29 |
| L30 | admin true on how_much: confirmed bool(true) on admin.claim_intimation, item none | covered status with no value to state: depends / no_rule / R14 | DE#L30 |
| M01 | co-pay 0 never reads as covered: is_covered on share.copay confirmed pct(0) | depends / ask_term_mismatch (not yes) | DE#M01 |
| M02 | deductible amount never reads as covered: is_covered on share.deductible confirmed amt(1000000) | depends / ask_term_mismatch | DE#M02 |
| M03 | sweep: how_much, waiting, cost_share over every fixture in K, L | verdict only stated or depends; never yes, never no | DE#M03 |
| M04 | sweep: is_covered over every fixture | verdict only yes or depends; never stated, never no | DE#M04 |
| M05 | multi key all yes: term_keys `[cover.daycare, cover.maternity]`, both confirmed bool(true), maternity wait trusted passed with C=I | yes / complete=true | DE#M05 |
| M06 | multi key, one yes and one depends (maternity term unverified) | depends; reason and row equal the depends term's | DE#M06 |
| M07 | two depends: key order `[A unverified, B conflict]` then `[B, A]` | reason of the first key in each order | DE#M07 |
| M08 | all stated: how_much on `[limit.room_rent, limit.icu]` both confirmed amounts | stated | DE#M08 |
| M09 | three keys valid (is_covered `[cover.daycare, cover.maternity, limit.icu]`) | handled (not form_invalid); verdict by the all-yes rule | DE#M09 |
| M10 | several keys with one R13: (a) is_covered `[cover.daycare, cover.opd]`, cover.daycare confirmed bool(true) (yes), cover.opd no entry and no product term; (b) how_much `[limit.room_rent, limit.icu]`, room_rent_limit confirmed amt(500000) (stated), limit.icu no entry | depends / not_stated / R13 / complete=false / gaps+ no_term_row (each; the combine takes the first depending term reason and row, complete is the AND over terms) | DE#M10 |
| M11 | multi key yes plus no | SKIP (P4: no `no` verdict exists, mixed_terms unreachable) | DE#M11 |
| O01 | every answer carries the same keys (engineVersion `decide/v3`, tableVersion `decision-table/v2`, holdingId, ask, verdict, reason, row, detail, complete, termKeys, terms, values, shareClear, citations, pages, quotes, gaps, notes, member), checked on a pre-check answer and on a table answer | keys present on both | DE#O01 |
| O02 | terms[] items carry termKey, verdict, reason, row, detail, source, status; one item per key in term_keys order | present | DE#O02 |
| O03 | values[] items carry termKey, role, kind, n, per, iso, confirmed; confirmed true when the deciding source is user-confirmed, false otherwise | present | DE#O03 |
| O04 | no member id, name, condition id or member date in the output: M1 `{id:'m-synth-1', name:'Synth Name', insuredSince:'2019-07-07', listedConditionIds:['c-synth-1']}`, JSON of output searched for each string, on a wait_running answer and a ped_listed answer | none found | DE#O04 |
| O05 | citations come only from a product term that is the deciding source: D = P(extracted_unverified, cite `{quote:'synthetic q', page:4}`) -> citations hold it; confirmed S plus P with a citation -> citations `[]`, pages `[]`, quotes `[]` | as stated | DE#O05 |
| O06 | member echo: member {asked:'spouse', resolvedCount:1}; asked `all` resolvedCount 2 | as stated | DE#O06 |
| O07 | complete flag: true for R1-R14 rows except R13, false for the six pre-checks and R13 (checked across the fixtures in A, B, L17) | as stated | DE#O07 |
| O08 | R13 complete flag (spec v2 M2 amends P9): is_covered on cover.opd with no entry and no product term | depends / not_stated / R13 / complete=false / gaps+ no_term_row | DE#O08 |
| O09 | shareClear is a boolean on is_covered and how_much answers over cover and limit terms | true for K06/K07, false for K01-K05 | DE#O09 |
| Q01 | term key not in TERM_KEYS (src/contracts/policy-terms.js), one subtest each: `foo.bar`, `cover.`, `cover.day_care` (old placeholder), `excl.01` | depends / form_invalid / P01 / complete=false (each) | DE#Q01 |
| Q02 | holdingId source: B-yes with R0 built from holding id `h-syn-1`; and A10 with record `null` | `h-syn-1` from record.holdingId; `null` when the record is invalid (ruling r2-1) | DE#Q02 |
| Q03 | pre-check row codes, on the fixtures of A01, A11, A15, A17, A18, A21, A23 | row P01, P02, P03, P04, P05, P06, P06 (spec v2 C.6) | DE#Q03 |
| Q06 | confirmed entry plus a sibling unconfirmed entry: is_covered on limit.room_rent, room_rent_limit confirmed amt(500000) plus own extracted_unverified room_rent_text text('synthetic no cap') | depends / conflict / R1 / sibling_slots (the confirmed entry is exempt only from the product-term comparison) | DE#Q06 |
| Q07 | reviewed product term beside a confirmed entry: confirmed day_care_covered bool(true) plus P(cover.daycare, reviewed, plain, bool(true), no cond, no exc) | depends / guarded / R2 / guard_flags_unseen (the reviewed-term guard does not depend on which source decides) | DE#Q07 |
| Q08 | detail precedence inside one row (first detail in the spec order wins): (a) limit.room_rent with room_rent_limit status conflicting plus room_rent_text text('x'); (b) reviewed P(cover.daycare) with exc `['synthetic exception']`; (c) F0 without signals and item `{other,'no stent'}` | (a) conflict / R1 / schedule_conflicting; (b) guarded / R2 / exception_list; (c) guarded / R2 / negation_signal_missing | DE#Q08 |
| Q11 | member map: (a) member in_law, one member relationToOwner in_law (I=2020-01-01, listed []); (b) member other, one member relationToOwner other; (c) member all, M1 self plus M2 with relationToOwner null (both listed []) | yes / covered / R11 each; resolvedCount 1, 1, 2 (all and unspecified take every member not on not_on_policy, whatever the relation) | DE#Q11 |
| Q13 | only a user-confirmed continuous-cover date counts: WM, I=2026-01-01, C given as own extracted_unverified continuous_coverage_since {iso:2026-01-01}, confirmed days(270), T0. Day-count end 2026-09-28, calendar end 2026-10-01, served end 2026-10-01; T0 is after it | depends / wait_anchor_unconfirmed / R8 / anchor_printed | DE#Q13 |
| Q21 | gap emission: (a) J05 fixture; (b) C13 fixture; (c) F04 fixture | (a) gaps+ conditions_untyped; (b) gaps+ reviewed_status_derived; (c) gaps+ exclusion_unclear | DE#Q21 |
| Z01 | purity grep from the legend over the four source files | prints 0 lines | DE#Z01 |
| Z02 | decide never throws, one subtest per call: `()`, `(undefined,undefined,undefined)`, `(null,null,null)`, `([],[],[])`, `('x',1,2)`, `(F0,R0,undefined)`, a form with a cyclic reference, a record with a cyclic reference, a form whose property getter throws, a record behind a Proxy whose `get` throws, Symbol and BigInt values in form and record fields, a 100000-entry term_keys array, a 1000-level nested item | no exception; verdict depends; complete=false | DE#Z02 |
| Z03 | same input twice gives deep-equal output (B-yes, a wait_running fixture, a multi-term fixture, a form_invalid fixture) | deepStrictEqual | DE#Z03 |
| Z04 | inputs not mutated: deep clone of form, record, today taken before the call; compared after; also all three inputs deep-frozen before the call | clones equal; no throw | DE#Z04 |
| Z05 | output is deeply frozen: every object and array (terms, values, citations, pages, quotes, gaps, member, termKeys) satisfies Object.isFrozen, on a pre-check answer, a yes, a stated and a multi-term answer | all frozen | DE#Z05 |
| Z06 | output never freezes or aliases the input: pass an unfrozen record with a product-term citation object and arrays; after the call the input objects are not frozen and mutating the input does not change the returned output | input not frozen; output unchanged | DE#Z06 |
| Z07 | no clock: run the same call under `t.mock.timers.enable({apis:['Date'], now:A})` and `now:B` (two years apart), with `Date.now` and `Math.random` replaced by throwing functions | outputs deep-equal; no throw | DE#Z07 |
| Z08 | the answer depends on `today` only through its argument: same fixture H12 with today 2026-09-30 and 2026-10-02 under one mocked system time | outputs differ exactly as H12 and H14 say | DE#Z08 |

## CW rows - combineHoldings and wordAnswer

Fixtures: `res(...)` is a real decide output (frozen), or a hand-built object with every H.6 key when the engine cannot produce the case (`no`, `mixed_terms`). `r_yes` = B-yes output, `r_dep` = R3 unverified output, `r_st` = B-stated output, `r_inc` = R13 output (complete=false).

| id | input | expected | command |
| --- | --- | --- | --- |
| P01 | combineHoldings(form, [r_yes], holdingCount) with holdingCount invalid, one subtest each: 0, -1, 1.5, '1', null, undefined, NaN, Infinity | depends / form_invalid | CW#P01 |
| P02 | form.holding invalid, one subtest each: 'x', -1, 1.5, null, undefined | depends / form_invalid | CW#P02 |
| P03 | results `[]`, holdingCount 1 | depends / no_holding / complete=false | CW#P03 |
| P04 | results `[r_yes]`, holdingCount 2 | depends / holding_missing / complete=false | CW#P04 |
| P05 | results `[]`, holdingCount 2 | depends / no_holding / complete=false (check 2 before check 3) | CW#P05 |
| P06 | one result yes, holdingCount 1 | card copies it: yes / covered / R11 / complete=true; same detail, termKeys, values, citations | CW#P06 |
| P07 | one result depends (r_dep), holdingCount 1 | copies: depends / unverified / R3 / read_unverified | CW#P07 |
| P08 | one result stated (r_st), holdingCount 1 | copies: stated / value_stated | CW#P08 |
| P09 | one result with complete=false (r_inc), holdingCount 1 | copies: complete=false | CW#P09 |
| P10 | two results both yes, holdingCount 2, form.holding 'all' | depends / multi_holding / complete=true | CW#P10 |
| P11 | yes plus no (hand-built), holdingCount 2 | depends / multi_holding (not mixed_terms) | CW#P11 |
| P12 | two results where one has complete=false | depends / multi_holding / complete=false | CW#P12 |
| P13 | three results, holdingCount 3, form.holding 'unspecified' | multi_holding; lines in input order | CW#P13 |
| P14 | card lists per policy: verdict, reason, row, detail, termKeys, values, citations, for every line (2 results with distinct values and citations) | each line equals its source result's fields | CW#P14 |
| P15 | integer form.holding with 3 results r0, r1, r2, holdingCount 3, form.holding 1 | depends / multi_holding; holdings order [r1, r0, r2] (0-based, spec v2 E C04); each line's `index` stays its input position (1, 0, 2) | CW#P15 |
| P16 | (a) form.holding 7 with 2 results, holdingCount 2; (b) 3 results with holdingCount 2 | (a) depends / multi_holding, original order; (b) depends / multi_holding / complete=true, holdings = all 3 results in input order (spec v2 B.3: rule 3 fires only when results are fewer than holdingCount) | CW#P16 |
| P17 | integer form.holding with one result (holding 1, holdingCount 1) | copies the result | CW#P17 |
| P18 | results not an array (`null`, `{}`, `'x'`) and entries that are null or numbers inside the array | `null`, `{}`, `'x'`: depends / no_holding / complete=false; a null or number entry inside the array: depends / holding_missing / complete=false (ruling r2-2); no throw | CW#P18 |
| P19 | combineHoldings never throws: `()`, `(undefined,undefined,undefined)`, `(null,null,null)`, a cyclic form, a throwing-getter form, a Proxy that throws, frozen inputs | no exception; verdict depends | CW#P19 |
| P20 | inputs not mutated and not frozen by the call (results array and its result objects cloned before, compared after, results array unfrozen); output deeply frozen; same input twice deep-equal | as stated | CW#P20 |
| P21 | no member id, name or date in the card: results built from the O04 fixture | JSON of the card holds none of them | CW#P21 |
| P22 | card from a holdingCount-2 call with a stated line and a yes line | verdict depends / multi_holding (lines keep their own verdicts) | CW#P22 |
| V01 | lead tokens, hand results: verdict yes -> `Yes.`, no -> `No.`, depends -> `It depends.`, stated -> lead `''`; and a result with an unknown verdict | exact lead strings; unknown verdict gives no Yes or No token | CW#V01 |
| V02 | text with an empty lead: wordAnswer(r_st) (B-stated, shareClear true) | lead `''`; text equals why with no leading space: `Room rent is covered up to INR 5,000 a day.` (empty parts are skipped when joining) | CW#V02 |
| V03 | form_invalid, ask_not_handled, bad_today, record_incomplete, ask_term_mismatch (one subtest each) | why `I need to check this one another way.`; text `It depends. I need to check this one another way.` | CW#V03 |
| V04 | member_not_on_holding | why `I could not find that person on this policy's member list.` | CW#V04 |
| V05 | member_ambiguous | why `More than one person on this policy matches, so tell me who you mean.` | CW#V05 |
| V06 | conflict, termKey cover.daycare | why `We read different values for <TERM_LABEL[cover.daycare]>, so this needs checking with the insurer.` | CW#V06 |
| V07 | guarded with detail negation_signal_missing, negation_question, negation_item_text (one subtest each) | text equals exactly `It depends. Your question asks about an exception or a "not", so I can't give a plain yes or no here.`; no term label in the text; the policy's exception is never stated (the template's own word "exception" is part of the fixed text, so the assert is equality, not absence) | CW#V07 |
| V08 | guarded with another detail: waiver_status, buyback_status, exception_list, guard_flags_unseen, guard_flag_x (one subtest each) | why `The wording for <term> has a condition or exception that changes the answer, so it depends on the details.` | CW#V08 |
| V09 | negation-only guard never states a policy exception: result guarded/negation_question whose `terms[0]` and `quotes` carry an exception sentence `'synthetic exception clause'` | text equals the V07 text; the exception sentence is absent | CW#V09 |
| V10 | unverified | why `The wording for <term> has been read but not yet checked by us.` | CW#V10 |
| V11 | member_excluded | why `Your schedule lists this as excluded for this member.` | CW#V11 |
| V12 | excluded, addon_not_bought, addon_unknown | `Your policy wording excludes <term>.` / `<term> is only paid with an add-on, and your schedule shows no add-ons bought.` / `<term> may only be paid with an add-on, and we could not tell from your schedule if you bought it.` | CW#V12 |
| V13 | wait_not_read | `<term> usually has a waiting period, and we have not confirmed yours yet.` | CW#V13 |
| V14 | wait_date_unknown with a wait value in values | `There is a waiting period of <wait>, and we could not confirm the date your cover first started.`; the wait token is in numbers | CW#V14 |
| V15 | wait_date_unknown with no wait value | `There may be a waiting period here, and we could not confirm its length or when your cover first started.`; numbers empty | CW#V15 |
| V16 | wait_running, detail anchor_printed, wait_end iso 2026-10-01 | `There is a waiting period of <wait>; counted from the date on your schedule, it ends on 1 October 2026.` | CW#V16 |
| V17 | wait_running, detail anchor_confirmed | `...; counted from the date you confirmed, it ends on 1 October 2026.` | CW#V17 |
| V18 | wait_anchor_unconfirmed | `There is a waiting period of <wait>; it may have passed, but the start date on your schedule is not yet confirmed.` | CW#V18 |
| V19 | ped_listed | `A pre-existing condition may be listed on this policy, and it can have its own waiting period.` | CW#V19 |
| V20 | limit_needs_* one subtest each | `The answer for <term> changes with your <X>.` with X = plan variant (plan_variant), sum insured (si_band), age (age_band), zone (zone), member type (member_type), add-on (addon_required), policy details (limit_needs_condition) | CW#V20 |
| V21 | covered_with_share, confirmed percent share on share.copay, values share pct(20) confirmed | `<term> is covered, but you pay 20% of each claim yourself.` | CW#V21 |
| V22 | covered_with_share, share from share.copay_age; again from share.copay_zone | `<term> is covered, but you may have to pay up to 20% of each claim yourself.` (each) | CW#V22 |
| V23 | covered_with_share, share.copay with values confirmed false (unconfirmed or non-trusted source) | `may have to pay up to` wording | CW#V23 |
| V24 | covered_with_share, confirmed amount share amt(1000000) | `<term> is covered, but the first INR 10,000 of a claim is yours to pay.` | CW#V24 |
| V25 | covered_with_share with no share value | `<term> is covered, but you may have to pay part of each claim yourself.`; no digit | CW#V25 |
| V26 | category_not_item | `<term> is covered as a category; whether this exact treatment is included is set out in your policy wording.` | CW#V26 |
| V27 | limit_vs_amount (amount_named and full_ask details), values limit amt(500000) per day | `<term> is covered up to INR 5,000 a day, so whether your bill is paid in full depends on the amount.` | CW#V27 |
| V28 | covered_limit, shareClear true | `<term> is covered up to INR 5,000 a day.` with no share line | CW#V28 |
| V29 | covered_limit, shareClear false, confirmed share pct(20) on share.copay | `... up to INR 5,000 a day. You also pay 20% of each claim.` | CW#V29 |
| V30 | covered_limit, shareClear false, share.copay_zone or unconfirmed value | `... You may also pay up to 20% of each claim.` | CW#V30 |
| V31 | covered_limit, shareClear false, no share value | `... You may also pay part of each claim yourself.` | CW#V31 |
| V32 | covered | `<term> is covered under your policy.` with lead `Yes.` | CW#V32 |
| V33 | value_stated share_percent on share.copay (confirmed), then on share.copay_age and share.copay_zone | `You pay 20% of each claim yourself.`; then `You may have to pay up to 20% of each claim yourself.` | CW#V33 |
| V34 | value_stated share_amount | `The first INR 10,000 of a claim is yours to pay.` | CW#V34 |
| V35 | value_stated share_none on share.deductible, then on share.copay | `No deductible is printed for your policy.`; `No co-payment is printed for your policy.` | CW#V35 |
| V36 | value_stated wait_value, wait_none | `The waiting period for <term> is <wait>.`; `No waiting period is printed for <term>.` | CW#V36 |
| V37 | value_stated limit_value with shareClear true and false | as V28 and V29 (lead empty for stated) | CW#V37 |
| V38 | value_stated limit_none | `No cap is printed for <term>.` | CW#V38 |
| V39 | value_stated admin_value | `For <term>, your policy prints <value>.` (value comes from values, number token listed in numbers) | CW#V39 |
| V40 | not_stated, no_rule | `Your policy does not say anything we could read about <term>.`; `We could not reach a clear answer for <term> from your policy.` | CW#V40 |
| V41 | mixed_terms (hand-built) | `Your question touches more than one part of the policy, and they point different ways.` | CW#V41 |
| V42 | multi_holding card with 2 lines | text starts `You have more than one policy; here is what each one says.` and holds `Policy 1: <lead> <why>` and `Policy 2: <lead> <why>`, in the card's line order | CW#V42 |
| V43 | no_holding, holding_missing | `I could not read every policy for this question.` | CW#V43 |
| V44 | amount format: values amt 300000 paise, amt 150000000 paise, amt 5000 paise, amt 99 paise | numbers hold `INR 3,000`, `INR 15,00,000`, `INR 50`, `INR 0.99` (all four asserted; spec v2 D amount = paise / 100 with en-IN grouping, so 99 paise prints `0.99`) | CW#V44 |
| V45 | percent `20%`; date from iso `2027-06-01` gives `1 June 2027`; per codes day, claim, year, policy and none give ` a day`, ` per claim`, ` a year`, ` per policy`, nothing | exact tokens | CW#V45 |
| V46 | wait length formatting: values days(730), days(30), days(45), months(24) | `730 days`, `30 days`, `45 days`, `24 months` (the stored kind is printed; no day-to-month conversion in wording) | CW#V46 |
| V47 | numbers array equals the number tokens printed, each exactly once per print, each one derived from result.values | equal | CW#V47 |
| V48 | number check: remove every numbers token, every `Policy N:` label and the `(page N)` suffix from text; no `\p{Nd}` remains (run over every wording fixture in this file) | no digit left | CW#V48 |
| V49 | digits in non-value fields are never printed: result.detail `si_band=5l`, result.reason with digits, member {asked:'spouse', resolvedCount:2}, termKeys with digits, a values entry with n null | none of those digits appear in lead plus why | CW#V49 |
| V50 | every number, date and verdict token in the text exists in the engine output: for each fixture, each token in numbers matches a values entry; lead is Yes. only when verdict is yes, No. only when no, It depends. only when depends | as stated | CW#V50 |
| V51 | no member detail: result.member {asked:'spouse', resolvedCount:1}, relation words, condition names, `termKey` raw strings (`cover.daycare`) | none appear in text | CW#V51 |
| V52 | quote is the first citation, unchanged: citations `[{quote:'synthetic quote 5,00,000', page:3},{quote:'second', page:9}]` | quote `synthetic quote 5,00,000` byte for byte; the second is absent | CW#V52 |
| V53 | text ends with the quote: `<lead> <why> "synthetic quote 5,00,000" (page 3)`; quote is last | exact | CW#V53 |
| V54 | no citation: citations `[]` with a filled `quotes` array | quote null; text has no quotation marks block and no `(page` | CW#V54 |
| V55 | a quote with digits is not subject to the number check and is not added to numbers | numbers excludes it | CW#V55 |
| V56 | citation with no valid page integer (page missing, 0, or `'3'`) | quote null; text has no quotation block and no `(page` (ruling r2-3) | CW#V56 |
| V57 | citations only from the deciding source: decide fixtures O05 passed through wordAnswer (D = confirmed schedule with a P that has a citation) | quote null | CW#V57 |
| V58 | draft flag: always true, on every result | `draft:true` | CW#V58 |
| V59 | share.voluntary_copay is not a may-key: covered_with_share with confirmed pct(20) on share.voluntary_copay; value_stated share_percent on share.voluntary_copay | `<term> is covered, but you pay 20% of each claim yourself.`; `You pay 20% of each claim yourself.` (spec v2 D: SHARE_MAY_KEYS is closed to share.copay_age and share.copay_zone) | CW#V59 |
| V60 | result yes / covered whose termKey is not in TERM_LABEL (`foo.bar`) | lead `It depends.`; why `I need to check this one another way.`; numbers [] (ruling r2-4: no Yes without a label) | CW#V60 |
| V61 | wordAnswer never throws: `()`, `undefined`, `null`, `[]`, `'x'`, `5`, a cyclic object, a throwing getter, a Proxy that throws, a result with NaN, Infinity or negative n in values, a result with unknown reason, a result with values not an array | no exception; returns `{lead, why, quote, text, numbers, draft:true}` with numbers `[]`; no digit in lead plus why | CW#V61 |
| V62 | non-result input, one subtest each: `null`, `'x'`, `5`, `[]`, `{}` | lead `It depends.`; why `I need to check this one another way.`; quote null; text `It depends. I need to check this one another way.`; numbers []; draft true (ruling r2-5) | CW#V62 |
| V63 | same input twice deep-equal; input not mutated (clone compare); input not frozen by the call; output (and its numbers array) deeply frozen | as stated | CW#V63 |
| V64 | purity grep from the legend over the four source files, rerun here | prints 0 lines | CW#V64 |
| V65 | clock: same result under two mocked system times; Date.now and Math.random throwing | equal text | CW#V65 |
| Q20 | values vocabulary over every decide-produced fixture used in this file | every values entry: role in {limit, share, wait, wait_end, value}; kind in {amount, percent_of_si, percent_of_claim, days, months, count, date}; per in {claim, year, day, policy, null} | CW#Q20 |
