# Data lifecycle: erasure, export and retention (S3)

Status: implemented locally, uncommitted. Synthetic data only. **Everything here that reads like a retention period, a legal basis or user-facing wording is a placeholder FOR LEGAL REVIEW. It is not legal advice and nothing in it is final.**

Code: `src/contracts/data-lifecycle.js` (registry, the single list), `src/backend/repositories/erasure-repository.js`, `src/backend/services/data-lifecycle-service.js`, `data-export-service.js`, `retention-service.js`, `src/server/routes/data-lifecycle-routes.js`, `scripts/retention-sweep.mjs`.
Proof: `tests/data-erasure-proof.test.mjs` (SQL proof), `tests/data-erasure-api.test.mjs` (routes, authorisation, export, sweep).

## What erasure means here

Deterministic code erases; no model decides. One transaction per request under the household advisory lock: all or nothing. Order inside: withdraw consents (household erasure only), erase documents through the existing document path, erase runs and derived stores, scrub content, delete rows nothing refers to, write the deletion-ledger row, append a counts-only audit event.

Rows that must stay are **content-free tombstones**, for two reasons that exist in the schema today:

1. `audit_events` is append-only and has foreign keys to `households` and `service_cases`. Those two rows (and the adult row a case tombstone names) cannot be deleted without dropping those foreign keys.
2. Append-only tables (`evidence_facts`, parameter observations, structuring runs and jobs, proposed parameters, registry pins) cannot be deleted. Their content is redacted in place through the narrow update their triggers allow. Rows they point at (document, page, policy, member, run, grant) stay as scrubbed tombstones.

A tombstone holds ids, enumerations, digests and timestamps. The proof test checks the documented residue fields of the remaining rows and that no fixture canary string appears in any column of any table. It is evidence for those fields and canaries, not a proof that every remaining row is content-free.

**Open decision for the owner (not done here):** drop the two audit foreign keys so household and case tombstones can be deleted too. That alone does not make adult tombstones deletable: retained case tombstones still name an adult through `service_cases.opened_by_adult_id`, and other adult references may remain, so the adult-reference decision is separate. Either change touches an audit-adjacent schema and needs an independent review. Until then the residue above is the floor.

## Operations

| Operation | Who | Route | Notes |
|---|---|---|---|
| Erase case | owner, operator, backup operator, or the case opener with a writing role | `POST /api/v1/cases/{id}/erasure` body `{"confirm":"<case id>"}` | the case answers 404 afterwards (ledger) |
| Erase member | owner or member role | `POST /api/v1/households/{id}/members/{memberId}/erasure` | owner and account holders: 409 `MEMBER_PROTECTED` (use household erasure). Records about the member and cases whose subject is the member go. Text inside uploaded documents that mentions the member is document content: erase the document or the case. |
| Erase household | owner only | `POST /api/v1/households/{id}/erasure` | revokes every grant (audit actor is the owner), erases all cases, user data, sessions and identities of adults who belong to no other household |
| Export | any household role, own data | `GET .../households/{id}/export`, `.../cases/{id}/export`, `.../members/{memberId}/export` | see Export |
| Retention sweep | operator script, not an HTTP route | `npm run retention:sweep [-- --apply]` | dry run by default |

Erasure does not need current processing consent: a person must always be able to erase their data. A foreign or missing id answers 404. Bytes in document storage are removed after the transaction by the document worker; until then the status is `erasure_pending_storage` (HTTP 202), then the tombstones are pruned. A second call with a session that still exists is 404; after household erasure the owner's own session is gone, so a retry with the same token is 401.

## Table-by-table map

Kinds: `delete` rows removed; `scrub_prune` content scrubbed, then the row is removed when no other row refers to it (foreign keys are read from the catalog); `redact_only` append-only, redacted in place; `tombstone` row stays by design; `audit_retained` codes and counts only; `ledger` the deletion ledger (`retention_records`); `global` not household data. A test fails when a live table is missing from the registry.

