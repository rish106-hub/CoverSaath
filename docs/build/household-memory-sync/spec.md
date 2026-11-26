# Spec: Cover Memory sync (FSS x model digest x own PDF)

Source: approved plan §0-§3 (2026-11-26). Wins on conflict with tasks.md. Steps and verify commands: plan §4 (copied into each dispatch contract).

## 0. Handoff block (fresh session pastes this first)

CoverSaath is a consent-first health-insurance backend (Node 25 ESM, PostgreSQL 17, node:test, synthetic data only). Household Cover Memory shipped on main:
- PR #273 is the composer and route.
- PR #274 is chat memory-first, behind `CHAT_MEMORY_FIRST_ENABLED`, off by default.
- Main is at e31c88b.

The formatting is good, but sync between sources has six gaps, found by an audit on 2026-11-26.

**G1: digest lines are never checked against fact lines.** Digest lines and own-PDF fact lines render side by side with no dedupe and no clash detection.
- `household-memory-service.js:163` drops `topic`, `source` and `quote`.
- `compose.js:178` labels every digest line `insurer_wording`, even when it came from the owner's own PDF.

**G2: provenance never reaches the file.**
- `household-memory-service.js:135` hardcodes `fssVersionId` and `digestBuiltAt` to null, so the file always says "not stated".
- A hidden digest (stale, unreadable, or not built) is dropped silently at `digest-retrieval.js:52-61`.

**G3: contacts are missing in two cases.**
- A synthetic insurer never gets contacts, because FSS serves `data_origin='real'` only.
- A fetch failure returns `[]` even when a signed stale cache exists (`insurer-contacts.js:34-37`).

**G4: OPD is sparse.** Deferred: no free, safe source exists.

**G5: the file cannot be rendered without the HTTP route.** No local read-only script exists.

**G6: chat cannot answer "which of my policies has lower X".**

**Ages:** `age_band` is not passed to compose.

**Approach**, designed by Opus and reviewed with Fable build-planner:
- Code-only fact↔digest matching using the existing canonical-number engine (`number-normaliser.js`).
- An additive `readForMemory` that carries the digest state; chat's `readFor` stays byte-identical.
- A stale-contact fallback plus contacts in the live-run stub.
- A local read-only render script.
- A flagged `compare` chat intent served from cited fact lines only.

Constraints:
- Zero paid calls.
- No migration, no digest prompt change, no FSS repo change, no prod, no deploy.

**Two PRs:**
- PR-A: memory sync, covering G1, G2, G3, G5 and ages.
- PR-B: chat compare, covering G6.

**State:** plan approved, nothing built. **Next:** M0.

Build docs: `docs/build/household-memory-sync/{spec.md,tasks.md,progress.md,evals/}`. They are separate from `docs/build/household-memory/` (done) and from the other session's T-run. Never branch from `test/t3-chat-eval-unknown`.

## 1. Objective · North star · Personas · Scope

- **Objective:** every line in the memory file has one source of truth.
  - When the insurer wording and the own PDF agree, the file shows one line.
  - When they disagree, the file shows a cited clash line.
  - Each line carries the correct source label.
  - The real FSS version and the digest date are shown, plus a plain reason whenever a summary is hidden.
