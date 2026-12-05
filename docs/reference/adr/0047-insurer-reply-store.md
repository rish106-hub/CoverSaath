# ADR 0047: Insurer reply store (phase 1, in-app paste)

Status: accepted for phase 1, 2026-12-05. Wording that a person sees (labels, notice lines, error text) is FOR LEGAL REVIEW and is not final.
Design: issue #425, `i425-design.md` (sections 3-5). Owner decisions of 2026-12-04 are recorded below.

## Context

A Depends answer can carry an "Email insurer" card. The e-mail leaves from the person's own mail app, so the insurer's reply lands in the person's
inbox and CoverSaath sees nothing of it. The owner wants to keep that reply beside the answer it belongs to. No mailbox, no new AWS service and no
new dependency are added in phase 1.

## Decision

1. **Phase 1 is in-app paste.** The owner pastes the reply on a Depends answer. The backend masks identifiers and contact values, seals the text and
   stores it in the new table `insurer_replies` (migration 083). T425a (this change) adds the store, the masking, the erasure paths and the
   registries only. The routes (T425b), the chat display (T425c) and the frontend (T425d) follow.
2. **Provenance and status are fixed.** `provenance = 'user_pasted'` and `status = 'extracted_unverified'`, enforced by CHECK constraints. CoverSaath
   cannot tell that the insurer wrote a pasted text, so the row is never called insurer-sourced or verified.
3. **A stored reply never changes a verdict.** It is shown beside a Depends answer only, never inside the card, never in stored turn text or
   traces, and never sent to a model, a log or an analytics event. A false paste therefore cannot turn a Depends into a Yes.
4. **Consent is the owner's own `profile_intake` grant** (scope `profile_field / collect / health_or_policy_content`), resolved server-side and
   re-checked `FOR SHARE` inside the write transaction under the household lock. No new consent purpose and no new grant screen. The dormant
   `institutional_clarification` purpose is not used. FOR LEGAL REVIEW: the `profile_intake` notice lists "notes you choose to add" and does not yet
   name insurer replies; a line for the next notice version is proposed.