| Table | Erasure | Export section | Treatment |
|---|---|---|---|
| `households` | tombstone | household | Name overwritten, status closed; the row stays because audit_events points at it. |
| `adult_users` | scrub_prune | viewer | Reached by adult id. Name, e-mail, phone, ciphertext and hashes cleared; account closed. Stays as a tombstone while a case tombstone names the adult. |
| `household_roles` | delete | - | Deleted. |
| `household_members` | scrub_prune | members | Name, label and date of birth cleared; deleted unless an append-only fact or parameter record names the member. |
| `api_sessions` | delete | - | Reached by adult id. Deleted for adults who belong to no other household. |
| `auth_identities` | delete | - | Reached by adult id. Deleted for adults who belong to no other household. |
| `auth_refresh_tokens` | delete | - | Token hashes only. Deleted by cascade from api_sessions, which go with the household or the adult. |
| `webauthn_credentials` | delete | - | Reached by adult id; sealed label, public key and counter. Deleted by cascade when the adult row goes. |
| `devices` | delete | - | Reached by adult id; sealed label. Deleted by cascade when the adult row goes. |
| `notice_acceptances` | delete | - | Reached by adult id; notice version and time only. Deleted by cascade when the adult row goes. |
| `auth_challenges` | global | - | Keyed hashes that expire in minutes and name no person. Purged by the housekeeping sweep. |
| `auth_signing_keys` | global | - | Public key halves and key ids only. Not personal data. |
| `consent_grants` | scrub_prune | consents | All grants revoked, then deleted unless an append-only structuring job still names the grant. |
| `consent_scopes` | scrub_prune | consents | Deleted with the grant. |
| `consent_revocations` | scrub_prune | consents | Free-text reason cleared; deleted with the grant. |
| `service_cases` | tombstone | cases | Case facts overwritten, status closed; the row stays because audit_events points at it. Hidden through the ledger. |
| `case_participants` | delete | - | Deleted. |
| `workflow_runs` | scrub_prune | runs | Input cleared, run revoked; deleted unless an append-only record names the run. |
| `workflow_tasks` | scrub_prune | - | Input, output and error text cleared; deleted with the run. |
| `workflow_task_dependencies` | delete | - | Deleted. |
| `workflow_events` | delete | - | Deleted. |
| `reviewer_findings` | delete | - | Deleted (messages can quote evidence). |
| `release_gates` | delete | - | Deleted. |
| `human_reviews` | delete | - | Deleted. |
| `human_approvals` | delete | - | Deleted. |
| `integration_outbox` | delete | - | Deleted (payloads are outgoing provider requests). |
| `coverage_graph_snapshots` | scrub_prune | - | Graph cleared; deleted when nothing refers to it. |
| `coverage_graph_nodes` | delete | - | Deleted. |
| `coverage_graph_edges` | delete | - | Deleted. |
| `document_uploads` | scrub_prune | documents | Erased through the document path (bytes removed, name and hash replaced); the row is deleted once the bytes are gone and nothing refers to it. |
| `document_blobs` | delete | - | Encrypted bytes deleted by the document erasure trigger. |
| `ocr_jobs` | scrub_prune | - | Result and authorisation cleared; deleted with the document. |
| `source_pages` | scrub_prune | - | Text and blocks cleared; deleted with the document unless an append-only record names the page. |
| `policy_clauses` | delete | - | Deleted. |
| `policy_answers` | delete | - | Deleted. |
| `policy_profiles` | delete | - | Deleted by the document erasure trigger, by case and household erasure, and when processing consent is withdrawn. Names are sealed. |
| `policy_facts` | delete | - | Deleted by the document erasure trigger, by case and household erasure, and when processing consent is withdrawn. Exact values are sealed. |
| `fact_evidence` | delete | - | Deleted with its fact. Quotes are sealed. |
| `memory_chunks` | delete | - | Deleted with its holding or source document, on consent revocation and household erasure. Text is sealed; the embedding is plaintext by necessity. |
| `policy_digests` | delete | - | Deleted with its holding, on household erasure, on document withdrawal and on revocation of the chat or document_processing grant it used; chat threads that cited its lines go first. Digest text and line index are sealed; the rest is ids, hashes and counts. |
| `chat_threads` | delete | - | Deleted on household erasure, with its holding, and whenever a retrieval trace names an erased holding, fact or chunk. |
| `chat_turns` | delete | - | Deleted with its thread. Content and voice transcript are sealed; audio only under VOICE_AUDIO_RETAIN. |
| `chat_nps_prompts` | delete | - | Deleted by household erasure and with the adult. A counter, two timestamps and a closed outcome; the NPS score itself is never stored here (it goes only to the consent-gated analytics outbox). |
| `insurer_replies` | delete | - | Deleted on revocation of the profile_intake grant it was written under, with its holding (memory-erasure.js and cascade), on member removal, on owner delete and on household erasure. The question copy and masked reply text are sealed; provenance is always user_pasted and status extracted_unverified (migration 083). |
| `retrieval_traces` | delete | - | Deleted with its thread. Ids and a retrieval mode only. |
| `chat_turn_feedback` | delete | - | Deleted with its turn (ON DELETE CASCADE), so with its thread on household erasure, document erasure, consent revocation and member removal. A value and closed reasons only; never free text. |
| `provider_calls` | delete | - | Deleted by household erasure. Counts, a payload digest, usage and cost only; never a prompt or a response. |
| `payment_events` | redact_only | - | Kept after household erasure; there is nothing to redact (ids, amounts, currency, enums and a body hash only; never the raw body and no e-mail, phone, VPA or card field) and a trigger makes the table append-only (migration 093): the only changes are orphan adoption, the 30-day orphan purge and the retention purge. Deleted by the retention sweep with its order once `retain_until` has passed. Consent revocation does not erase them. FOR LEGAL REVIEW: retention of transaction records after erasure. Append-only by trigger an owner or superuser can disable: it holds only once the API runs as the S1 runtime role (prod probe 2026-12-11: superuser, live blocker). |
| `analytics_outbox` | delete | - | Deleted by household erasure. Allowlisted event names, closed-vocabulary properties and a salted hash only; unsent rows are also dropped when analytics consent ends. |
| `erasure_restore_outbox` | ledger | - | Erasure-proof metadata, no personal data: a keyed hash (HMAC) of an erased household id, a closed kind and reason code, and a time. No household link, so it survives the erasure it records; kept as the restore ledger until the host shipper copies it to the off-database ledger and deletes it. |
| `analytics_erasure_requests` | global | - | Keyed hash only, no household link: the HMAC distinct id, a closed queue state, an attempt counter and times. A deletion request to the analytics provider; at most one open request per hash; rows are deleted 30 days after the request is made or given up. |
| `catalogue_reviews` | delete | - | Deleted. |
| `catalogue_reviewer_grants` | delete | - | Deleted. |
| `policies` | scrub_prune | policies | Insurer, number, dates cleared; deleted unless a fact or parameter record names the policy. |
| `policy_members` | delete | - | Deleted. |
| `evidence_facts` | redact_only | facts | Append-only. Value, locator and source redacted; key, state and ids stay. |
| `fact_conflicts` | delete | - | Deleted. |
| `coverage_parameter_records` | scrub_prune | - | Identity is immutable; deleted unless an append-only observation names the record. |
| `coverage_parameter_acquisitions` | delete | - | Deleted. |
| `coverage_parameter_resolutions` | delete | - | Deleted (resolved values are derived data). |
| `coverage_parameter_observations` | redact_only | - | Append-only. Value redacted; ids and digests stay. |
| `coverage_parameter_registry_pins` | redact_only | - | Immutable. Holds a run id and a registry version only. |
| `policy_structuring_runs` | redact_only | - | Append-only. Stamped erased; ids and counts stay. |
| `policy_structuring_jobs` | redact_only | - | Append-only. Stamped erased; ids and status stay. |
| `proposed_parameters` | redact_only | - | Append-only. Label and value cleared. |
| `profile_answers` | delete | profileAnswers | Deleted. |
| `device_permissions` | delete | userData | Deleted. |
| `household_places` | delete | userData | Deleted. |
| `adult_preferences` | delete | userData | Deleted. |
| `onboarding_progress` | delete | userData | Deleted. |
| `person_records` | delete | userData | Deleted by household and member erasure, and when the consent that gated the record type is withdrawn. Payloads are sealed. |
| `policy_holdings` | delete | - | Deleted by the document erasure trigger, by household erasure and when the document consent is withdrawn. Ids and closed enums only. |
| `holding_documents` | delete | - | Deleted with its holding or document (cascade and the document erasure trigger), by document and household erasure. Ids and a closed enum only. |
| `fss_handoffs` | delete | - | Deleted with its holding (cascade), so with the document, the document consent and the household. Ids, closed enums, a counter and times only (migration 068). |
| `holding_fss_links` | delete | - | Deleted with its holding (cascade), so with the document, the document consent and the household. Ids and closed enums only (migration 068). |
| `household_memory_facts` | delete | - | Deleted with its holding, document, member, on consent revocation and household erasure. Values are sealed. |
| `memory_conflicts` | delete | - | Deleted with its holding or facts, on consent revocation and household erasure. Ids and closed enums only. |
| `member_declarations` | delete | - | Deleted with its member, on consent revocation and household erasure. The label is sealed. |
| `holding_members` | delete | - | Deleted with its holding or document (cascade), on consent revocation, member removal and household erasure (memory-erasure.js). The printed name, listed conditions and insured-since are sealed (migration 076). |
| `policy_slot_payments` | tombstone | - | Kept after household erasure as a pseudonymous transaction record: the adult link is cleared, `erased_at` is set and `retain_until` is computed by a database trigger from database-stamped times (migration 093): the end of the Indian financial year of the later of `paid_at`, `paid_recorded_at` and the first capture fact, plus 8 years, for any order that captured money (a mismatched capture counts); 30 days after erasure for an order that never captured money. A trigger fences identity columns and refuses deletion before `retain_until`; the retention sweep (`paymentRecords`) deletes expired rows. Razorpay order and payment ids, the amount and status only; no card, UPI, bank or contact detail. FOR LEGAL REVIEW: retention period (verify with CA/counsel). Tamper protection is by triggers an owner or superuser can disable, so it holds only once the API runs as the S1 runtime role; prod probe 2026-12-11 found a superuser (live blocker). |
| `premium_payments` | delete | - | Deleted with its holding, on consent revocation and household erasure. Amount and agent name and code are sealed. |
| `premium_dues` | delete | - | Deleted with its holding, on consent revocation and household erasure. Amount is sealed. |
| `tool_scenarios` | delete | userData | Deleted. |
| `job_queue` | delete | - | Identifiers only (kind, document and grant ids). Deleted on revocation, document erasure and household erasure; never blocks an erasure. |
| `household_changes` | delete | - | Sync change log (migration 046): ids, revisions and operations only, no values. Deleted on household erasure, after the data erasures that log their own deletes. |
| `household_sync_state` | delete | - | Sync cursor state (migration 046): counters and times only. Deleted on household erasure. |
| `app_events` | delete | - | Deleted by household, case and adult id. |
| `idempotency_keys` | delete | - | Reached by its `household_id` and `case_id` columns (migration 040; the response is sealed, so ids inside it cannot be searched), plus legacy needle and upload-scope queries for rows older than 038. Responses can carry document names and job content. |
| `retention_records` | ledger | - | The deletion ledger. Reason code and times only. |
| `audit_events` | audit_retained | audit | Append-only hash chain; codes and counts only. |
| `insurers` | global | - | Reference data shared by every household. |
| `integration_webhook_events` | global | - | Provider events without a household key (operator data). |
| `model_budget_scopes` | global | - | Process-wide spend counters. |
| `model_budget_reservations` | global | - | Process-wide spend counters. |
| `rate_limit_buckets` | global | - | Keyed request counters; the key is a keyed hash. |
| `evidence_claims` | global | - | Short-lived question claims keyed by a hash; no household content, purged at expiry. |
| `reference_cache` | global | - | Public insurer and product reference data fetched from the reference service; no household, case or consent link. |
| `reference_cache_leases` | global | - | Expiring refresh lease keyed by reference key; random owner token only. |
| `reviewed_product_terms` | global | - | Product-level reviewed insurer terms (migration 084); no household, case or consent link; retire = superseded_at. |
| `product_term_reads` | global | - | Machine reads of public insurer wording (migration 096); no household link; no erasure path because nothing derives from a household; retire = superseded_at. |
| `network_hospitals` | global | - | Public hospital directory synced from the reference service (migration 055); no household, case or consent link. |
| `schema_migrations` | global | - | Migration ledger. |
| `coverage_parameter_registry_versions` | global | - | Registry reference data. |
| `coverage_parameter_observation_rules` | global | - | Rule reference data. |
| `curated_source_archives` | global | - | Public insurer wording collected by operators; no household link. |
| `curated_product_submissions` | global | - | Operator-curated public product data; names the curator adult only. |
| `curated_action_nonces` | global | - | Operator signed-action nonces. |
| `source_curator_grants` | global | - | Operator role grants; names the curator adult only. |

