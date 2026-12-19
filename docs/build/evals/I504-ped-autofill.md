# Evals I504: PED autofill and review

Plan: `docs/build/plan-i504-ped-autofill.md`. Synthetic data only. Members are ANITA RAO (self), VIKRAM RAO (spouse) and MIRA RAO (daughter), read from a page 1 member table with Name and Relation headers. The conditions Glimmerosis, Fernitis, Zarvox Syndrome and Tolbin are invented. The ICD codes are well-formed but used only as shapes.

The direction column says what each row protects:
- READ: the item must be read.
- OUT: the item must stay out.
- SAME: behaviour must not change from base.

Base-vs-branch: each SAME row must give the same output on `origin/main` (via `git show` into a scratch dir) and on the branch.

## Extractor (T1), `extractInsuredMembers(pages)`

| # | Dir | Input (page 4 or 9 added to the page 1 member table) | Pass |
| --- | --- | --- | --- |
| E1 | READ | p4 table with a 1-row header (5 cells as in the plan). Row: `Plan A | ANITA RAO | | Pre Existing Disease Loading:Glimmerosis | ` | ANITA `listedConditionsRaw` = `['Glimmerosis']`, ids `['other']` |
| E2 | READ | Same, with the word in the declared-PED cell: `... | | | Glimmerosis` | ANITA raw `['Glimmerosis']` |
| E3 | READ | Header wrapped over 2 rows: row0 `Plan/Add On | Name of Insured | Exclusion/Exclusion | Loading | Special Condition / Declared Pre-`; row1 `name | Person | Wavier ** | Reason | existing Disease`; then data row for VIKRAM with `Loading:Fernitis` | VIKRAM raw `['Fernitis']` |
| E4 | READ | Plan-name stub row `s | | | | ` after E1's data row | ANITA raw still `['Glimmerosis']`. No warning, no new member |
| E5 | READ | Two p4 rows for ANITA: `Loading:Glimmerosis` and `Loading:Zarvox Syndrome` | ANITA raw `['Glimmerosis','Zarvox Syndrome']` (2 items) |
| E6 | READ | p4 as text lines: `Plan A ANITA RAO Pre Existing Disease Loading:Glimmerosis` | ANITA raw `['Glimmerosis']` |
| E7 | READ | Text line with a known word: `Plan A VIKRAM RAO Pre Existing Disease Loading:Diabetes Mellitus` | VIKRAM ids `['diabetes']` |
| E8 | OUT | Text line naming nobody on the policy: `Plan A KABIR SEN Pre Existing Disease Loading:Fernitis` | No member gains an item. Member count unchanged |
| E9 | OUT | Text line where the name matches 2 members (`... RAO Pre Existing Disease Loading:X`, with only the surname) | Nothing attached (fewer than 2 name words, or ambiguous) |
| E10 | OUT | p4 row with only an exclusion: `Plan A | MIRA RAO | Exclusion:Tolbin | | ` | MIRA listed empty (Exclusion is never read) |
| E11 | OUT | Loading cell `Premium Loading:10%` (not a PED loading) | No item |
| E12 | OUT | Declared-PED cell `Pre Existing Disease` alone | No item (generic) |
| E13 | OUT | Cell `NIL` / `-` / `None` | No item (existing NO_CONDITION) |
| E14 | SAME | Base fixture: member table with a `Pre-existing disease` column `Diabetes, Asthma` | ids `['diabetes','asthma']`, raw unchanged |
| E15 | SAME | Base fixture: medical-history table by member number | Same output as base |
| E16 | SAME | Every row of `tests/fixtures/policy-members/party-guard-corpus.json` | Members and warnings identical to base |
| E17 | SAME | Member table already has pedText `Asthma`, and p4 lists `Loading:Fernitis` for the same member | Member-table text wins (`['Asthma']`), as on base |
| E18 | OUT | p4 table only, with no p1 member table | `no_members_found`. The p4 table adds nobody |

## Prefix and regex unit rows (T1, `condition-lexicon.js`)

| # | Dir | Input | Pass |
| --- | --- | --- | --- |
| E33 | READ | `parseListedConditions('Pre-existing Disease Loading : Zarvox Syndrome')` | raw `['Zarvox Syndrome']` |
| E34 | READ | `parseListedConditions('Loading: Fernitis')` | raw `['Fernitis']` |
| E35 | SAME | `parseListedConditions('Fernitis loading noted')` | raw `['Fernitis loading noted']` (no strip in the middle of text) |
| E36 | OUT | `parseListedConditions('Exclusion:Tolbin')` through the p4 path | Not read (column rule). The lexicon does not strip `Exclusion:` |

## Annexure (T1, `readAnnexureConditions`)