5. **Sealing.** `question_enc` (a copy of the person's chat question) and `reply_text_enc` use `enc2.` envelopes with AAD
   `insurer_replies.<column>.<row id>` (ADR 0013). They are opened only in `InsurerReplyRepository` and never searched in SQL. Matching uses the plain
   columns `holding_id` and `topic_keys` (registry names, not personal data). A keyless question is matched in application code by exact equality
   after normalisation (NFKC, lower case, spaces collapsed, trailing `?.!` removed), never fuzzily.
6. **Masking before storage** (`src/features/insurer-reply/mask.js`). Each match becomes `[removed]` and is counted in `masked_count`:
   e-mail addresses; PAN shapes; tokens of 6 or more characters that mix letters and at least 4 digits (policy, claim and ticket numbers; a currency
   prefix followed only by digits such as `INR50000` or `Rs.50000` is kept); runs of 8 or more digits joined only by spaces or hyphens (phone,
   Aadhaar-like and card numbers; commas are not separators, so `5,00,000` survives); a 6-digit run within 20 characters of `code`, `otp`, `pin` or
   `pincode`. If the guard's `containsIdentifier` or a contact shape that the frontend drops from an e-mail draft still matches, a last pass masks every
   digit run of 6 or more digits. Only if the text is still unsafe does the write fail with `INSURER_REPLY_UNSAFE` (400): masking fails closed and never
   stores doubtful text. Text is limited to 4000 characters before and after masking.
7. **Immutable rows.** UPDATE is refused by trigger `insurer_replies_immutable`; replacing a reply is delete then insert in one transaction under the
   household lock. The single allowed update is the foreign-key `SET NULL` of `source_turn_id` when the source turn is deleted (the reply is the
   person's own addition and stays tied to the holding). One live reply per source turn (partial unique index) and at most 50 replies per household.
8. **Erasure.** Every path deletes the row (rows are deleted, never redacted):

   | Trigger | Where |
   |---|---|
   | `profile_intake` grant revoked | `eraseMemoryForConsentGrant`, by `consent_grant_id`; revoking the chat or document grant leaves the reply |
   | Household erased | `eraseMemoryForHousehold`, before `policy_holdings` |
   | Document or holding erased | `eraseMemoryForDocuments` before the holding goes; the `ON DELETE CASCADE` foreign key is the backstop for direct holding deletes |
   | Member erased | `eraseMemoryForMember`, by `member_ids` |
   | Owner deletes one | `InsurerReplyRepository.delete` (route in T425b), counts-only audit |
   | Source turn deleted | foreign key `SET NULL`; the reply stays |

   The question copy is kept with the reply the person chose to add. Revoking the chat grant deletes the model-worded thread but keeps the reply and
   its question; revoking `profile_intake`, deleting the reply, or erasing the holding, a member or the household removes both. FOR LEGAL REVIEW.
9. **RLS.** The table enables row level security and revokes `anon`, `authenticated` and `PUBLIC` in its own migration.
10. **Export** of replies is not part of phase 1, matching `member_declarations` today. Follow-up FOR LEGAL REVIEW (access right).
11. **Retention class** is `until_consent_ends`.

Owner decisions (2026-12-04): phase 1 paste only; consent is the existing `profile_intake` grant; a reply never changes a verdict; this ADR lives in
`docs/reference/adr/`; if the inbound mailbox is ever built it uses the subdomain `replies.knowvia.in` with no domain purchase.

## Residual risks (accepted)

- **Names are not detectable** and stay in the sealed text (owner-only access, sealed at rest). Addresses and free-form identifiers that match none of
  the masking shapes also stay.
- **The text is person-supplied.** Anyone can paste anything; the label "as you added it, not checked" (FOR LEGAL REVIEW) is the honest description.
- **Cautious false masking.** Eight or more digits joined by spaces or hyphens are removed, so a date such as `12-03-2026` is masked; amounts written
  with commas and dates written with slashes are kept.
- **Keyless matching is narrow.** About half of yes/no-shaped questions carry no topic key in the synthetic fixtures, so those replies show again only
  for a repeat of the same question. A counts-only tripwire (replies with empty `topic_keys` versus shown events) is planned for T425c.

## Deferred option: inbound mailbox (phase 2, not built)

Start only after at least 20 pasted replies in 30 days are measured. It needs its own ADR, the processor register update (AWS SES receiving in
`ap-southeast-2`), a new consent purpose (`institutional_clarification`) with a notice, and the hardening process for the API host role.
Accept rules the ADR must pin:

- A per-ask token of 16 letters A-Z without I and O (about 73 bits, no digits so it passes the draft guards), in the forwarding address local part
  only, valid for 60 days and single-use.
- Accept a message only when the token matches a live ask, the From address's keyed hash equals the owner's `adult_users.contact_email_hash`, SES SPF
  and DKIM verdicts pass for the From domain, and virus and spam verdicts pass. Otherwise drop silently and log a counts-only event.
- Provenance `user_forwarded` (still `extracted_unverified`): forwarding breaks the insurer's DKIM chain and is never proof that the insurer sent it.
- Raw MIME in S3 weakens the sealed-database rule, so it needs SSE, a 1 to 3 day expiry and delete after ingest.

Rejected: forwarding to the existing `knowvia.in` mailbox with an IMAP poller (a third-party mailbox with human access and no clean erasure) and a
`cc` reply address in the `mailto` link (the frontend contract forbids it and CoverSaath would receive the person's outgoing mail).

## Consequences

- One new sealed store, one repository, one pure masking module. No route, flag, dependency or infrastructure change in T425a.
- Rollback: revert the code (nothing reads the table until T425b and T425c); a synthetic-only project may drop the table. Production holds real data
  from 2026-11-29, so a drop there needs the owner's approval.
- `AGENTS.md` still names ADR number 0045 for the next decision; the owner asked for that stale line to be fixed in the PR that lands the ADR.