For the synthetic fixture the proof test pins the exact residue after a household erasure: household, case, 2 members, 1 grant, 1 run, 1 document with its OCR job and page, 1 policy, 2 facts, 1 parameter record and observation, 1 registry pin, 1 structuring run and job, 1 proposed parameter, 2 ledger rows and the audit chain. All content-free.

## Export

Returns the caller's own data. Other adults' places, preferences, scenarios and answers are never included; a date of birth follows the existing field-consent rule; fact values show only when the caller stated them; the audit trail is included for the owner only. Excluded everywhere (counts only): document bytes, OCR text and clauses, model prompts and outputs, credentials. Each export appends a counts-only audit event. A case export needs the same field permission as reading the case. FOR LEGAL REVIEW: whether this satisfies an access request.

## Retention registry (placeholders, FOR LEGAL REVIEW)

Retention is configuration. An unset variable means not scheduled and the sweep does nothing for it. The placeholder is a suggestion, never a default.

| Variable | Applies to | Action | Placeholder |
|---|---|---|---|
| `RETENTION_CLOSED_CASE_DAYS` | cases that are closed or revoked | erase the case | 365 days |
| `RETENTION_INACTIVE_HOUSEHOLD_DAYS` | households with no activity | erase the household | 730 days |
| `RETENTION_EXPIRED_SESSION_DAYS` | expired or revoked API sessions | delete the session | 30 days |
| `RETENTION_DELETED_DOCUMENT_DAYS` | document tombstones whose bytes are gone | delete the tombstone when nothing refers to it | 0 days |
| `RETENTION_ERASURE_LEDGER_DAYS` | deletion ledger rows | reported only (never deleted by the sweep) | 1825 days |