| # | Dir | Input p9 lines | Pass |
| --- | --- | --- | --- |
| A1 | READ | `Member Name : ANITA RAO` / `Health Condition : Pre Existing Disease` / `Health Conditions Elaboration` / `ICD CODE Description` / `M25.9` / `K76.0` / `E78.5` / `Joint disorder, unspecified` / `Fatty liver, other` / `Lipid disorder, other` | ANITA details = 3 pairs in order (M25.9 to Joint..., and so on). No new member |
| A2 | READ | A1 for VIKRAM with no p4 row for him | VIKRAM raw = 3 descriptions (fallback rule D5), all ids `other` |
| A3 | READ | A1 plus an E1 p4 row for ANITA | ANITA raw `['Glimmerosis']` only. Details 3. No chip per description |
| A4 | OUT | Counts differ (3 codes, 2 descriptions) | Details = 3 codes with `text: ''`. No pairing |
| A5 | OUT | `Health Condition : None` | Nothing attached |
| A6 | OUT | Annexure for `KABIR SEN` (not a member) | Nothing attached. Member count unchanged |
| A7 | OUT | Lines `9`, `12.5`, `25-01-2024`, `M2`, `m25.9` | Not codes (ICD regex verified by the architect) |
| A8 | SAME | `Member Name : ANITA RAO` with no relation anywhere | Still adds no member (`:534-536` unchanged) |

(The A rows are E-numbered in the test file as E18a-E18h.)

## Machine and service (T3)

| # | Dir | Case | Pass |
| --- | --- | --- | --- |
| E19 | READ | ANITA listed raw `['Glimmerosis','Zarvox Syndrome']`, ids `['other']` | The declared view has 2 listed items with keys `other:glimmerosis` and `other:zarvox syndrome`, labels as printed, `kept: true` |
| E20 | READ | Listed `['Diabetes Mellitus','Glimmerosis']` | Keys `diabetes` and `other:glimmerosis` |
| E21 | READ | Answer `keptListed: ['other:glimmerosis']` (Zarvox unticked) | One dispute fact whose sealed value text is `other:zarvox syndrome`. No declaration row is written for listed items |
| E22 | OUT | `keptListed: ['other:Glim']`, `['other:']` or an unknown key | 400 `kept_listed_invalid` |
| E29 | READ | Reopen an answered ANITA row with the correct ifMatch | The step is `declared_conditions` again, only for ANITA. Revision is strictly greater than every earlier revision. The disputed item shows `kept: false`. Own declarations show in `alreadyTold` |
| E30 | OUT | Reopen with a stale ifMatch, a row of another household, a `not_on_policy` row, or an unanswered row | Conflict / 404 / step invalid. Nothing is written |
| E31 | SAME | Legacy dispute value `other` | `isDisputedLabel('Glimmerosis', {'other'})` is true (old behaviour kept) |
| E32 | SAME | Base households with 1 or 0 `other` items, and the full setup machine tests | Same view apart from the added `key`/`kept` fields. Fixture diff limited to those keys |

## Repository (T2)

| # | Dir | Case | Pass |
| --- | --- | --- | --- |
| E23 | READ | Confirmed row with stored listing NULL. A re-read with the same printed name and listing `{ids:['other'], raw:['Glimmerosis']}` | The listing is updated, `conditions_answered_at` is NULL and revision is +1. State, member_id and relation_to_owner are unchanged |
| E24 | OUT | Confirmed row with a stored listing. The re-read has a NULL listing or fewer raw items | Row untouched (fail-safe) |
| E25 | OUT | Confirmed row, but the re-read prints a different name at that key | Owner row untouched. The new person goes to `#1` (base rule) |
| E26 | SAME | Re-read identical to the stored data | No write. Revision unchanged (idempotent) |
| E27 | READ | Raw column test: `listed_conditions_enc` starts with `enc1.` and contains no plain condition word | Pass |
| E28 | OUT | `details` with a bad code (`ABC`) or text longer than 160 characters | `INVALID_REQUEST`. The holding-members service logs the code only |

## Frontend (T4)

| # | Dir | Case | Pass |
| --- | --- | --- | --- |
| E37 | READ | Fixture with 2 `other:` items | 2 separate chips with their own labels. Unticking one sends only the other key |
| E38 | READ | Ready view, "Review conditions" | Calls the BFF reopen, then renders the step with disputed items unticked |
| E39 | OUT | DTO allow-list | No `details` code or text outside the member card. No new fields leak into the chat gate |
| E40 | SAME | Old backend fixture with no `key` or `kept` on listed items | The schema accepts it (`key` and `kept` are optional). Chips fall back to `conditionId` as the key and to kept=true |