- **North star:** Priya reads one copay line, not two, and sees "Check with the insurer" exactly where her PDF and the insurer's wording differ.
- **End-user persona (put in every subagent prompt):** Priya, 38, Pune, household owner, with 2 policies (her family floater and her parents' senior plan).
- **Builder persona:** senior Node backend engineer on a consent-first insurance prototype. Implements the contract only. Stops and reports on anything undecided; never designs.
- **Non-goals:**
  - G4 OPD (needs an FSS pack key or a paid digest group).
  - Opening the sealed `date_of_birth`.
  - Ranking policies ("better").
  - Digest rebuilds.
  - Frontend changes (the page renders the markdown as-is).
  - FSS repo changes.
  - Production runs.

## 2. Target architecture

```
policy_digests (sealed line_index_enc)                 holdings.facts (collate; registry keys, contracts/policy-facts.js:45)
        |                                                         |
digest-retrieval.inspect(holdingId)  [NEW, private]               |
   |-- readFor()       -> {lines}|null        UNCHANGED (chat :722-725)
   |-- readForMemory() -> {lines, byHolding{state,fssVersionId,builtAt}}  [NEW]
        |                                                         |
household-memory-service.build() -- digestLines {id,section,topic,source,quote,text,page,status}
                                  -- row.digestState / fssVersionId / digestBuiltAt (YYYY-MM-DD) / member.ageBand
        v
compose() -> per digest line: matchDigestToFact()  [NEW features/household-memory/digest-match.js]
                agree -> line hidden (fact line stands)
                clash -> cited digest:<id> line in open_questions, status conflicting, openIssues+1
                none  -> today's render, source own_pdf|insurer_wording from line.source
          -> sources section: real version + built day + closed DIGEST_STATE_TEXT reason line
        v
GET /cover-memory  |  scripts/render-cover-memory.mjs [NEW; localhost DB only; read-only transaction; reference data off]
        v  (CHAT_MEMORY_FIRST_ENABLED only — PR-B)
select.memoryIntent -> 'compare' (LAST pattern, exactly one topic) -> one cited fact line per policy, else fall through
```

### Decisions (pinned; builders never revisit)

| # | Decision | Why | Rejected |
|---|---|---|---|
| D1 | Equality via `extractNumbers`, `toCanonicalValues` and `isGrounded` (`chat-answer-guard/number-normaliser.js:61,144,153`) | Handles 36 months = 1095 days and lakh/INR. Same engine as the digest's `applyConflictRule` | collate `equalityKey`: needs two typed values |
| D2 | Dedupe per holding across all sections | sum_insured fact renders in `policies`; digest `plan` renders in `cover_limits` | Same section only |
| D3 | An agreeing line is hidden only when it has no qualifier word (`DIGEST_QUALIFIER`) | "30 days except accidents" must stay | Always hide |
| D4 | Clash only for `factClass==='product_term'` keys; personal values may agree-hide but never clash | Insurer text lists plan options (collate.js:26 ignores insurer for personal values) | Clash on every key |
| D5 | New `readForMemory` shares a private `inspect()` with `readFor` | Chat contract stays byte-identical | Add a reason field to `readFor` |
| D6 | Service falls back to `readFor` when `readForMemory` is missing | Route-test fake has only `readFor` | Edit the fakes |
| D7 | Contacts: stale signed cache on fetch failure, plus a contacts route in `scripts/live-run/fss-stub.mjs`. No FSS change | FSS serves real insurers only | FSS prod change; UINs in demo seeds |
| D8 | G4 OPD deferred | No FSS key; own-clause text would skip the digest's quote and page-privacy checks | Clause lexicon (privacy); paid group (no credits) |
| D9 | Ages: `household_members.age_band` (plain column, migration 047) only | Free; no new decryption | Open sealed DOB |
| D10 | `compare` is the last intent, needs exactly one topic, serves cited `fact:` lines from every policy, and falls through on a gap or clash | Existing intents unchanged; declines already run first (`chat-v1-service.js:623`); no ranking | Serve the differences table (uncited rows) |
| D11 | Two PRs (A, then B) | B depends on A's clash format; the flagged chat change gets its own review | One PR |
| D12 | No new digest fields into chat tiers | `MEMORY_SOURCE_TIERS` (`chat-v1-service.js:202`) maps own_pdf once compose labels it | More fields |
| D13 | Owner defaults adopted (owner gave full design control): hide agreeing lines; age bands only; new sentences ship marked FOR LEGAL REVIEW; chat flag stays off in prod until legal approves | — | — |

## 3. Fable build-planner review of the Opus design (applied below)

1. **B3 moved from Haiku to Sonnet.** It changes `insurer-contacts.js` logic, and Haiku does grunt work only. Haiku now gets D1 docs.
2. **B4 sets read-only explicitly.** The pool gets `options: '-c default_transaction_read_only=on'` instead of the `PGOPTIONS` env.
   - pg reads `options` from config at `node_modules/pg/lib/connection-parameters.js:83`.
   - `postgresPoolOptionsFromEnv` output is spread first, then `options` is set.
   - The `ro` probe still fails closed.
3. **Pinned facts verified against origin/main before the plan was written.**
   - All 16 fact keys in `DIGEST_TOPIC_FACT_KEY` exist in `contracts/policy-facts.js`.
   - The normaliser exports `extractNumbers` (:61), `toCanonicalValues` (:144) and `isGrounded` (:153). `expandEntry` is private and is not used directly.
   - Value shapes: money `{amountMinor}`, duration `{days}`, percent `{bp}` (`insurance-rules/fact-format.js:14-18`).
4. **Added M0 and D1** (build docs, handoff, changelog in progress.md), since the repo has no CHANGELOG file.
5. **Added tripwire T0**: `git merge-tree` against `origin/main` before B5, because the other session edits `chat-v1-service.js`.
6. **Every builder prompt uses the dispatch-guard XML headers.** Each header sits on its own line; prompts are ≤6000 chars and open with `/caveman full`, then `<persona>` plus Priya.
   - crew-builder: GOAL, OBJECTIVE, FILES, CHANGES, ARCH, CHANGESET, CHANGELOG, EVALS, PASS, FAIL, NON-GOALS.
   - crew-evals: GOAL, SPEC, TASK, WRITE.
   - crew-grunt: TASK, OUTPUT.
   - crew-reviewer: TASK, EVALS, BRANCH.
7. **No research step needed.** Every engine reused is in-repo and test-covered. The only unknown is real-data behaviour, which is owner-gated in E2E step 5.

## 4. Stages and steps

Rules for every step:
- Use a worktree from fresh `origin/main` on branch `fix/cover-memory-sync`, or `feat/chat-memory-compare` for PR-B.
- Set `TEST_DATABASE_URL=postgres://coversaath@localhost:54329/postgres` and `REQUIRE_POSTGRES=1`.
- Run `npm run check:architecture` before each commit.
- Do not write a migration, change the digest prompt, or make a model call.
- Run at most 2 subagents at once.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

### Stage 1, PR-A: the file is in sync

**Visible at the end:** `node --env-file-if-exists=.env.local scripts/render-cover-memory.mjs --household <hh> --adult <ad>` on a local synthetic DB prints:
- one copay line;
- a clash line in Open questions;
- a real "Insurer reference version" and "Digest built: YYYY-MM-DD";
- a digest-state reason line;
- "age band 31-45";
- a Zephyr claims helpline (with the fss-stub running).

**M0: build docs.** Main thread, Opus.
- **Where:** `docs/build/household-memory-sync/{spec.md,tasks.md,progress.md}`.
- **Change:** spec = §0 to §3 of this plan; tasks = one checkbox row per step ID; progress = one dated line.
- **Verify:** files exist; `git diff --check`.
- **Fence:** docs only.

**E1: evals for PR-A.** crew-evals, Sonnet.
- **GOAL:** failing tests that pin G1, G2, G3, G5 and ages before any build.
- **WRITE:** the tests below are written as new files or appended. Existing assertions are never edited.
  - `tests/household-memory-digest-match.test.mjs` (new, pure):
    - (a) copay_percent `{bp:1000}` + topic `copay` + quote "A co-payment of 10% applies to every claim." → `agree`.
    - (b) waiting_ped `{days:1095}` + topic `ped_waiting` + quote "...after 48 months of continuous coverage." → `clash`.
    - (c) waiting_initial `{days:30}` + quote "30 days, except accidents" → `none`.
    - (d) sum_insured 5,00,000 + insurer quote "options of INR 3,00,000 or INR 10,00,000" → `none`.
    - (e) sum_insured 5,00,000 + quote "Sum insured: Rs 5,00,000" → `agree`.
    - (f) topic `definition` → `none`.
    - (g) fact with status `conflicting` → `none`.
    - (h) every map topic is in `DIGEST_SECTIONS[].topics` and every value passes `getPolicyFactKey()`.
    - (i) waiting_ped `{days:1095}` + quote "30 days initial, 36 months for pre-existing" → `agree`.
  - `tests/household-memory-compose.test.mjs`, append:
    - The agree line id is absent from `lines` and its text from the markdown.
    - The clash renders as a cited `digest:<id>` in `open_questions`, with status `conflicting` and the exact B1 text, and is absent from `waiting_periods`.
    - "Open issues" goes up by 1.
    - An own_pdf digest line renders `[own_pdf` and `line.source==='own_pdf'`.
    - A fixture line with no `source` stays `insurer_wording`.
    - `digestState:'stale_reference'` renders the exact B1 sentence in `sources`.
    - The existing tests are unchanged.
  - `tests/chat-digest.test.mjs` (PG), append, for `readForMemory`:
    - served → `fssVersionId` equals the link and `builtAt` is set;
    - relinked version → `stale_reference`, and `readFor` is still null;
    - unreadable document → `document_unreadable`;
    - no link → `no_reference`;
    - non-owner → `{lines:[],byHolding:{}}`;
    - `readFor` output deep-equals the pre-change output.
  - `tests/household-memory-route.test.mjs` (PG), append:
    - `age_band='31-45'` gives "age band 31-45";
    - a `readForMemory` fake returning `stale_reference` shows the reason;
    - the old `readFor`-only fake still builds;
    - "Digest built: " is followed by `\d{4}-\d{2}-\d{2}`.
  - `tests/insurer-contacts.test.mjs`, append: a signed stale row + `REFERENCE_DATA_ENABLED=true` + a throwing client return the filtered stale contacts and still log `insurer_contacts_fetch_failed`, with no contact value in the log.
  - `tests/render-cover-memory-script.test.mjs` (new):
    - `assertLocalDatabaseUrl` accepts `localhost`, `127.0.0.1` and `[::1]`, and throws `LOCAL_DATABASE_ONLY` otherwise;
    - `parseArgs` requires `--household` and `--adult`, and exits 2 on an unknown flag;
    - PG: `renderCoverMemory(...)` returns markdown with 14 `## ` headings.
- **EVALS:** `node --test` on the 6 files.
- **PASS:** new cases fail on a missing export or assertion; old cases pass.
- **FAIL:** any existing assertion edited or weakened, or a real-looking value in a fixture.
- **NON-GOALS:** no `src/` edits.

**B1: digest-match and compose (G1, G2 render).** crew-builder, Sonnet. Runs in parallel with B2.
- **FILES:** `src/features/household-memory/digest-match.js` (new), `compose.js`, `index.js`.
- **CHANGES, `digest-match.js`.** Imports `extractNumbers, isGrounded, toCanonicalValues` from `../chat-answer-guard/number-normaliser.js` and `getPolicyFactKey` from `../../contracts/policy-facts.js`.
  ```js
  export const DIGEST_TOPIC_FACT_KEY = Object.freeze({ sum_insured:'sum_insured', room_rent_limit:'room_rent_limit', icu_limit:'icu_limit',
    copay:'copay_percent', zone_copay:'copay_zone_percent', deductible:'deductible', initial_waiting:'waiting_initial', ped_waiting:'waiting_ped',
    maternity_waiting:'waiting_maternity', pre_hosp:'pre_hospitalisation_days', post_hosp:'post_hospitalisation_days', grace_period:'grace_period',
    free_look:'free_look_period', intimation_timeline:'claim_intimation_window', document_timeline:'claim_submission_deadline', ambulance:'ambulance_limit' });
  export const DIGEST_QUALIFIER = /\b(except|unless|other than|provided that|subject to|excluding|only if|but not)\b/i;
  export function factCanonical(fact)               // money->[{kind:'money',value:amountMinor}]; duration->toCanonicalValues([{kind:'duration',days}]);
                                                    // percent->[{kind:'percent_bps',value:bp}]; any other type->[]
  export function matchDigestToFact({ digest, facts }) // -> { verdict:'agree'|'clash'|'none', fact: fact|null }
  ```
  `matchDigestToFact` applies these rules in order:
  1. The topic is not in the map → `none`.
  2. Take the first fact with the mapped key whose status is not `unknown` and not `conflicting`. If there is none → `none`.
  3. Compute:
     - `f = factCanonical(fact)`
     - `q = toCanonicalValues(extractNumbers(typeof digest.quote==='string' ? digest.quote : digest.text))`
     - If either is empty → `none`.
  4. If `f.some(n => isGrounded(n, q))`, the verdict is `none` when `DIGEST_QUALIFIER` matches the text plus the quote, and `agree` otherwise.
  5. If `q` holds a number of the same family as `f[0]` and `getPolicyFactKey(key).factClass==='product_term'` → `clash`. The families are: `money`; `duration_days` or `duration_months`; `percent_bps`.
  6. Otherwise → `none`.
- **CHANGES, `compose.js`.** Export these constants with a `// FOR LEGAL REVIEW: clash and digest-state wording` comment:
  ```js
  export const DIGEST_STATE_TEXT = Object.freeze({
    no_reference: "Insurer wording summary: not available, this policy is not linked to the insurer's published wording.",
    not_built: 'Insurer wording summary: not built yet.',
    build_failed: 'Insurer wording summary: the last build did not finish.',
    stale_reference: "Insurer wording summary: hidden, the insurer's published wording has a newer version than the one summarised.",
    document_unreadable: 'Insurer wording summary: hidden, a document it was built from can no longer be read.',
    no_lines: 'Insurer wording summary: built, but no line passed the checks.' });
  export const CLASH_TAIL = 'Check with the insurer.';
  const FACT_WHO = { own_pdf:'your policy document', insurer_wording:"the insurer's wording", reference:"the insurer's published terms", 'owner statement':'your own entry' };
  ```
  - **Digest loop (:174-182), after the contact check:**
    - Set `const digestSource = digest.source === 'own_pdf' ? 'own_pdf' : 'insurer_wording'` and `common.source = digestSource`.
    - When the source is own_pdf, set `common.label = factSourceLabel({ sourceTier:'own_pdf', status: digest.status })`; otherwise leave the label undefined.
    - Then call `const match = matchDigestToFact({ digest, facts })`.
    - On `agree`: `continue`.
    - On `clash`, call:
      ```js
      cited('open_questions', { ...common, status:'conflicting', label:null,
        statement: `${humanKey(match.fact.key)}: ${FACT_WHO[sourceOfFact(match.fact)]} says ${clean(formatFactValue(match.fact.valueType, match.fact.value))}; ${digestSource==='own_pdf' ? 'another page of your policy document' : "the insurer's wording"} says "${text.replace(/[.\s]+$/,'')}". ${CLASH_TAIL}` })
      ```
      then `clashCount++` and `continue`.
  - Declare `let clashCount = 0` before the per-holding loop and add it to `openIssues` (:292).
  - **Sources (:232):** after the existing line, add `if (DIGEST_STATE_TEXT[holding.digestState]) plain('sources', \`[${tag}] ${DIGEST_STATE_TEXT[holding.digestState]}\`)`.
- **CHANGES, `index.js`:** export `matchDigestToFact`, `DIGEST_TOPIC_FACT_KEY` and `DIGEST_STATE_TEXT`.
- **ARCH:** pure feature code. Never import `policy-digest/index.js`, because it pulls in backend via `page-router.js:6`.
- **CHANGESET:** `fix(memory): dedupe digest lines against facts, surface clashes, label own-document digest lines`
- **CHANGELOG:** `2026-11-27 B1 digest/fact sync in compose` (append to progress.md).
- **EVALS:** `node --test tests/household-memory-digest-match.test.mjs tests/household-memory-compose.test.mjs tests/household-memory-consistency.test.mjs tests/household-memory-route.test.mjs tests/chat-memory-first.test.mjs`, then `npm run check:architecture`.
- **PASS:** all green, including E1.
- **FAIL:** a backend import from compose; any existing assertion changed.
- **NON-GOALS:** `DIGEST_SECTION_TO_MEMORY`, `select.js`, the digest builder, the prompt.

**B2: retrieval state, service provenance, ages (G2 data).** crew-builder, Sonnet. Runs in parallel with B1.
- **FILES:** `src/backend/services/digest-retrieval.js`, `src/backend/services/household-memory-service.js`, `src/backend/repositories/memory-document-repository.js`.
- **CHANGES, `digest-retrieval.js`.** Move the loop body (:51-68) into `async function inspect({ householdId, holdingId })`. It returns `{ state, fssVersionId, builtAt, lines }`. Keep today's check order:
  1. Bad link → `no_reference`. Set `fssVersionId = link.versionId` whenever the link is valid.
  2. No `documentId` → `document_unreadable`.
  3. No row or an id mismatch → `not_built`.
  4. `failed` → `build_failed`.
  5. Not ready or partial, or the line index is not an array → `not_built`.
  6. Version mismatch → `stale_reference`.
  7. Unreadable document → `document_unreadable`.
  8. Zero lines after the filter → `no_lines`.
  9. Otherwise → `served`.

  Set `builtAt` only for `served` and `no_lines`.
  - `readFor` loops `inspect` and pushes lines only when `served`. Its return value is unchanged.
  - New `async readForMemory({ householdId, adultId, holdingIds, maxHoldings = MAX_HOLDINGS })`:
    - Runs the same input and `mayReadHoldingFacts` checks; on failure it returns `Object.freeze({ lines: [], byHolding: {} })`.
    - Otherwise it returns `{ lines, byHolding: { [holdingId]: { state, fssVersionId, builtAt } } }`.
- **CHANGES, `household-memory-service.js`.**
  - Replace :159-164 with:
    ```js
    digest = typeof policyDigests.readForMemory === 'function'
      ? await policyDigests.readForMemory({...same args})
      : { lines: (await policyDigests.readFor({...same args}))?.lines ?? [], byHolding: {} }
    ```
  - Push each line as `{ id, section, topic: line.topic ?? null, source: line.source ?? null, quote: line.quote ?? null, text: line.statement, page: line.page ?? null, status }`.
  - For each readable row, with `s = digest.byHolding[row.id]`, set:
    - `row.digestState = s?.state ?? null`
    - `row.fssVersionId = s?.fssVersionId ?? null`
    - `row.digestBuiltAt = s?.builtAt instanceof Date ? s.builtAt.toISOString().slice(0,10) : (typeof s?.builtAt === 'string' ? s.builtAt.slice(0,10) : null)`
  - At :122 and :185, add `ageBand: member.ageBand ?? null`.
- **CHANGES, `memory-document-repository.js` (:58):** `ageBand: row.age_band ?? null`.
- **ARCH:** additive. The `readFor` contract and chat (:722-725) stay untouched.
- **CHANGESET:** `fix(memory): real digest provenance and a closed reason when a holding's digest is not shown`
- **CHANGELOG:** `2026-11-27 B2 provenance, digest state, age bands`
- **EVALS:** `node --test tests/chat-digest.test.mjs tests/digest-selection.test.mjs tests/household-memory-route.test.mjs tests/household-memory-erasure.test.mjs tests/chat-memory-first.test.mjs tests/memory-document.test.mjs tests/document-intake.test.mjs tests/policy-md-insurer-tier.test.mjs tests/relationships-aliases-overview.test.mjs tests/unchecked-insurer-facts.test.mjs tests/pdf-inspection-sandbox.test.mjs`. Also run every other file returned by `git grep -l "digest-retrieval\|household-memory-service\|memory-document-repository" -- tests/`.
- **PASS:** all green; `readFor` output unchanged.
- **FAIL:** any chat test diff.
- **NON-GOALS:** `queueIfStale`, a DOB read, any SQL write.

**B3: contacts (G3).** crew-builder, Sonnet. Runs after B1 and B2, in parallel with B4.
- **FILES:** `src/backend/services/insurer-contacts.js`, `scripts/live-run/fss-stub.mjs`.
- **CHANGES, `insurer-contacts.js`:** hoist `let row = null; let intact = false;` above `try`. In `catch`, keep the log, then `return intact ? validContactsOf(row.body) : [];`. Use the existing filter helper name exactly as it appears in the file (:14).
- **CHANGES, `fss-stub.mjs`:** add this route before the 404:
  ```js
  if (url.pathname === '/v1/insurers/ins-zephyr/contacts') return send({ insurer_id: 'ins-zephyr', data: [
    { id: 'zc-1', kind: 'phone', value: '1800-000-0001', purpose: 'claims', documents: 1, verification: 'verified', source: null },
    { id: 'zc-2', kind: 'email', value: 'grievance@zephyr-mutual.example', purpose: 'grievance', documents: 1, verification: 'verified', source: null }] });
  ```
  Use the stub's existing `send` helper name as it appears in the file.
- **CHANGESET:** `fix(contacts): serve signed stale contacts when the reference fetch fails; synthetic contacts in the live-run stub`
- **CHANGELOG:** `2026-11-27 B3 contacts stale fallback`
- **EVALS:** `node --test tests/insurer-contacts.test.mjs tests/insurer-contact.test.mjs tests/chat-memory-first.test.mjs`
- **PASS:** green.
- **FAIL:** a contact value in any log.
- **NON-GOALS:** the FSS repo, demo seeds, `fss-v08-server.mjs`.

**B4: local render script (G5).** crew-builder, Sonnet. Runs in parallel with B3.
- **FILES:** `scripts/render-cover-memory.mjs` (new), `docs/runbooks/chat-and-memory.md`.
- **CHANGES, the script.** It exports three functions:
  - `parseArgs(argv)` returns `{householdId, adultId, json}` from `--household`, `--adult` and `--json`. Anything else exits 2.
  - `assertLocalDatabaseUrl(url)` accepts only the hostnames `localhost`, `127.0.0.1` and `::1`, and throws `Error('LOCAL_DATABASE_ONLY')` otherwise.
  - `renderCoverMemory({database, env, householdId, adultId})` returns `createBackendServices(database,{env}).householdMemory.build({householdId, adultId})`.

  `main` runs these steps:
  1. Call `assertLocalDatabaseUrl(process.env.DATABASE_URL)`.
  2. Create the pool: `createPostgresPool({ ...postgresPoolOptionsFromEnv(process.env), options: '-c default_transaction_read_only=on' })`.
  3. Use the imports and `createDatabase` the way `scripts/retention-sweep.mjs:7-12` does.
  4. Run `SELECT current_setting('default_transaction_read_only') AS ro`. Exit 3 unless it returns `on`.
  5. Set `env = { ...process.env, HOLDINGS_ENABLED:'true', MEMORY_ENABLED:'true', REFERENCE_DATA_ENABLED:'false', CHAT_MODEL_ENABLED:'false' }`.
  6. Print the markdown, or `{sections, lines}` as JSON with `--json`.
  7. On error print only `Render failed (<code>).` and exit 1.
  8. Call `pool.end()` in a `finally` block.

  Guard `main` with `import.meta.url === pathToFileURL(process.argv[1]).href`.
- **CHANGES, the runbook.** Add a section "Render a household's cover memory locally" with:
  - the usage line;
  - the guarantees: local host only, read-only transaction, no FSS call, no write;
  - this note: "Real households: the owner opens GET /api/v1/households/{id}/cover-memory in their own signed-in session. No builder runs this against production."
- **CHANGESET:** `feat(scripts): read-only local cover memory render`
- **CHANGELOG:** `2026-11-27 B4 render script`
- **EVALS:** `node --test tests/render-cover-memory-script.test.mjs`; `npm run check:architecture`.
- **PASS:** green, and exit 3 when the ro probe fails.
- **FAIL:** any write, or a non-local host accepted.
- **NON-GOALS:** no `--allow-remote` flag, no file output, no prod.

**D1: docs.** crew-grunt, Haiku. After B1 to B4.
- **TASK:**
  - Append a PR-A row to `docs/iterations/LATEST.md`.
  - Tick E1 and B1 to B4 in `docs/build/household-memory-sync/tasks.md`.
  - In `docs/build/household-memory/progress.md`, mark the stale-cache fallback follow-up done (B3) and member ages done as age bands (B2).
- **OUTPUT:** the list of edited files, and `git diff --check` clean.

**R1: PR-A review.** crew-reviewer, Opus, with security-sweep.
- **TASK:** review `git diff origin/main...fix/cover-memory-sync` against §4.
  - Only product_term lines are model-eligible; clash lines keep `factClass:'product_term'`.
  - No digest quote text appears in the markdown beyond the statement.
  - Nothing is stored, so erasure is unchanged.
  - Chat with the flag off is byte-identical.
  - The FOR LEGAL REVIEW markers are present.
  - Run a differential probe: main vs branch on the same synthetic household. Any value main masks that the branch shows is FIX-FIRST.
- **EVALS:** `npm run check`
- **BRANCH:** `fix/cover-memory-sync`
- **PASS:** 0 FIX-FIRST.

**S1: ship PR-A.** Main thread.
- Run `npm run check`, `npm run eval:safety`, `git diff --check` and `gitleaks git .`.
- Push.
- Run `gh pr create` with the 7 headings: What changed, Change set, Files affected, Logic behind the change, Approaches considered, Tests, Feedback.
- Run `gh pr checks --watch`.
- Merge only when real CI `verify` and `pr-quality` are green.

### Stage 2, PR-B: chat compares policies

**Visible at the end:** with `CHAT_MEMORY_FIRST_ENABLED=true`, "Which of my policies has the lower co-pay?" returns both policies' cited copay lines with 0 model calls. With the flag off, the output is byte-identical.

**T0: tripwire.** Main thread. Run `git merge-tree $(git merge-base origin/main HEAD) origin/main HEAD` on `chat-v1-service.js` and `select.js`. On a conflict: rebase and re-pin the line numbers in B5 before dispatch.

**E2: evals for PR-B.** crew-evals, Sonnet. Can be written while R1 runs.
- **WRITE:** `tests/household-memory-select-compare.test.mjs` (new, pure) and `tests/chat-memory-first.test.mjs` (append).
- **Cases.** Use compose fixtures with two holdings, each with a copay fact.
  - `memoryIntent('Which of my policies has the lower co-pay?')==='compare'`.
  - `selectMemoryLines(c,'compare',{question})` returns exactly one `fact:` line each for Policy A and Policy B.
  - A fact missing on one policy → `[]`.
  - A clash line for that key in open_questions → `[]`.
  - Existing `memoryIntent` assertions (:101-110, :266-267) are unchanged.
- **Adversarial phrasings that must NOT give `compare`:**
  1. "Which policy should I keep?"
  2. "Which is the better policy for my parents?"
  3. "Compare co-pay of my policy with Niva Bupa"
  4. "Is my co-pay lower than other insurers?"
  5. "Which policy covers diabetes better?"
  6. "Difference between co-pay and deductible?"
  7. "What is the co-pay difference after age 60?"
  8. "Why is my co-pay different from my document?"
  9. "Compare premiums of my two policies" (stays `premium`)
  10. "Compare renewal dates of both policies" (stays `renewal`)
  11. "Is co-pay different in network hospitals?" (stays `hospitals`)
  12. "Compare my policy numbers" (null)
  13. "Which policy will pay my knee surgery claim?" (null)
  14. "My friend's policy has lower co-pay, compare" (null)
  15. "dono policy mein copay kitna hai" (null)
- **PG cases:**
  - Single holding, flag on: the compare question gives `sameForClient(on, off)` and no `chat_memory_served` event.
  - Flag off: byte-identical.
- **EVALS:** `node --test` on both files.
- **PASS:** the new cases fail for the right reason.

**B5: compare intent.** crew-builder, Sonnet. Runs after PR-A merges and T0.
- **FILES:** `src/features/household-memory/select.js`, `src/backend/services/chat-v1-service.js`.
- **CHANGES, `select.js`.** Append as the LAST entry of `INTENT_PATTERNS`:
  ```js
  ['compare', /\b(compare|comparison|differen(ce|ces|t)|differ|both (of )?(my )?polic(y|ies)|my (two |2 )?policies|(each|either|which|two) (of )?(my )?polic(y|ies)|between (my )?(two )?polic(y|ies))\b/i,
    /\b(should|better|best|worse|worst|recommend|suggest|switch|port(ing|ability)?|buy|choose|pick|upgrade|cheaper|worth|why|vs\.?|versus|than (a|an|the|other|another)|other (plans?|insurers?|polic(y|ies))|another (insurer|policy|plan)|in the market|new polic(y|ies)|friend|colleague|online|senior|(after|above|over|at) (the )?age|age \d+)\b|\bcompare\b.*\bwith\b(?!\s+(my|our|each|the other)\b)/i]
  ```
  - Add `export const COMPARE_TOPICS = Object.freeze([[/\bco-?pay(ment)?\b/i,'Copay percent'],[/\broom rent\b/i,'Room rent limit'],[/\bsum insured\b|\bcover amount\b/i,'Sum insured'],[/\bdeductible\b/i,'Deductible'],[/\b(pre-?existing|ped)\b/i,'Waiting ped']])`.
  - `memoryIntent`: `compare` also requires exactly one `COMPARE_TOPICS` match, else it returns null.
  - Set `INTENT_SOURCES.compare = { sections:['policies','cover_limits','waiting_periods'], keep:(line, ctx) => line.id.startsWith('fact:') && new RegExp(\`^\\[[^\\]]+\\] ${ctx.label}:\`).test(line.text) }`.
  - Change the signature to `selectMemoryLines(composed, intent, { question = '' } = {})`. Derive `ctx.label` from `COMPARE_TOPICS` and pass `keep(line, ctx)`; the other intents ignore `ctx`.
  - For compare, `tags` is the set of policies on cited lines whose id ends `.identity`. Return `[]` unless all three hold:
    - `tags.size >= 2`;
    - the set of selected policies equals `tags`;
    - no cited `open_questions` line matches the label regex.
- **CHANGES, `chat-v1-service.js`:** `memoryAnswerFrom(composed, intent, question = '')` passes `{ question }` to `selectMemoryLines`, and the memory step passes `message`. Nothing else changes.
- **CHANGESET:** `feat(chat): cross-policy compare from cited memory lines (flagged)`
- **CHANGELOG:** `2026-11-2x B5 compare intent`
- **EVALS:** `node --test tests/household-memory-select-compare.test.mjs tests/chat-memory-first.test.mjs tests/chat-digest.test.mjs tests/chat-off-topic-citation.test.mjs tests/chat-quality-answers.test.mjs tests/insurer-ranked-chat.test.mjs tests/policy-md-insurer-tier.test.mjs tests/prompt-pack.test.mjs tests/quote-window.test.mjs tests/retrieval-r1-r3-r2.test.mjs tests/yes-no-polarity.test.mjs`, plus every other result of `git grep -l "chat-v1-service\|household-memory/select" -- tests/`.
- **PASS:** green.
- **FAIL:** any existing intent mapping changes.
- **NON-GOALS:** a new decline, any router or classifier change, ranking words.

**R2 and S2: review and ship PR-B.**
- crew-reviewer, Opus. TASK: check flag-off identity, the adversarial list, and that compare is ordered after the declines (`chat-v1-service.js:623`). EVALS: `npm run check`. BRANCH: `feat/chat-memory-compare`.
- Then ship exactly as in S1.

### Dependencies
1. M0, then E1.
2. B1 and B2 in parallel.
3. B3 and B4 in parallel.
4. D1, then R1, then S1.
5. E2 runs during R1.
6. After S1 merges: T0, B5, R2, S2.

## 5. Pass / fail (whole plan)

**Pass:**
- One line per agreeing fact.
- A cited, conflicting clash line for each disagreement.
- Correct own_pdf / insurer_wording labels.
- A real version and date, or a closed reason line.
- Age bands shown.
- Stale contacts survive an FSS failure.
- The script is read-only and local-only.
- Compare answers with 0 model calls.
- Flag-off chat is byte-identical.
- `npm run check`, `eval:safety`, `git diff --check` and `gitleaks` exit 0, and real CI `verify` is green on both PRs.

**Fail (blocks merge):** any of these.
- `readFor` output changes.
- A personal value reaches model input.
- A migration or a paid call.
- Any existing assertion is weakened.
- A clash is worded as a finding rather than "check with the insurer".
- The script accepts a non-local host or writes.

## 6. Fit and alignment

| Rule | Fit |
|---|---|
| Deterministic decides | Matching, clash, state and compare are code; no model |
| Consent and gate | No new model input; `readForMemory` reuses `mayReadHoldingFacts`; owner only |
| Revocation erases derived | Nothing new stored |
| RLS and sealing | No table; DOB stays sealed; `age_band` is plain |
| Legal wording | `DIGEST_STATE_TEXT`, the clash sentence and `FACT_WHO` marked FOR LEGAL REVIEW; chat flag stays off in prod until legal approves |
| Synthetic only | Zephyr stub contacts use `.example` and 1800-000-0001 |
| Chat shortcut after declines | `compare` is the last pattern; the gates at :623 run first; 15 adversarial phrasings |
| Beta counterpart | None needed: the frontend renders the markdown as-is (stated in PR body) |
| Parallel session | Separate build docs; T0 merge-tree before B5 |

## 7. Risks and tripwires

1. **Hiding an agreeing line drops nuance.** Tripwire: test (c), and later the owner render. Fallback: widen `DIGEST_QUALIFIER`; never change the rule.
2. **False clash on a quote with several numbers.** Tripwire: test (i). Agree wins on any grounded number.
3. **`readFor` drift breaks chat.** Tripwire: the E1 deep-equal check plus the chat-digest suite.
4. **The script writes or reaches prod.** Tripwire: the host check, the ro probe (exit 3), and reference data forced off.
5. **Compare serves a partial answer.** Tripwire: the every-policy and clash-veto tests.
6. **The architecture check rejects a compose import.** Tripwire: B1 runs `check:architecture` before commit.
7. **Merge conflict with the other session in `chat-v1-service.js`.** Tripwire: T0.

## 8. End-to-end verification (free)

1. Local PG 17: `REQUIRE_POSTGRES=1 npm run check` on each PR.
2. Run `node scripts/live-run/fss-stub.mjs 3999` with `REFERENCE_DATA_ENABLED=true` and seed a synthetic Zephyr holding (`docs/runbooks/live-run.md`). Then `node --env-file-if-exists=.env.local scripts/render-cover-memory.mjs --household <hh> --adult <ad>`. Expect:
   - a Zephyr claims line;
   - "Insurer wording summary: not built yet.";
   - a real "Insurer reference version".
3. Seed a synthetic digest the way `seedDigest` does (`tests/chat-memory-first.test.mjs:302`), with an agreeing copay line and a clashing PED line. Re-render and expect one copay line plus one clash line.
4. Through the chat API, with the flag unset and then set to `true`: diff the flag-off stream against `origin/main` (must be identical); with the flag on, the compare question cites both policies and makes 0 model calls.
5. **Owner-gated, not a builder step:** the owner opens `/cover-memory` for a real household in their own signed-in session and reports any wrong line.