Always on, from values stored on each row: expired activity events (`APP_EVENTS_RETENTION_DAYS`, default 30), expired idempotency keys, expired current locations. The sweep is bounded per run and idempotent: 100 cases or households per rule (each its own transaction), 1000 rows for sessions, idempotency keys and expired locations, 5000 telemetry events, and document tombstones pruned for at most 500 households per run. The dry run reports the whole backlog; repeat the apply for a larger one. The sweep acts as the system actor `retention-sweep` and reports counts only. It never deletes the ledger. Open question for legal: statutory retention of consent and processing logs may require keeping more than the counts-only audit chain.

## Known gaps

- Revocation reasons are normalised to a fixed code before they are stored or audited (`REVOCATION_REASONS`). Audit rows written before that change can still hold a person's own words and cannot be erased; the export therefore releases only whitelisted code-shaped audit values.
- The marker `[erased]` is reserved: the app refuses it as a member name. Legacy plaintext rows written before that check (migration 019 allowed plaintext until the backfill) could in theory already hold it; such a row would be read as erased. No such row is known; check before the backfill if in doubt.
- `app_events` has no index on `case_id`, so a case erasure scans that table. Add one in a migration when telemetry volume warrants it (not done here: migration numbers are shared with other open branches).
- Account-holder self-erasure (one adult leaving one household) is not built. Household erasure covers adults who belong to no other household.
- Backups and provider-side copies (Supabase backups, Sarvam or Gemini retention) are outside this code. Needs a runbook and legal input.
- No migration was needed: the deletion ledger reuses `retention_records`, and the sentinel name `[erased]` (never a sealed value) marks scrubbed members.
