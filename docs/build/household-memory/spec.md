# PLAN: Household Cover Memory (one curated file per household; chat answers from it)

## 0. Handoff block (a fresh session pastes this first)

CoverSaath is a consent-first health-insurance backend (Node ESM, PostgreSQL, synthetic data only). Today each holding has (a) a deterministic per-holding "# Memory" render (`src/backend/services/memory-document.js`) and (b) a model-built, quote-verified product-term digest (ADR 0040, `policy_digests`). There is no household-wide view, no insurer helpline data, no OPD or vaccine view, and chat stitches about 12 stores per turn.

**Chosen approach:** a code-composed **Household Cover Memory**, rendered on demand from existing sealed rows across ALL holdings, with no new table. It embeds each holding's servable digest lines and adds insurer contacts (from FSS, cached in `reference_cache`), network hospital pointers, inconsistencies, and a cross-policy differences table. Then chat reads it first ("memory-first"), behind a flag.

**Why:** no plaintext at rest (invariant 8), no new erasure surface for the file itself, zero paid calls (Gemini credits are out), and always fresh.

**Rejected:** a stored model-written household markdown (it would send personal data to a model, breaking ADR 0040 D7, and needs a new sealed store and paid builds). Also rejected: extending the per-holding memory-document only (it cannot answer cross-policy questions).

**State:** plan only, nothing built. **Next:** Stage 1, step M0.

Build state lives in `docs/build/household-memory/` (spec, tasks, progress, evals). It is separate from another session's `docs/build/*` run (T3-T10, branch `test/t3-chat-eval-unknown`); never branch from that branch.

## 1. Objective · Goal · North star · Personas · Scope

