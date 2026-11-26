# ADR 0041: A household cover memory composed by code across all holdings, read first by chat

- Status: Proposed (2026-11-26). Builds on ADR 0013 (encryption, RLS), 0032 (memory document), 0036 (unchecked insurer facts), 0039 (insurer tier), 0040 (policy digest).
- FOR LEGAL REVIEW: the header notice, every section title, the consistency wording (including the health-notes finding), the contact fallback line and the chat framing.
- Full plan: `docs/build/household-memory/spec.md`.

**Context.** The owner (2026-11-26) wants one personalised, well-sectioned memory per household. It covers every policy, the people and their ages, premiums, renewals, terms, clauses, declarations, inconsistencies (including conditions noted but not declared), network hospitals, the TPA, insurer contacts and helplines, and OPD, vaccination and wellness features. The chat model answers from it, with the FSS pack and the own PDF only as fallback. Today `memory-document.js` renders one holding at a time, and the ADR 0040 digest holds product terms per holding only.

**Decision.**

1. **Compose on demand, no new table.** `src/features/household-memory/` (pure) composes a markdown file and a JSON section list from rows that already exist and are already sealed, across all holdings of the household (status `parsed`, `conflicts` or `ready`, at most 20). `src/backend/services/household-memory-service.js` gathers the rows and checks that the caller is the owner. Nothing is written, so there is no new seal, no RLS change and no new erasure path for the file itself.
2. **Fourteen fixed sections:** At a glance; Policies; People covered; Premiums and renewals; Cover and limits; Waiting periods; Exclusions, terms and key clauses; OPD, vaccination and wellness; Claims, TPA and network hospitals; Contacts and helplines; Declarations and consistency; Differences between policies; Open questions and conflicts; Where this comes from.
3. **Line contract.** Every line is written by code. It is tagged with its policy (`Policy A`, `Policy B`, in holding creation order), a source label, a page where known, a status (`extracted_unverified`, `conflicting`, `unknown`, `user_confirmed`, `reviewed_reference`), a fact class (`product_term`, `personal_value`, `declaration`, `premium`, `contact`, `location`), and an id derived from its source row (`fact:`, `digest:`, `decl:`, `pay:`, `due:`, `member:`, `contact:`, `hosp:`).
4. **Insurer contacts** come from FSS `GET /v1/insurers/{id}/contacts` through the allow-listed client and are cached in `reference_cache` for 7 days (public data, no household column). Only contacts that pass `isValidContact` are shown, chosen by `pickInsurerContact`. A reference outage yields no contacts and a "use the helpline on your schedule" line, never an error.
5. **Consistency is code.** Closed reasons: open `own_vs_declaration` conflicts; a condition in a member's health notes (the closed `conditions[].condition` enum only, never the free-text note; withheld records skipped) that is not in the policy's declared conditions; a household member on no policy; one person with different stated ages on two policies. The wording is neutral and asks the owner to check with the insurer. The health-notes finding is on by owner decision (2026-11-26) and registered as a use under `profile_intake` in `data-purposes.js`.
6. **Differences** between policies state values side by side per shared key and never rank a policy.
7. **Chat (separate PR, `CHAT_MEMORY_FIRST_ENABLED`, off unless exactly `true`).** The step sits after the fixed answers and `codeFullyAnswers`, and before the digest step. It is owner only (`mayReadFacts`). Only `product_term` lines and digest lines may reach the model, through the privacy gate and the current chat grant. Every other class is answered by a code-written sentence with no model call. Contacts resolve through the guard by id. Fallback is today's path. Chat text derived from declarations, payments, dues, members and person records is erased with them (ids carried in `retrieval_traces.chunk_ids`).

**Consequences.** One curated, cited view answers personal and cross-policy questions without a model, and costs nothing to rebuild. Each view does more reads (about 10 queries per holding). Freshness is exact. OPD and vaccination often read "not stated", because the digest has no dedicated group.

**Alternatives rejected.**
- A stored, model-written household markdown: it sends personal values to a model (against ADR 0040 D7), adds a sealed store and erasure paths, and needs paid builds.
- Extending the per-holding memory document only: it cannot answer cross-policy questions.

**Invariant map.** Ownership: owner-only route and chat step. Consent: unreadable documents hide their holding; health notes only when not withheld; the model gets product terms only. Revocation: no new store; chat erasure extended. Sealing and RLS: no new table. Legal wording: marked above.
