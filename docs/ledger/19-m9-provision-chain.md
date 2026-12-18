# M9 — Provision chain + IRDAI checks (Kulkarni reviewer)

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027 · Build starts 2027-02-08 (after MS1, 7 Feb 2027)

Board: B2C Ledger 2027 (#6), Module "M9 Provision chain", labels `module:m9`, `ledger-2027`, `area:backend`, `repo:backend`. Epic plus T0-T20 in five milestones (PC1-PC5). Issue bodies are in `docs/ledger/m9-issues.json`.

Code facts in this chapter were read from `origin/main` (dd4ade05 era, migrations up to 094). Line numbers move; re-check before a build.

## 1. Purpose

A model can read every clause right and still get the policy wrong, because the answer depends on how clauses change each other. Example chain: a coverage grant on page 8, an exclusion on page 24, an exception to that exclusion on page 51, and an endorsement on page 89 that replaces part of the exclusion. Reading one clause at a time gives the wrong answer.

M9 adds a reviewer to CoverSaath that:
1. keeps the structure of the policy packet (wording, schedule, endorsements);
2. turns clauses into provision objects and connects them with typed links;
3. works out which provisions are in force for this person (version, plan variant, add-ons, policy year);
4. traces what an endorsement changes;
5. lets deterministic code evaluate the connected provisions;
6. checks printed values against a curated IRDAI requirements library;
7. keeps four uncertain cases apart (potential_variance, missing_information, ambiguous, conflicting);
8. sends uncertain findings to a review loop (owner plus a blind model cross-check), and logs every decision.

The idea is adapted from two posts by Sachin Kulkarni (Comply). The posts name the components and the reasoning order. They do not say how links are made or which technology is used. This chapter decides that for CoverSaath.

North star: **code owns every verdict; model output only proposes** (`extracted_unverified`). No fact is invented beyond the sources and code read.

Non-goals:
- No graph database, no new vendor, no new dependency.
- No legal advice, no claim prediction, no "violation" wording to users.
- No change to the G3 210 question set answers (a gate in T20 proves it).
- No prod data on a laptop, in a fixture, in a prompt or in a commit.

## 2. Kulkarni components -> CoverSaath map

| Kulkarni component | Exists today | Gap M9 closes |
|---|---|---|
| Full packet | wording + endorsement + other docs linked to a holding (`migrations/065_holding_documents.sql`, `holdings-service.js:399`, `chat-v1-service.js:653`) | none |
| Structure kept | pages, blocks, table rows (`policy-structuring/sectioner.js:53-70`); clause has `page`, `sectionPath` (one title only), `blockIndexes` | heading path, table cell context and footnote anchor are not kept per clause |
| Provision objects | clause `kind` by keyword (`policy-evidence/clauses.js:10`); a retrieval aid only, never a decision | no provision registry (defined term, Excl code, add-on name, subject terms) |
| Typed links | none; a carve-out exists only inside one clause (`insurance-rules/clause-verdict.js:9-22`) | DEFINES, EXCLUDES, EXCEPTS, MODIFIES, REPLACES, BUYS_BACK |
| Applicability | product version by UIN and start date (`insurance-rules/fss-version-match.js`); whole-layer source rank (`insurance-rules/source-hierarchy.js`, `SOURCE_PRIORITY`) | per-clause in-force check (plan variant, add-on held, member, policy year) |
| Impact trace | none | walk links from the hit clause |
| Requirements library | `decision-catalogue/official-sources.js` (curated, dated, applicability, `validateOfficialSource`); IRDAI Excl codes inside `clause-verdict.js` (`EXCLUSION_CODE` line 21, `BUY_BACK` line 28); the prompt bans IRDAI from general knowledge (`ai-analysis/prompt-pack.js:48`) | curated IRDAI rule set, selector, evaluator |
| Exception states | `known / conflict / unknown` (`insurance-rules/evidence-state.js`), Depends | potential_variance, missing_information, ambiguous, conflicting |
| Reviewer + audit | none | queue, blind cross-check, owner approve or override, decision log |
| Metrics | G3 210 + held-out, 0 wrong Yes/No | cite recall and precision, missed findings, false positives, review time |

**India note:** there are no state endorsements in Indian health cover. "Jurisdiction + date" in the posts becomes: the IRDAI rule version by effective date, the product filing version (UIN version), plan variant, add-ons held and policy year.

## 3. Design decisions (expanded)

### D1. Links come from code first
Closed marker rules make links. Each rule is a fixed regex on printed clause text plus a target test (clause number named, Excl code named, or at least two shared subject terms). No model reads text to decide a link in this step. Every rule is tested both ways (one row that must link, one row that must not).

Direction convention, fixed for all link types: `from_clause_id` is the acting clause, `to_clause_id` is the clause it acts on. Read the row as "from `<TYPE>` to".

All examples below are synthetic.

**DEFINES** (from = the definition clause, to = a clause that uses the defined term)
- Marker: a quoted or heading-led term followed by a defining verb.
  `/(?:^|\n)\s*(?:["“”'‘’][^"“”'‘’\n]{2,60}["“”'‘’]|[A-Z][A-Za-z\- ]{2,60})\s+(?:means|shall mean|is defined as|refers to)\b/`
  The defined term must be the first words of the clause, or the clause title.
- Target test: the using clause holds the defined term as a whole word (case-folded).
- Positive: `"Day care treatment" means a medical procedure that needs less than 24 hours in hospital.` and a benefit clause `We will pay for day care treatment listed in the schedule.` -> DEFINES.
- Negative: `Treatment that means a stay under 24 hours is paid as day care.` The word "means" is not led by a defined term -> no link.

**EXCLUDES** (from = the exclusion clause, to = the benefit or limit clause it removes cover from)
- Marker: clause `kind` is `exclusion` by `classifyClause`, or it holds an Excl code.
  `/\b(?:we|the company|the insurer)\s+(?:will|shall)\s+not\s+(?:pay|cover|be liable)\b|\bnot (?:covered|payable|admissible)\b|\bCode\s*[–—-]\s*Excl\s?\d{2}\b/i`
- Target test: at least one shared benefit subject term (a noun phrase of two or more letters after stop-word removal; the same `contentTerms` list that `clause-answer.js` uses) with a clause of kind `benefit`, `limit` or `waiting_period`.
- Positive: `We will not pay for dental treatment. Code - Excl05` and `We will pay for dental treatment needed after an accident.` -> EXCLUDES (shared term "dental treatment").
- Negative: the same exclusion and `We will pay for room rent up to 1% of the sum insured.` -> no link (no shared benefit term).

**EXCEPTS** (from = the exception clause, to = the exclusion it carves out of)
- Marker:
  `/\b(?:unless|except(?:\s+(?:for|when|where|if))?|other than|save (?:for|where)|shall not apply to|does not apply (?:to|when|where)|provided (?:that|however))\b/i`
- Target test: the clause names the exclusion by Excl code or by clause number, or shares two or more subject terms with an exclusion clause.
- Positive: `Code - Excl05 shall not apply to dental treatment needed after an accident.` -> EXCEPTS to the dental exclusion.
- Negative: `Claims are paid except where the documents are missing.` The marker matches but names no exclusion and shares no subject terms -> no link (it is a condition).
- Same-clause carve-outs ("not covered unless ...") stay inside `clause-verdict.js`; they do not create a link to self.

**MODIFIES** (from = the modifying clause, to = the clause it changes but does not remove)
- Marker:
  `/\b(?:notwithstanding|in addition to|(?:is|are|stands?) (?:hereby )?(?:amended|modified)|amended (?:to|as)|read (?:as|with))\b/i`
- Target test: the clause names the target by clause number, section name or Excl code, or shares two or more subject terms with it.
- Positive: `Notwithstanding clause 4.2, the waiting period for cataract is 12 months.` -> MODIFIES clause 4.2.
- Negative: `The terms of this policy may be amended with prior approval of the Authority.` The marker matches but no target is named -> no link.

**REPLACES** (from = the new clause, to = the old clause that no longer applies)
- Marker:
  `/\b(?:in lieu of|deleted and replaced|shall be replaced (?:by|with)|substituted (?:by|with|for)|stands (?:deleted|replaced)|supersedes?)\b/i`
- Target test: same as MODIFIES.
- Positive: `Clause 4.2 is deleted and replaced with: the waiting period for cataract is 12 months.` -> REPLACES clause 4.2.
- Negative: `Replacement of a lost policy document is free of charge.` No marker phrase matches -> no link.

**BUYS_BACK** (from = the add-on clause, to = the exclusion it buys back)
- Marker: the from clause has `kind = endorsement` (rider, add-on, optional cover) and
  `/\b(?:covers?|will (?:pay|cover)|buy[- ]?back|opted|optional cover|available as an add[- ]?on)\b/i`
- Target test: it names an Excl code (`EXCLUSION_CODE`), or shares two or more subject terms with an exclusion clause. A code in the closed `BUY_BACK` map (17, 18) also counts.
- Positive: `Maternity add-on: covers delivery expenses otherwise excluded under Code - Excl18.` -> BUYS_BACK to the Excl18 clause.
- Negative: `Personal accident add-on: pays a lump sum on accidental death.` No Excl code and no shared exclusion terms -> no link.

A link is built only between clauses of the same holding (the wording, the schedule and the linked endorsements). A clause of another household never takes part.

### D2. The model only proposes links
Behind its own flag (`PROVISION_LINK_PROPOSER_ENABLED`, off unless exactly `true`), the privacy gate and current consent, a model may propose a link the markers missed. The row is stored with `origin = model_proposed`, `status = proposed`, and the output is `extracted_unverified`. A proposed link **never** feeds a verdict. It counts only after `status = accepted` (owner decision in the review loop, section 11). While a needed link is only proposed, the finding state is `ambiguous`.

### D3. No graph database
Invariant 7: add infrastructure only for measured need. One Postgres table `provision_links` plus an in-memory walk is enough for the sizes involved (one holding holds tens to a few hundred clauses). Depth cap 4, cycle guard. Revisit only with a measured query that this cannot serve.

### D4. Code owns the verdict
The evaluator (section 8) runs over the resolved chain and extends `clause-verdict.js`. The model writes only the plain-English "why", copying from the chain, and the guard still checks that every quote is printed. A link whose effect is unclear (narrows? replaces? one cover only?) becomes `ambiguous`. Code never guesses.

### D5. The IRDAI library is curated by hand
Hand-curated from official circulars, each rule with id, circular, paragraph, dates, product scope, check type and threshold (section 10). No crawler. User wording is FOR LEGAL REVIEW and a `blocked:legal` label sits on the wording tasks. The user-facing state name is "differs from IRDAI rule" (`potential_variance`), never "violation", because only a regulator or a court decides that.

The existing prompt rule stays: the model never states IRDAI rules from general knowledge. IRDAI text reaches the user only from the library, through code.

### D6. Reviewer path
An uncertain finding goes to a queue. A blind second model gives its own verdict without seeing the code verdict. The owner approves or overrides with a reason, using a script on the prod host (no prod data on a laptop). The decision is logged. Overrides come back as synthetic eval rows, never as prod text. Until review, the user sees "ask your insurer" plus what to ask. Nobody on the team is an insurance expert, so the owner's review is a reading check; the judgement comes from code rules and the blind cross-check.

## 4. Provision object schema

A provision is one clause plus the facts code derived from it. It is derived on use from the clauses (`buildClauses`), and it is not stored as a table in M9 (only links and review decisions are stored). Keeping it derived means erasure has one fewer store.

```
Provision {
  provisionId        string   // equals clauseId, "<documentId>:<chunkId>" (clauses.js buildClauses)
  documentId         string
  holdingId          string
  documentKind       enum     // wording | schedule | endorsement | other (holding_documents.kind)
  layer              enum     // a key of SOURCE_PRIORITY (endorsement 700 ... marketing 0)
  kind               enum     // grant | definition | exclusion | exception | condition | limit | waiting_period | endorsement | addon | schedule_fact | procedure | other
  page               integer
  headingPath        string[] // T4: full path, outermost first
  tableRef           { rowIndex, columnHeader, rowHeader } | null   // T4
  footnoteAnchor     string | null                                  // T4: marker such as "*" or "1" and the page it resolves on
  definedTerm        string | null     // DEFINES source
  exclCode           string | null     // "01".."18" from EXCLUSION_CODE
  addonName          string | null     // BUYS_BACK source
  subjectTerms       string[]          // contentTerms of title + text, sorted, deduplicated
  clauseNumber       string | null     // "4.2" if the heading or first words carry one
  textDigest         string            // sha256 of NFC text (clauses.js digestOf)
  quote              string            // first 160 characters on a word boundary, for citations
}
```

Mapping from today's clause kinds (`CLAUSE_KINDS` in `contracts/policy-evidence.js`): `benefit` -> `grant`; `endorsement` -> `endorsement` (or `addon` when the title or text names an add-on, rider or optional cover); `exclusion`, `limit`, `waiting_period`, `condition`, `definition`, `schedule_fact`, `procedure`, `other` stay as they are. `exception` is a provision kind only: a clause that holds an EXCEPTS marker and names an exclusion.

The registry never decides coverage. It carries facts for the link builder and for citations.

## 5. `provision_links` table (migration 095)

Next free migration number on `origin/main` is 095 (094 is the last).

| Column | Type | Rule |
|---|---|---|
| id | text PRIMARY KEY | length 1-100, same style as `holding_documents.id` |
| household_id | text NOT NULL | REFERENCES households(id) |
| holding_id | text NOT NULL | REFERENCES policy_holdings(id) ON DELETE CASCADE |
| from_clause_id | text NOT NULL | clause id (not a foreign key: clauses are derived) |
| to_clause_id | text NOT NULL | CHECK from_clause_id <> to_clause_id |
| link_type | text NOT NULL | CHECK IN ('DEFINES','EXCLUDES','EXCEPTS','MODIFIES','REPLACES','BUYS_BACK') |
| origin | text NOT NULL | CHECK IN ('rule','model_proposed','reviewer') |
| rule_id | text | marker rule id for `rule` origin, e.g. `excepts-unless-v1`; NULL for others |
| status | text NOT NULL | CHECK IN ('proposed','accepted','rejected'); `rule` origin starts `accepted`, `model_proposed` starts `proposed` |
| created_at | text NOT NULL | ISO timestamp, same style as the other tables |

- UNIQUE (holding_id, from_clause_id, to_clause_id, link_type).
- Index on (household_id, holding_id) and on (holding_id, to_clause_id).
- Row level security on, no policy, `REVOKE ALL` from `anon` and `authenticated` in the same migration (`tests/rls-coverage.test.mjs` fails otherwise).
- Nothing here is sensitive text: every column is an id, a closed enum or a timestamp. No clause text is stored. Therefore no seal is needed. A test proves no raw clause text column exists.
- Erasure: links are erased with the holding (ON DELETE CASCADE), with the household, with a document withdrawal or re-read (a re-read can change clause ids), and on consent withdrawal through `memory-erasure.js` (the same path `holding_documents` uses). Every one of these paths gets a test.
- Rollback: expand-only. Revert the code; a synthetic-only project may drop the table.

## 6. Applicability inputs (T9)

For each provision, the resolver returns `in_force: true | false | unknown` and a reason code.

| Input | Source | How it is used |
|---|---|---|
| Product version | `fss-version-match.js` (`matchFssVersion`, outcomes `matched`, `no_match`, `version_unresolved`, `synthetic_only`) | a clause from a document whose version does not match the matched product version is `false`; `version_unresolved` makes it `unknown` |
| Start date | the own-PDF start date (`extracted_unverified`) | picks the version window; also the base of the policy year |
| Plan variant | the confirmed policy profile | a clause that names a variant (for example a "Plan B" table column) applies only to that variant |
| Add-ons held | the confirmed holding add-ons | a BUYS_BACK source clause is in force only if its add-on is held |
| Member | `holding_members` | a clause scoped to a member group (child, senior) applies only to a matching member |
| Policy year | start date and the event date | waiting periods and sub-limits are judged by the year of cover |
| Portability date | holding continuity data | continuity credit can shorten a waiting period; unknown continuity gives `unknown` |
| Layer | `SOURCE_PRIORITY` | an endorsement outranks the schedule, the schedule outranks the wording |

Any `unknown` that a verdict needs makes the finding `missing_information` (a fact is absent) and names what is missing.

## 7. Impact-trace algorithm (T10)

Input: a hit clause id, the accepted links of the holding, the applicability map. Output: the ordered effective set plus the edges walked.

1. Start the queue with the hit clause. `visited = {}`. depth = 0.
2. Take accepted links only (`status = accepted`; `origin = rule` or `reviewer`). Ignore `proposed` and `rejected`.
3. For each queued clause, collect links where it is `from` or `to`. Add the other clause to the next level if it is in force (`true` or `unknown`; `false` is dropped with a reason).
4. Cycle guard: a clause already in `visited` is not queued again. A cycle found sets `trace_flag = link_cycle`.
5. Depth cap 4: clauses beyond depth 4 are not walked. Reaching the cap with unwalked links sets `trace_flag = chain_too_deep`.
6. REPLACES: when the `from` clause is in force, the `to` clause is dropped from the effective set and recorded as `superseded_by`. If the `from` clause is not in force, the old clause stays.
7. MODIFIES: both clauses stay. Order them by `SOURCE_PRIORITY` of their layer, highest first, then by document order. The evaluator reads them in that order.
8. DEFINES, EXCLUDES, EXCEPTS, BUYS_BACK: the edges stay in the output; no clause is dropped.
9. Any `trace_flag` makes the finding `ambiguous` (section 9).

Pure function, no I/O, no model. Same input gives the same output.

## 8. Chain evaluator (T11)

Order is fixed: **grant -> exclusion -> exception -> endorsement.**

1. Resolve the effective set (section 6, section 7).
2. Find the grant: an in-force `grant` provision whose subject terms cover the topic. None -> verdict null, state `missing_information` (names the document or section expected).
3. Find exclusions linked by EXCLUDES to the grant, in force. None -> `covered` (with the printed limit if one exists).
4. For each such exclusion, find EXCEPTS clauses in force. If the person's printed facts meet the carve-out condition -> `covered`, reason names the condition. If not met -> `not_covered`. If the facts needed are unknown -> `depends` with state `missing_information`.
5. Apply endorsements: REPLACES has already swapped the clause in the effective set; MODIFIES changes order; BUYS_BACK on an exclusion makes the exclusion not apply when the add-on is held. Then re-run steps 2-4 once on the changed set.
6. Existing waiting-period rules stay: a waiting period never makes a flat No (`clause-verdict.js:24`, `WAITING_CODES`). It gives Depends with the printed period.
7. Cite: every clause whose removal changes the verdict is cited (leave-one-out: re-run the evaluator without each chain clause; if the verdict or state changes, that clause is a flip clause). Plus the grant, the winning exclusion and the winning exception.
8. Output: `{ verdict: covered | not_covered | depends | null, state, citations[], chain[], trace_flags[] }`.

The model writes the "why" from this object. The answer guard rechecks each quote against the printed text.

T11 is the highest-risk task: a prototype and an adversarial review run before the build (stories, injections, later items in the same clause, waiver lines, near-synonyms), and the PR gets an Opus read-only review (AI change).

## 9. The four exception states (T15)

Contract: a finding has exactly one state, from a closed enum, in `src/contracts/`. Tests loop over every enum value read from code.

```
FINDING_STATES = ['potential_variance', 'missing_information', 'ambiguous', 'conflicting']
```

Precedence when more than one applies (first wins): `conflicting` > `missing_information` > `ambiguous` > `potential_variance`. Rationale: a variance claim is only safe if the inputs are complete, unambiguous and agree.

| State | When to use | Maps to today |
|---|---|---|
| potential_variance | Every needed provision is found, in force, unambiguous and agrees, and a printed value differs from an applicable IRDAI rule (for example, a printed wait above the rule's maximum). | new |
| missing_information | The chain needs a document, section or fact that the packet does not hold (endorsement mentioned but not uploaded, "see Annexure" absent, add-on not on the schedule, version unresolved). Names exactly what is missing. | `unknown` |
| ambiguous | The wording can be read two ways: a marker matched but its effect is unclear, a needed link is only `proposed`, the trace hit `link_cycle` or `chain_too_deep`, or a "subject to" has no scope. | new (today a Depends) |
| conflicting | Two controlling provisions at the same layer disagree (same `SOURCE_PRIORITY`, different values). | `conflict` (`evidence-state.js`) |

User reply shape (every string below is FOR LEGAL REVIEW; none is final):
1. What we found, in plain words, with a quote of at most 160 characters and its page.
2. Why we are not sure, or what differs.
3. What to ask the insurer, as one or two questions.

Draft strings (placeholders in braces):
- potential_variance: "Your policy prints {value} for {topic} (page {page}). The IRDAI rule we checked says {limit} ({circular}, {para}). These differ. Ask your insurer why."
- missing_information: "We cannot answer this from what you uploaded. We also need {document_name}. Upload it, or ask your insurer to send it."
- ambiguous: "This wording can be read two ways: \"{quote}\" (page {page}). Ask your insurer which one applies to you."
- conflicting: "Two parts of your policy disagree: \"{quote_a}\" (page {page_a}) and \"{quote_b}\" (page {page_b}). Ask your insurer which one controls."

A `potential_variance` finding is shown in full only after owner approval (section 11). Before that the user sees the "ask your insurer" line for that topic. The other three states are safe replies and show at once.

## 10. IRDAI rule schema and library (T13, T14)

Folder `src/features/regulatory-requirements/`. Reuses `validateOfficialSource` from `decision-catalogue/official-sources.js` for provenance and freshness.

```
Rule {
  id             string   // "irdai-ped-max-months-v1"
  circular       string   // circular title and reference as printed
  para           string   // paragraph or regulation number as printed
  effectiveFrom  ISO date
  validTo        ISO date | null
  productScope   enum[]   // health_retail | health_group | health_top_up | senior_citizen | ...
  checkType      enum     // max_months | min_months | max_days | min_days | must_not_exclude | must_define | value_equals
  threshold      { value, unit } | null
  provisionKey   string   // which printed provision value the check reads (e.g. "waiting_period.pre_existing")
  userWording    string   // FOR LEGAL REVIEW
  source         OfficialSourceRecord  // authority 'irdai', verified boolean, retrievedOn
  status         enum     // draft | verified | superseded
}
```

Selector: picks rules where `productScope` matches the holding's product type and the policy start date (or the filing effective date) lies in `[effectiveFrom, validTo]`, and the source freshness is `current`. A rule with `status != verified`, or whose source is stale, is never evaluated; it is reported as skipped in the metrics.

Evaluator: reads the provision value named by `provisionKey` (printed, with citation), applies `checkType` and `threshold`, and returns a finding. Missing value -> `missing_information`. A value that conflicts with another printed value -> `conflicting`.

### Rule candidates (all marked "verify in T3"; none is settled fact)
T3 collects the circular URLs and dates, and extracts the rules. These are starting points only, written from memory of public coverage, and each needs checking against the official text:
- Health Master Circular, 2024: the overall source of several checks (title, number and date to be confirmed in T3).
- Pre-existing disease wait: a maximum in months (a 36-month figure is a candidate; verify in T3).
- Moratorium period after continuous cover: a 60-month figure is a candidate (verify in T3).
- Standard exclusions list Excl01-Excl18 (already coded in `clause-verdict.js`; the numbering is to be checked against the list, as the code comment says).
- Standard definitions (hospital, day care, pre-existing disease and others): which terms must be defined and how.
- Free look period (a 30-day figure is a candidate; verify in T3).
- Grace period for renewal (a 30-day figure is a candidate; verify in T3).
- Cashless authorisation and discharge settlement time limits (candidates; verify in T3).

If T3 cannot confirm a candidate from an official source, it stays `draft` and is not shipped.

## 11. Reviewer flow (T17, T18)

1. A finding is stored with `review_status`. `potential_variance` -> `pending_review`. Other states -> `not_required` (they are safe replies), but any finding where the blind model disagrees with the code state is also queued.
2. Blind cross-check: a second model gets the cited clauses and the rule text, **not** the code verdict, and returns its own verdict and state. Behind a flag, the privacy gate and consent; capped cost per run; output is `extracted_unverified`.
3. Owner script on the prod host (`ssh coversaath-syd`): lists the queue, shows code verdict, cross-check verdict and the quotes, and takes `approve`, `override` or `reject` with a reason code from a closed list and a free note.
4. The decision is written to `review_decisions` (sealed note, RLS, erasure) and the finding's `review_status` changes to `approved`, `overridden` or `rejected`.
5. An override writes a synthetic eval row to a file on the host (rule id, link types, state, verdict; no prod text). The owner copies only that synthetic row into `tests/fixtures/provision-chain/`.
6. The consent wording for the cross-check is FOR LEGAL REVIEW. It does not block the flag.

A second table, `provision_review_queue` (id, household_id, holding_id, finding_key, state, status queued|cross_checked|decided, created_at), holds findings that wait for a decision. Both tables are created in the T17 migration (next free number after T6, 096 if nothing else lands first), with the same lockdown and erasure.

`review_decisions` columns: id, household_id, finding_id, reviewer (`owner`), decision (`approve | override | reject`), final_state, reason_code, sealed_note (sealed through `column-crypto.js`, AAD `review_decisions.sealed_note.<rowId>`), model_verdict (closed enum), code_verdict (closed enum), created_at. RLS on, anon and authenticated revoked, erasure on revocation, raw-column test.

## 12. Finding contract and endpoint (T16)

```
Finding {
  id, caseId, holdingId,
  state:        potential_variance | missing_information | ambiguous | conflicting,
  ruleId:       string | null,
  topic:        string,
  verdict:      covered | not_covered | depends | null,
  citations:    [{ clauseId, documentId, page, quote (<=160 chars), role: grant | exclusion | exception | endorsement | definition | rule_source }],
  chain:        [{ linkType, fromClauseId, toClauseId }],
  reasoning:    string,          // code template text; the model may rephrase, the guard rechecks quotes
  askInsurer:   string[],        // one or two questions
  reviewStatus: not_required | pending_review | approved | overridden | rejected,
  createdAt
}
```

`GET /api/v1/cases/{caseId}/findings`:
- Household ownership check on every read.
- Off (503 `READBACK_DISABLED`) unless `DOCUMENT_READBACK_ENABLED` is exactly `true` (same gate as `read-facts`, `policy-evidence-service.js` `readbackEnabled`), and off unless `PROVISION_CHAIN_ENABLED` is exactly `true`.
- Quotes at most 160 characters. No raw OCR, no PDF bytes, no identity fields.
- A `potential_variance` finding in `pending_review` is returned as the "ask your insurer" shape only (no rule text, no threshold).
- Joins every closed registry: route-word set, error-code list (`src/contracts/error-codes.js`), logger field allow-list.

Frontend counterpart issue is filed with T16 (the app and BFF live in sibling repos).

## 13. Metrics and T20 targets (T19, T20)

Measured on the held-out 20 rows of the chain eval set (T1), base vs branch on the same harness.

| Metric | Definition | Target |
|---|---|---|
| Verdict accuracy | rows where code verdict equals the pinned verdict | >= 85% |
| Wrong Yes/No | a Yes where No is pinned, or the reverse | 0 |
| Cite recall | pinned must-cite clause ids found in the citations | >= 90% |
| Cite precision | cited clause ids that are in the pinned set | reported; no floor in v1 |
| Missing-doc withheld | rows with a missing document where the verdict is withheld and the document is named | 100% |
| IRDAI false positives | `potential_variance` findings on rows that pin "no variance" | <= 5% |
| State accuracy | state equals pinned state | reported |
| Missed findings | pinned findings not produced | reported (feeds recall) |
| Review time | median seconds from queue open to decision | logged |

Gate (T20): all targets met, the G3 210 set and its held-out set show no new wrong Yes/No against the frozen baseline, then the flag goes on in prod with an owner deploy go.

## 14. Milestones and issues

Five milestones. Build starts 2027-02-08. Each window starts the day after the previous one is due.

| Milestone | Due | Issues | Hours |
|---|---|---|---|
| PC1 · Spec and chain eval | Sun 14 Feb 2027 | T0, T1, T2, T3 | 18 |
| PC2 · Provisions and typed links | Sun 7 Mar 2027 | T4, T5, T6, T7, T8 | 30 |
| PC3 · Applicability and impact trace | Sun 28 Mar 2027 | T9, T10, T11, T12 | 28 |
| PC4 · IRDAI library and exception states | Sun 18 Apr 2027 | T13, T14, T15, T16 | 28 |
| PC5 · Review loop, audit, metrics, rollout | Sun 9 May 2027 | T17, T18, T19, T20 | 20 |

Total 124 hours.

Dependency order: T0 -> T1 -> T2 -> T4 -> T5 -> T6 -> T7 -> T8; T7 -> T9 -> T10 -> T11 -> T12; T0 -> T3 -> T13; T13 + T9 -> T14; T11 -> T15; T14 + T15 -> T16 -> T17 -> T18 -> T19 -> T20.

Model routing (owner order 2026-12-18): every agent on this work is Sonnet at medium effort, planning and all builds. Opus read-only review stays only where the repo requires it: migrations (T6, T17), consent (T17), AI changes (T8, T11). At most 4 agents at once; one worktree and one port each (8801-8821).

Paid runs: T2 model arm at most Rs 10; T8 and T17 stub-proven first; each needs an owner go. No prod data leaves the host.

## 15. Risks

| Risk | Why it matters | Mitigation |
|---|---|---|
| Marker rules link the wrong clause (false link) | a wrong EXCEPTS flips a verdict | target test (number, code or two shared terms), both-ways tests per rule, T1 eval rows, leave-one-out citation |
| Marker rules miss a link | a missed exclusion gives a wrong Yes | the unlinked case stays `ambiguous` or Depends, never Yes; the model proposer helps recall but is gated |
| Clause ids change on re-read | links point at nothing | links erased on document re-read; rebuilt by T7 |
| Model proposes a bad link | `extracted_unverified` text leaks into a verdict | `proposed` never feeds a verdict; accepted only in review |
| IRDAI rule is wrong, stale or mis-dated | a false "differs" message | hand-curated, verified flag, freshness check, owner approval before the user sees it, FOR LEGAL REVIEW |
| Legal exposure of the word "violation" | only a regulator decides | state named `potential_variance`; user text says "differs from the rule we checked" |
| Owner is not an insurance expert | review quality | review is a reading check; blind model cross-check; code rules decide |
| Paid model cost | Rs 200 AI budget | stub-proven first, one cheap provider probe before a batch, per-task cap, owner go |
| Prompt rule bans IRDAI from memory | model could leak IRDAI claims | IRDAI text only from the library through code; the prompt rule is unchanged and a test asserts it |
| G3 answers regress | chain wire-in changes chat evidence | flag off by default; T20 gate on G3 210 and held-out; base vs branch replay |
| Eval overfit | tuned on 40 rows | 20 held-out rows committed before any fix; report the gap |
| Timing clash with claims-expert and multi-policy work | team capacity | start after MS1 (7 Feb 2027) per owner decision |

## 16. Sources

- Sachin Kulkarni (Comply), post 1: https://lnkd.in/p/gmwgKCEv
- Sachin Kulkarni (Comply), post 2: https://lnkd.in/p/dmPwuzi5
- The posts give the components and the reasoning order: policy evidence (structure kept, provisions, typed relationships DEFINES, EXCLUDES, EXCEPTS, MODIFIES, REPLACES, applicability by version, jurisdiction, coverage and date, impact trace) and a separate requirements library selected by jurisdiction, product type and effective date. They also give the four exception cases (potential violation, missing information, ambiguous language, conflicting provisions), the reviewer approve-or-override step with a recorded decision, and the metrics (missed violations, false positives, citation accuracy, human review time). They do not name an OCR engine, model, graph database, retrieval method, schema or API, and they do not say whether the chain runs on graph queries, deterministic rules, model calls or a mix. CoverSaath's answer: deterministic rules and a Postgres table, with the model as a gated proposer.
- Repo: `AGENTS.md` invariants; `docs/ledger/15-m5-claim-engine.md` (style); `src/features/insurance-rules/clause-verdict.js`, `evidence-state.js`, `source-hierarchy.js`, `fss-version-match.js`; `src/features/policy-evidence/clauses.js`; `src/features/policy-structuring/sectioner.js`; `src/features/decision-catalogue/official-sources.js`; `src/features/ai-analysis/prompt-pack.js`; `src/backend/database/postgres/migrations/065_holding_documents.sql`.
- IRDAI circulars: collected and verified in T3 into `docs/ledger/sources/irdai/`. Nothing in section 10 is a settled fact until T3 checks it.