- **Objective:** one Household Cover Memory per household, curated into sections, bullets, briefers and differences. The chat model answers from it alone, with the FSS pack or own-PDF text only as fallback.
- **Goal today:** PR-B (backend file, route, contacts) and PR-F (frontend page) merged on green real CI. PR-B2 (chat memory-first) follows as its own PR (see §9 Q1).
- **North star:** "Ask anything about my family's cover, get one cited answer from one file." Metric: share of chat turns with `memory_served=true` and a cited line.
- **End-user persona:** Priya, 38, the household owner in Pune, with 2 policies (her family floater and her parents' senior plan). She asks "who is covered, when is renewal, which policy covers knee replacement cashless, whom do I call".
- **Builder persona (every subagent prompt):** a senior Node backend or Next.js engineer on a consent-first insurance prototype. Implements the contract only; stops on anything undecided.
- **In scope:** composer, route, FSS contacts fetch, hospital count, consistency reasons (a, c, d), differences, frontend page, then chat memory-first plus erasure plumbing (PR-B2).
- **Non-goals:** paid runs, a digest prompt change, new FSS extraction (OPD facts), a stored file or new table, voice, landing page, prod deploy, `planProcedure` and rules changes. Consistency reason (b) on health records ships ON (owner decision 2026-11-26), with its wording marked FOR LEGAL REVIEW.

## 2. Repos

| Repo | Role | PR |
|---|---|---|
| CoverSaath (`main`) | Primary: composer, route, contacts, chat | PR-B today, PR-B2 next |
| CoverSaath-Frontend (`Knowvia Frontend`, `main`) | BFF, page, mock adapter (a backend change needs a beta counterpart) | PR-F today |
| insurance-data-api (FSS, `master`) | Already serves `GET /v1/insurers/:id/contacts` (`products.routes.ts:121-163`, real-origin insurers only) and the hospital export | None; reason stated in PR-B |
| Knowvia_website | Landing, frozen | None |

Worktrees from fresh `main`. The frontend checkout has uncommitted work on `feat/production-ui`: do not touch it. Frontend dev and e2e port is **3211**, with `reuseExistingServer:false`.

## 3. Architecture

### 3.1 Data flow
```
all holdings (status parsed|conflicts|ready, LIMIT 20, owner only)
 ├ facts + conflicts            holdings.facts / holdings.conflicts
 ├ digest lines                 digest-retrieval.readFor (cap 5 → raise to 20 for this read, see B6)
 ├ policy, members, DOB-age     MemoryDocumentRepository.policyOf / members
 ├ declarations, payments, dues declarations.list / premiums.listPayments / listDues
 ├ insurer id                   exported insurerOf (UIN → registry snapshot)
 ├ insurer contacts             insurer-contacts.contactsFor (reference_cache, 7-day TTL, else FSS)
 └ hospitals                    networkHospitalRepository.countByInsurer + byPincode(household_places)
        ▼
 household-memory-service.build()  →  features/household-memory/compose()  →  { markdown, sections[], lines[] }
        ▼
 GET /api/v1/households/{id}/cover-memory[?format=json]   (owner only, no-store)
        ▼ (PR-B2, flag CHAT_MEMORY_FIRST_ENABLED)
 chat-v1-service memory-first step → selectMemoryLines → product_term lines to model | personal lines deterministic → fallback to today's path
```

### 3.2 Sections (fixed order, `HOUSEHOLD_MEMORY_SECTIONS`)

1. **At a glance** (briefer): number of policies, people covered, sum insured per person across policies, next renewal, count of open issues.
2. **Policies**: one block per holding, tagged `Policy A/B/…` in `created_at` order. Insurer, product, UIN, masked policy number, period, renewal date, sum insured, premium, TPA, status. Renewal precedence: `renewal_date` fact > `end_date` + 1 day > next open due. Premium precedence: `premium_total` fact, with the payments total shown separately when they differ.
3. **People covered**: member × policy matrix. Relationship, `member_kind` (dependent marked), age from `member_age` fact > sealed `date_of_birth` (age computed by code at render) > `age_band`.
4. **Premiums and renewals**: payments, dues, grace period, next due per policy.
5. **Cover and limits**: per policy. Facts first, then digest lines.
6. **Waiting periods**: per policy, plus per person when a declared condition exists.
7. **Exclusions, terms and key clauses**: facts, digest exclusion and definition lines, and own clauses from `policy_clauses` through the same passage filters used by `GET /cases/{id}/passages` (schedule and identity-label drop, number and e-mail mask, ≤280 chars).
8. **OPD, vaccination and wellness**: digest `other_benefits` and `optional_covers` lines plus own clauses matched by the frozen lexicon (`opd|outpatient|vaccin|immunis|health check|wellness|teleconsult|dental|vision`). If none: "Not stated in your documents or the insurer's wording. [unknown]".
9. **Claims, TPA and network hospitals**: digest claims lines; TPA from `tpa_name` or "Not stated in your documents"; cashless hospital count for the insurer; up to 5 near the household's pincode (`household_places`); pointer `GET /api/v1/holdings/{holdingId}/hospitals?pincode=` with the holding id filled in.
10. **Contacts and helplines**: per insurer, FSS contacts that pass `isValidContact`. Holder pick and grievance pick via `pickInsurerContact` (`insurer-contact.js:36`). Values are written by code only. When FSS is off or the insurer is not found: "Use the helpline printed on your policy schedule [unknown]".
11. **Declarations and consistency**: declared items per person. Code findings with closed reasons: (a) open `own_vs_declaration` conflicts, (c) a household member not on any policy, (d) the same person on two policies with different stated ages. Neutral wording, "check with the insurer", FOR LEGAL REVIEW. Reason (b) (a condition in a health record that is not in the policy's declared list) is **on** (owner decision 2026-11-26). It reads `personRecords.list({type:null})` and skips withheld records (no CONSENT_REQUIRED throw). It matches on the `conditions[].condition` enum only, never on `note`. Wording: "<condition> is in your health notes but not in Policy A's declared conditions. Check with the insurer whether it should be declared." FOR LEGAL REVIEW. It is registered as a new use in `data-purposes.js` (purpose `profile_intake`, use `household_cover_memory`).
12. **Differences between policies**: a code table per shared key (sum insured, room rent, co-pay, PED wait, renewal date, network type). It states values side by side and never says "better".
13. **Open questions and conflicts**: open `memory_conflicts` rows and unknown slots.
14. **Where this comes from**: per policy, document kinds and pages, the FSS version id, digest build time and status.

**Line contract** (code-written): `- [Policy A] <statement> (<source label>) [<own_pdf|insurer_wording|owner statement|reference>, p.N] ^<lineId>`. Status ∈ `extracted_unverified|conflicting|unknown|user_confirmed|reviewed_reference`. Each line also carries `factClass` (`product_term|personal_value|declaration|premium|contact|location`). Line ids come from the source row: `fact:<id>`, `digest:<lineId>`, `decl:<id>`, `pay:<id>`, `due:<id>`, `member:<id>`, `contact:<id>`, `hosp:<insurer>`.

## 4. Stages and steps (each step: Goal · Where · Code change · Verify · Fence · Agent)

Subagent rules: XML contract (`<persona>` + Priya, GOAL..REPORT headers, closed, no if/or/decide); caveman in chat, normal English in code; max 2 concurrent; Haiku for grunt work, Sonnet for scoped builds, Opus for open questions and reviews. A builder never designs: anything undecided goes to the main thread, then to Opus crew-architect.

### Stage 1: the file renders (visible: `curl …/cover-memory` prints 14 sections for a synthetic 2-policy household)

**M0: Write ADR 0041 and the build docs** · main thread
- Where: `docs/adr/0041-household-cover-memory.md`, `docs/build/household-memory/{spec.md,tasks.md,progress.md}`.
- Change: §3 decisions, line contract, factClass-to-model rule, erasure map, legal marks, the deferred reason (b).
- Verify: files exist; ADR status Proposed; `git diff --check`.
- Fence: no code.

**M1: Write evals for M2-M4, F1 and B2 from spec excerpts only** · crew-evals (Sonnet)
- Where: `docs/build/household-memory/evals/T*.md`.
- Verify: 3-8 runnable checks each, covering the happy path, a failure path (non-owner, flag off), a secret scan, and `scripts/verify.sh` last.
- Fence: never reads builder output.

**M2: Pure composer** · crew-builder (Sonnet), worktree A
- Where (≤6 files):
  - `src/contracts/household-memory.js` (new): `HOUSEHOLD_MEMORY_VERSION='household-memory/v1'`, `HOUSEHOLD_MEMORY_SECTIONS`, `LINE_FACT_CLASSES`, `MODEL_ELIGIBLE_CLASSES=['product_term']`, JSON shape `{version, generated_at, sections:[{key,title,markdown,lines:[{id,policy,source,page,status,factClass}]}]}`.
  - `src/features/household-memory/{index.js,compose.js,consistency.js,differences.js,benefits-lexicon.js}` (new).
  - Move `maskPolicyNumber` from `memory-document.js:52` into `src/features/household-memory/compose.js`, exported, and have `memory-document.js` re-export it (no behaviour change).
- Change: `compose({ householdId, holdings:[…], members, declarations, contacts, hospitals, healthConditions, clock })` returns `{ markdown, sections, lines }`. Reuse `formatFactValue` (`features/insurance-rules/fact-format.js`) and `factSourceLabel`. `findInconsistencies` returns reasons a, b, c, d (b from `healthConditions`: [{memberId, condition}] enum values only).
- Tests: `tests/household-memory-compose.test.mjs` (golden 2-policy, 4-member render; order; tags; unknown fills; masked number; no 10+ digit run except validated toll-free), `tests/household-memory-consistency.test.mjs`.
- Verify: `node --test tests/household-memory-*.test.mjs tests/memory-document.test.mjs`; `npm run check:architecture`.
- Fence: no DB, no route, no chat file, no `memory-document.js` change other than the re-export.

**M3: Insurer contacts and hospital count** · crew-builder (Sonnet), worktree B, **parallel with M2**
- Where:
  - `src/integrations/insurance-data/client.js`: add `'insurers.contacts'` to `SERVICE_ENDPOINTS` (:91), path `/v1/insurers/{id}/contacts`, `normalizeId`.
  - `src/integrations/insurance-data/schemas.js`: `parseInsurerContacts` reads `{insurer_id, data:[{id,kind,value,purpose,documents,verification,source}]}`, ignores unknown fields, drops `verification==='rejected'`.
  - `src/backend/services/insurer-contacts.js` (new): `contactsFor(insurerId)` uses key `insurer-contacts:<lowercase id>`, `signatureFor(body)` (`reference-data-port.js`), `put({ttlMs: 7d})`, filter `isValidContact`, fail soft to `[]`.
  - `src/backend/services/network-hospital-service.js`: export `insurerOf` as a named helper (no logic change).
  - `src/backend/repositories/network-hospital-repository.js`: add `countByInsurer({insurerId})`.
  - `tests/insurer-contacts.test.mjs`.
- Verify: test file passes with no network (stub client); `node --test tests/network-hospital*.test.mjs`.
- Fence: no compose or route; no FSS repo change.

**M4: Service, route and wiring** · crew-builder (Sonnet) · depends on M2, M3 [sec]
- Where:
  - `src/backend/services/household-memory-service.js` (new): `build({householdId, adultId})` returns 404 unless the caller is owner. Holdings query is the same as chat :216. A holding whose own document is unreadable renders as "Not shown: consent withdrawn" (no whole-file 403). Gathers per §3.1. Calls `readFor` with its own `maxHoldings: 20` option (add that parameter to `digest-retrieval.js`, default stays 5). Flag `HOLDINGS_ENABLED && MEMORY_ENABLED`, else 503.
  - `src/backend/services/digest-retrieval.js` (the `maxHoldings` parameter only).
  - `src/contracts/data-purposes.js`: register the `household_cover_memory` use of `person_records` health conditions (enum only) under `profile_intake`. FOR LEGAL REVIEW.
  - `src/server/routes/household-memory-routes.js` (new): `GET /api/v1/households/{id}/cover-memory` returns markdown; `?format=json` returns the contract shape; `no-store`.
  - `src/server/routes/v1-backend-routes.js`: register it.
  - `src/backend/services/backend-services.js`: construct `householdMemory` after `networkHospitals` (:232) and export it in the services object (:239).
  - `tests/household-memory-route.test.mjs` (PG).
- Verify: `REQUIRE_POSTGRES=1 node --test tests/household-memory-route.test.mjs tests/chat-digest.test.mjs tests/digest-selection.test.mjs tests/memory-document.test.mjs`. Cases: owner gets markdown and JSON; non-owner 404; other household 404; flags off 503; one withdrawn grant hides only that holding.
- Fence: no `chat-v1-service.js` change; no migration.

**M5: Docs** · crew-grunt (Haiku)
- Where: `docs/runbooks/chat-and-memory.md` (route, flags), `docs/iterations/LATEST.md` (one row), `.env.example` (no new flag in PR-B).
- Verify: `git diff --check`; links resolve.
- Fence: docs only.

**R1: Review PR-B** · crew-reviewer (Opus) with security-sweep
- Runs all evals; reviews `git diff main...feat/household-cover-memory`; findings as attack stories with file:line; differential probe (same synthetic household on `main`'s memory-document vs the branch file, so no value that main masks is shown).
- Verify: SHIP with 0 🔴.

**S1: Ship PR-B** · main thread
- `npm run check`, `npm run eval:safety`, `bash scripts/verify.sh`, `git diff --check`, `gitleaks git .`; push; `gh pr create` (7 sections); `gh pr checks --watch`; merge only on green `verify`.

### Stage 2: the page shows it (visible: `/family/memory` on the mock server lists all sections)

**F1: Frontend counterpart** · crew-builder (Sonnet), worktree, port 3211 · depends on the M2 contract shape (frozen)
- Where (corrected 2026-11-26 from `origin/main`; the earlier `overview.ts` and `markdown-sections.ts` paths do not exist). Mirror the per-holding memory document end to end:
  - `src/server/backend/covers.ts`: add `getCoverMemory(ctx)` beside `getMemoryDocument` (:62). It calls `GET /api/v1/households/${enc(ctx.session.h)}/cover-memory` with `{ text: true }`, drops `- UIN:` lines, and refuses a body with a UIN anywhere else. That is the same rule `getMemoryDocument` applies, because a UIN is service-only in this app.
  - `src/adapters/covers-contract.ts`: add `coverMemoryIn = z.object({ markdown })` next to `memoryDocumentIn` (:249).
  - `src/app/api/app/covers/cover-memory/route.ts` (new): `withCovers`, copying `covers/holdings/[id]/memory-document/route.ts`.
  - `src/adapters/types.ts` (:206), `src/adapters/covers.ts` (:129) and `src/adapters/mock/covers.ts` (:153): add `coverMemory()`.
  - `src/app/(app)/family/memory/page.tsx` (new) and `src/components/cover-real/CoverMemory.tsx` (new): render sections the way `cover-real/MemoryDocument.tsx` does, with ruled headings and no sample or disclaimer chrome.
- Tests: `tests/components/cover-memory.test.tsx` (mirror `tests/components/memory-document.test.tsx`) and `e2e/cover-memory.spec.ts`.
- Verify: `npm test`, `npm run typecheck`, `npm run lint`, and Playwright on port 3211 only. Repo `playwright.config.ts` pins port 3201 with `reuseExistingServer: true`, so run `npx playwright test e2e/cover-memory.spec.ts --config <scratch>/playwright.3211.config.ts`. That uncommitted override sets port 3211 and `reuseExistingServer: false`. Do not edit the repo config.
- Fence: no landing repo; no other page edits; never touch `feat/production-ui`.

**R2 + S2: Review and ship PR-F** · crew-reviewer (Opus), then main thread.

### Stage 3: chat answers from it (visible: with the flag on, "whom do I call for a claim" cites `contact:` and makes 0 model calls) — PR-B2

**B2: Memory-first chat + erasure plumbing** · crew-builder (Sonnet) · depends on S1 merged and a rebase on the other session's T4 [sec]
- Where (≤6):
  - `chat-v1-service.js`: one block before the digest step (:643), only when `CHAT_MEMORY_FIRST_ENABLED==='true'` **and** `mayReadFacts`. Under the same flag, a contact-intent carve-out before `isPersonalDataQuestion` (:586). `selectMemoryLines` (caps 3 sections, 12 lines, 6 KB). Lines with factClass `product_term` and digest lines go to `modelAnswer` (gate + current chat grant, labels as digest). Every other class gets a deterministic code sentence with no model call. Meta `memory_served` plus closed fallback reasons. With the flag off, behaviour is byte-identical.
  - `src/features/household-memory/select.js` (new).
  - `chat-answer-card.js`: `guardTurnAnswer(turn, { contacts })` passes contacts to `guardAnswerCard`, so C10 resolves `contact:` ids.
  - `memory-erasure.js`: export `deleteChatDerivedFrom`. Traces put `decl:/pay:/due:/member:/pr:` ids in `retrieval_traces.chunk_ids`. Collect those ids in `eraseMemoryForConsentGrant` (:107) and `eraseMemoryForMember` (:132).
  - `declaration-repository.js` `update` (:81) and `delete` (:119), `person-record-repository.js` set and delete (:149, :180): call `deleteChatDerivedFrom` with the ids inside the transaction.
  - `data-purposes.js`: memory-first model slot (product_term lines only).
- Tests: `tests/chat-memory-first.test.mjs` (flag off identical; personal question makes 0 model calls; recorded stub input has no name, age, declaration, premium, pincode or sum insured; cross-policy question cites both policies; non-owner gets nothing; 2-call cap), `tests/household-memory-erasure.test.mjs` (declaration delete or update, grant revoke, member remove, and person-record delete each delete the citing thread).
- Verify: those tests plus every test that imports a changed module (`grep -l` rule), `npm run check`, `npm run eval:safety`.
- Fence: no change to `planProcedure`, the rules, the guard checks other than the contacts pass-through, or the digest build.

**R3 + S3: Review and ship PR-B2** · Opus reviewer with security-sweep and a differential probe of chat model input (main vs branch).

## 5. Pass / fail

Pass:
1. The synthetic 2-policy household renders 14 sections in order, every line tagged with policy, source, status and factClass (golden).
2. Non-owner and foreign household get 404; flags off give 503; a withdrawn grant hides one holding only.
3. No full policy number, ID-like value, non-validated phone or e-mail, or raw pincode in the render; the differential probe vs `main` is clean.
4. The file needs zero paid calls; every test runs offline.
5. PR-B2: flag off gives existing chat tests unchanged; flag on sends only `product_term` lines to the model (asserted on recorded input); every new erasure path deletes the citing thread.
6. `npm run check`, `npm run eval:safety`, `verify.sh`, `git diff --check`, `gitleaks` exit 0; real CI `verify` green; frontend test, typecheck and Playwright green.

Fail (blocks merge): a personal value in the model input; a flag-off change; a new table; a 🔴; CI red; a consistency line worded as a legal finding; reason (b) reading `note` text or a withheld record.

## 6. Fit and alignment

| Rule | Fit |
|---|---|
| Deterministic decides | Composer, consistency, differences and selection are code |
| Consent and gate | Only `product_term` lines reach the model; current chat grant; memory-first is owner only |
| Revocation erases derived | The file stores nothing; PR-B2 erases chat text derived from declarations, payments, dues, members and person records |
| RLS and sealing | No new table |
| Legal wording | Header, consistency, contact fallback and reason (b) marked FOR LEGAL REVIEW; reason (b) on by owner decision |
| Multi-policy vision | Policy tags, differences table, per-person sum insured; digest read cap raised to 20 for the file |
| Owner direction | The file is the primary answer source; raw FSS and PDF only on fallback |
| Beta counterpart | PR-F |
| Parallel session | Separate build docs; PR-B2 rebases after their T4 |

## 7. Risks with tripwires

- **Chat merge conflict with the other session** (T4/T7/T8 edit `chat-v1-service.js`). Tripwire: `git merge-tree` against `origin/main` before B2 dispatch. Fallback: rebase, keep B2 one block.
- **FSS contacts empty for synthetic insurers** (route requires `data_origin='real'`). Tripwire: M3 test stub only; a live check is optional. Fallback: the schedule-helpline line.
- **OPD data sparse** (no digest section). Tripwire: section 8 is "Not stated" on the V08 household. Fallback: accept; a dedicated digest group is a later paid task.
- **The `isPersonalDataQuestion` carve-out widens chat**. Tripwire: the safety eval goes red. Fallback: drop the carve-out; contacts then come from the page only.

## 8. Verification end to end (free)

1. Local PG 17, `REQUIRE_POSTGRES=1 npm run check`.
2. `npm run dev` with `HOLDINGS_ENABLED=true MEMORY_ENABLED=true`; seed the synthetic household with the route-test seeder; `curl -H "Authorization: Bearer <synthetic>" 127.0.0.1:8787/api/v1/households/<h>/cover-memory`.
3. Frontend: `NEXT_PUBLIC_ADAPTERS=mock npm run dev -- -p 3211`, open `/family/memory`; Playwright.
4. PR-B2: `CHAT_MEMORY_FIRST_ENABLED=true` with the stub model; ask the 3 Priya questions; check `memory_served` and the citations.

## 9. Owner decisions (asked before build)

- Q1 answered: chat memory-first ships as a separate PR-B2 after PR-B.
- Q2 answered: the health-record undeclared-condition check is built and ON; wording stays FOR LEGAL REVIEW.

After exit: add a build-lessons line ("plans pin each step's exact files, code-level change, verify and fence, plus a fit table"), since plan mode blocks that edit now.
