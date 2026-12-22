// Data lifecycle registry (S3): where personal and derived data lives, how an erasure treats it, whether the export
// includes it and which retention rule applies. It is the single list the erasure code, the retention sweep, the export
// and the proof tests agree on. A test (tests/data-erasure-proof.test.mjs) compares it with the live PostgreSQL
// catalog: a table that is not classified here fails the build, so a new store cannot ship without an erasure decision.
//
// FOR LEGAL REVIEW: the classes, retention periods and the "retained after erasure" rows below are engineering
// placeholders. They are not legal advice and are not final. See docs/reference/architecture/data-lifecycle.md.
//
// Erasure kinds
//   delete            every row of the erased scope is deleted.
//   scrub_prune       content columns are scrubbed in place, then the row is deleted unless another row still refers to it.
//                     A row that cannot go (a foreign key from an append-only table) stays as a content-free tombstone.
//   redact_only       an append-only trigger forbids deletion. Content columns are redacted in place through the
//                     narrow update the trigger permits; the row stays with ids, enumerations and digests only.
//   tombstone         the row stays on purpose (an audit foreign key points at it). Content columns are overwritten.
//   audit_retained    append-only audit chain. Payloads carry codes and counts only (never names, text or values).
//   ledger            the deletion ledger itself (retention_records): ids, reason code and times only.
//   global            not household data: reference data, operator data or process-wide counters.

export const ERASURE_KINDS = Object.freeze(['delete', 'scrub_prune', 'redact_only', 'tombstone', 'audit_retained', 'ledger', 'global']);

// Reason codes written to the ledger and the audit trail. 'retention_expired' and 'data_subject_request' are already
// accepted by every derived-store erasure path.
export const ERASURE_REASONS = Object.freeze({
  dataSubjectRequest: 'data_subject_request',
  retentionExpired: 'retention_expired',
});

// The name a scrubbed member or adult carries. Stored names are sealed (they start with enc1. or enc2.), so this plain
// literal can never be a real stored name; reads treat it as "erased" and skip the row.
export const ERASED_NAME = '[erased]';

const store = (table, erasure, scope, exported, note) => Object.freeze({ table, erasure, scope, exported, note });

// `scope` is a SQL predicate over the table with one placeholder: the household id. null means the rows are reached by
// adult or case id lists rather than by household (see the note). `exported` names the export section, or null.
export const DATA_STORES = Object.freeze([
  // Identity and membership
  store('households', 'tombstone', 'id = ?', 'household', 'Name overwritten, status closed; the row stays because audit_events points at it.'),
  store('adult_users', 'scrub_prune', null, 'viewer', 'Reached by adult id. Name, e-mail, phone, ciphertext and hashes cleared; account closed. Stays as a tombstone while a case tombstone names the adult.'),
  store('household_roles', 'delete', 'household_id = ?', null, 'Deleted.'),
  store('household_members', 'scrub_prune', 'household_id = ?', 'members', 'Name, label and date of birth cleared; deleted unless an append-only fact or parameter record names the member.'),
  store('api_sessions', 'delete', null, null, 'Reached by adult id. Deleted for adults who belong to no other household.'),
  store('auth_identities', 'delete', null, null, 'Reached by adult id. Deleted for adults who belong to no other household.'),
  store('auth_refresh_tokens', 'delete', null, null, 'Token hashes only. Deleted by cascade from api_sessions, which go with the household or the adult.'),
  store('webauthn_credentials', 'delete', null, null, 'Reached by adult id; sealed label, public key and counter. Deleted by cascade when the adult row goes.'),
  store('devices', 'delete', null, null, 'Reached by adult id; sealed label. Deleted by cascade when the adult row goes.'),
  store('notice_acceptances', 'delete', null, null, 'Reached by adult id; notice version and time only. Deleted with the sessions and identities of adults who belong to no other household (erasure step 6), then the adult row is pruned.'),
  store('auth_challenges', 'global', null, null, 'Keyed hashes that expire in minutes and name no person. Purged by the housekeeping sweep.'),
  store('auth_signing_keys', 'global', null, null, 'Public key halves and key ids only. Not personal data.'),
  // Consent
  store('consent_grants', 'scrub_prune', 'household_id = ?', 'consents', 'All grants revoked, then deleted unless an append-only structuring job still names the grant.'),
  store('consent_scopes', 'scrub_prune', 'consent_grant_id IN (SELECT id FROM consent_grants WHERE household_id = ?)', 'consents', 'Deleted with the grant.'),
  store('consent_revocations', 'scrub_prune', 'consent_grant_id IN (SELECT id FROM consent_grants WHERE household_id = ?)', 'consents', 'Free-text reason cleared; deleted with the grant.'),
  // Cases and workflow
  store('service_cases', 'tombstone', 'household_id = ?', 'cases', 'Case facts overwritten, status closed; the row stays because audit_events points at it. Hidden through the ledger.'),
  store('case_participants', 'delete', 'case_id IN (SELECT id FROM service_cases WHERE household_id = ?)', null, 'Deleted.'),
  store('workflow_runs', 'scrub_prune', 'case_id IN (SELECT id FROM service_cases WHERE household_id = ?)', 'runs', 'Input cleared, run revoked; deleted unless an append-only record names the run.'),
  store('workflow_tasks', 'scrub_prune', 'workflow_run_id IN (SELECT id FROM workflow_runs WHERE case_id IN (SELECT id FROM service_cases WHERE household_id = ?))', null, 'Input, output and error text cleared; deleted with the run.'),
  store('workflow_task_dependencies', 'delete', 'workflow_task_id IN (SELECT id FROM workflow_tasks WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE case_id IN (SELECT id FROM service_cases WHERE household_id = ?)))', null, 'Deleted.'),
  store('workflow_events', 'delete', 'workflow_run_id IN (SELECT id FROM workflow_runs WHERE case_id IN (SELECT id FROM service_cases WHERE household_id = ?))', null, 'Deleted.'),
  store('reviewer_findings', 'delete', 'workflow_run_id IN (SELECT id FROM workflow_runs WHERE case_id IN (SELECT id FROM service_cases WHERE household_id = ?))', null, 'Deleted (messages can quote evidence).'),
  store('release_gates', 'delete', 'workflow_run_id IN (SELECT id FROM workflow_runs WHERE case_id IN (SELECT id FROM service_cases WHERE household_id = ?))', null, 'Deleted.'),
  store('human_reviews', 'delete', 'case_id IN (SELECT id FROM service_cases WHERE household_id = ?)', null, 'Deleted.'),
  store('human_approvals', 'delete', 'case_id IN (SELECT id FROM service_cases WHERE household_id = ?)', null, 'Deleted.'),
  store('integration_outbox', 'delete', 'case_id IN (SELECT id FROM service_cases WHERE household_id = ?)', null, 'Deleted (payloads are outgoing provider requests).'),
  store('coverage_graph_snapshots', 'scrub_prune', 'household_id = ?', null, 'Graph cleared; deleted when nothing refers to it.'),
  store('coverage_graph_nodes', 'delete', 'snapshot_id IN (SELECT id FROM coverage_graph_snapshots WHERE household_id = ?)', null, 'Deleted.'),
  store('coverage_graph_edges', 'delete', 'snapshot_id IN (SELECT id FROM coverage_graph_snapshots WHERE household_id = ?)', null, 'Deleted.'),
  // Documents and what is read from them
  store('document_uploads', 'scrub_prune', 'household_id = ?', 'documents', 'Erased through the document path (bytes removed, name and hash replaced); the row is deleted once the bytes are gone and nothing refers to it.'),
  store('document_blobs', 'delete', 'household_id = ?', null, 'Encrypted bytes deleted by the document erasure trigger.'),
  store('ocr_jobs', 'scrub_prune', 'document_upload_id IN (SELECT id FROM document_uploads WHERE household_id = ?)', null, 'Result and authorisation cleared; deleted with the document.'),
  store('source_pages', 'scrub_prune', 'document_upload_id IN (SELECT id FROM document_uploads WHERE household_id = ?)', null, 'Text and blocks cleared; deleted with the document unless an append-only record names the page.'),
  store('policy_clauses', 'delete', 'household_id = ?', null, 'Deleted.'),
  store('policy_answers', 'delete', 'household_id = ?', null, 'Deleted.'),
  store('policy_profiles', 'delete', 'household_id = ?', null, 'Deleted by the document erasure trigger, by case and household erasure, and when processing consent is withdrawn. Names are sealed.'),
  store('policy_facts', 'delete', 'household_id = ?', null, 'Deleted by the document erasure trigger, by case and household erasure, and when processing consent is withdrawn. Exact values are sealed.'),
  store('fact_evidence', 'delete', 'household_id = ?', null, 'Deleted with its fact (document erasure trigger, case and household erasure, consent withdrawal). Quotes are sealed.'),
  // Memory chunks and chat (migrations 053-054). Erased by src/backend/repositories/memory-erasure.js.
  store('memory_chunks', 'delete', 'household_id = ?', null, 'Deleted with its holding or source document, on consent revocation and household erasure. Text is sealed; the embedding is plaintext by necessity.'),
  store('chat_threads', 'delete', 'household_id = ?', null, 'Deleted on household erasure, with its holding, and whenever a retrieval trace names an erased holding, fact or chunk (document erasure, consent revocation, member removal).'),
  store('chat_turns', 'delete', 'household_id = ?', null, 'Deleted with its thread. Content and voice transcript are sealed; audio is kept only under VOICE_AUDIO_RETAIN.'),
  store('chat_turn_feedback', 'delete', 'household_id = ?', null, 'Deleted with its turn (ON DELETE CASCADE), so with its thread on household erasure, document erasure, consent revocation and member removal. A value and closed reasons only; never free text. Also deleted for the whole household on analytics consent revocation (#391).'),
  store('chat_nps_prompts', 'delete', 'household_id = ?', null, 'Deleted by household erasure and with the adult. A counter, two timestamps and a closed outcome; the NPS score itself is never stored here (it goes only to the consent-gated analytics outbox). Also deleted for the whole household on analytics consent revocation (#391).'),
  store('retrieval_traces', 'delete', 'household_id = ?', null, 'Deleted with its thread. Ids and a retrieval mode only.'),
  store('provider_calls', 'delete', 'household_id = ?', null, 'Deleted by household erasure. Counts, a payload digest, usage, cost and an opaque turn id (no foreign key; may outlive its chat turn until household erasure); never a prompt or a response.'),
  store('policy_slot_payments', 'tombstone', 'household_id = ?', null, 'Kept after household erasure as a pseudonymous transaction record: the adult link is cleared, erased_at is set and retain_until is computed by trigger from database-stamped times (migration 093; an order that captured money, even a mismatched one, is kept for the financial year plus 8 years); deleted by the retention sweep once retain_until has passed. Razorpay order and payment ids, the amount and status only; no card, UPI, bank or contact detail. FOR LEGAL REVIEW: retention period. Tamper protection comes from database triggers that an owner or superuser can disable: it holds only once the API connects as the S1 runtime role (docs/reference/runbooks/db-roles.md); the prod probe of 2026-12-11 found a superuser, so until that cutover it is not in force (live blocker).'),
  store('payment_events', 'redact_only', 'household_id = ?', null, 'Kept after household erasure; there is nothing to redact (ids, amounts, currency, enums and a body hash only; never the raw body and no e-mail, phone, VPA or card field) and a trigger makes the table append-only (migration 093). Deleted by the retention sweep with its order once retain_until has passed; rows with no household (a signed event for an unknown order) are purged by age after 30 days. Consent revocation does not erase them. FOR LEGAL REVIEW: retention of transaction records after erasure. Tamper protection comes from database triggers that an owner or superuser can disable: it holds only once the API connects as the S1 runtime role (docs/reference/runbooks/db-roles.md); the prod probe of 2026-12-11 found a superuser, so until that cutover it is not in force (live blocker).'),
  store('analytics_outbox', 'delete', 'household_id = ?', null, 'Deleted by household erasure. Allowlisted event names, closed-vocabulary properties and a salted hash only; unsent rows are also dropped when analytics consent ends.'),
  store('analytics_erasure_requests', 'global', null, null, 'Keyed hash only, no household link; a deletion request to the analytics provider; purged 30 days after it is requested or given up.'),
  store('erasure_restore_outbox', 'ledger', null, null, 'Keyed hashes of erased household, case, member, document and consent grant ids, kind, reason code and time; no household link so it survives the erasure; deleted by the host shipper once copied to the off-database ledger.'),
  store('catalogue_reviews', 'delete', 'household_id = ?', null, 'Deleted.'),
  store('catalogue_reviewer_grants', 'delete', 'household_id = ?', null, 'Deleted.'),
  // Policies and evidence
  store('policies', 'scrub_prune', 'household_id = ?', 'policies', 'Insurer, number, dates cleared; deleted unless a fact or parameter record names the policy.'),
  store('policy_members', 'delete', 'policy_id IN (SELECT id FROM policies WHERE household_id = ?)', null, 'Deleted.'),
  store('evidence_facts', 'redact_only', 'household_id = ?', 'facts', 'Append-only. Value, locator and source redacted; key, state and ids stay.'),
  store('fact_conflicts', 'delete', 'left_fact_id IN (SELECT id FROM evidence_facts WHERE household_id = ?)', null, 'Deleted.'),
  store('coverage_parameter_records', 'scrub_prune', 'household_id = ?', null, 'Identity is immutable; deleted unless an append-only observation names the record.'),
  store('coverage_parameter_acquisitions', 'delete', 'parameter_record_id IN (SELECT id FROM coverage_parameter_records WHERE household_id = ?)', null, 'Deleted.'),
  store('coverage_parameter_resolutions', 'delete', 'parameter_record_id IN (SELECT id FROM coverage_parameter_records WHERE household_id = ?)', null, 'Deleted (resolved values are derived data).'),
  store('coverage_parameter_observations', 'redact_only', 'parameter_record_id IN (SELECT id FROM coverage_parameter_records WHERE household_id = ?)', null, 'Append-only. Value redacted; ids and digests stay.'),
  store('coverage_parameter_registry_pins', 'redact_only', 'workflow_run_id IN (SELECT id FROM workflow_runs WHERE case_id IN (SELECT id FROM service_cases WHERE household_id = ?))', null, 'Immutable. Holds a run id and a registry version only.'),
  store('policy_structuring_runs', 'redact_only', 'household_id = ?', null, 'Append-only. Stamped erased; ids and counts stay.'),
  store('policy_structuring_jobs', 'redact_only', 'household_id = ?', null, 'Append-only. Stamped erased; ids and status stay.'),
  store('proposed_parameters', 'redact_only', 'household_id = ?', null, 'Append-only. Label and value cleared.'),
  // User-stated data
  store('profile_answers', 'delete', 'household_id = ?', 'profileAnswers', 'Deleted.'),
  store('person_records', 'delete', 'household_id = ?', 'userData', 'Deleted by household and member erasure, and when the consent that gated the record type is withdrawn. Payloads are sealed.'),
  // Holdings and memory (migrations 048-052). Erased by src/backend/repositories/memory-erasure.js.
  store('policy_holdings', 'delete', 'household_id = ?', null, 'Deleted by the document erasure trigger, by household erasure and when the document consent is withdrawn. Ids, closed enums and one nullable flag only (kind, kind source, claim primary; migration 085).'),
  store('holding_documents', 'delete', 'household_id = ?', null, 'Deleted with its holding or document (cascade and the document erasure trigger), by document and household erasure. Ids and a closed enum only.'),
  store('policy_digests', 'delete', 'household_id = ?', null, 'Deleted with its holding (cascade), on household erasure, on document withdrawal and on revocation of the chat or the document_processing grant it used (done in memory-erasure.js). Digest text and line index are sealed; the rest is ids, hashes and counts (migration 074).'),
  store('fss_handoffs', 'delete', 'household_id = ?', null, 'Deleted with its holding (cascade), so with the document, the document consent and the household. Ids, closed enums, a counter and times only (migration 068).'),
  store('holding_fss_links', 'delete', 'household_id = ?', null, 'Deleted with its holding (cascade), so with the document, the document consent and the household. Ids and closed enums only (migration 068).'),
  store('household_memory_facts', 'delete', 'household_id = ?', null, 'Deleted with its holding, document, member, on consent revocation and household erasure. Values are sealed.'),
  store('memory_conflicts', 'delete', 'household_id = ?', null, 'Deleted with its holding or facts, on consent revocation and household erasure. Ids and closed enums only.'),
  store('member_declarations', 'delete', 'household_id = ?', null, 'Deleted with its member, on consent revocation and household erasure. The label is sealed.'),
  store('insurer_replies', 'delete', 'household_id = ?', null, 'Deleted on consent revocation (profile_intake), with its holding (cascade and memory-erasure.js), on member removal (member_ids), on owner delete and on household erasure. The question copy and masked reply text are sealed (migration 083).'),
  store('holding_members', 'delete', 'household_id = ?', null, 'Deleted with its holding or document (cascade), on consent revocation, member removal and household erasure (memory-erasure.js). The printed name, listed conditions and insured-since are sealed (migration 076).'),
  store('premium_payments', 'delete', 'household_id = ?', null, 'Deleted with its holding, on consent revocation and household erasure. Amount and agent name and code are sealed.'),
  store('premium_dues', 'delete', 'household_id = ?', null, 'Deleted with its holding, on consent revocation and household erasure. Amount is sealed.'),
  store('device_permissions', 'delete', 'household_id = ?', 'userData', 'Deleted.'),
  store('household_places', 'delete', 'household_id = ?', 'userData', 'Deleted.'),
  store('adult_preferences', 'delete', 'household_id = ?', 'userData', 'Deleted.'),
  store('onboarding_progress', 'delete', 'household_id = ?', 'userData', 'Deleted.'),
  store('tool_scenarios', 'delete', 'household_id = ?', 'userData', 'Deleted.'),
  // Telemetry, idempotency, ledger and audit
  store('household_changes', 'delete', 'household_id = ?', null, 'Sync change log (migration 046): ids, revisions and operations only, no values. Deleted on household erasure, after the data erasures that log their own deletes.'),
  store('household_sync_state', 'delete', 'household_id = ?', null, 'Sync cursor state (migration 046): counters and times only. Deleted on household erasure.'),
  store('job_queue', 'delete', 'household_id = ?', null, 'Identifiers only (kind, document and grant ids). Deleted on revocation, document erasure and household erasure; never blocks an erasure.'),
  store('app_events', 'delete', 'household_id = ?', null, 'Deleted by household, case and adult id.'),
  store('idempotency_keys', 'delete', 'household_id = ?', null, 'Reached by its household_id and case_id columns (migration 040; the response is sealed, so ids inside it cannot be searched), plus legacy needle and upload-scope queries for rows older than 038. Responses can carry document names and job content.'),
  store('retention_records', 'ledger', 'household_id = ?', null, 'The deletion ledger. Reason code and times only.'),
  store('audit_events', 'audit_retained', 'household_id = ?', 'audit', 'Append-only hash chain; codes and counts only.'),
  // Not household data
  store('insurers', 'global', null, null, 'Reference data shared by every household.'),
  store('integration_webhook_events', 'global', null, null, 'Provider events without a household key (operator data).'),
  store('model_budget_scopes', 'global', null, null, 'Process-wide spend counters.'),
  store('model_budget_reservations', 'global', null, null, 'Process-wide spend counters.'),
  store('rate_limit_buckets', 'global', null, null, 'Keyed request counters; the key is a keyed hash.'),
  store('evidence_claims', 'global', null, null, 'Short-lived question claims keyed by a hash; no household content, purged at expiry.'),
  store('reference_cache', 'global', null, null, 'Public insurer and product reference data fetched from the reference service; no household, case or consent link.'),
  store('reference_cache_leases', 'global', null, null, 'Expiring refresh lease keyed by reference key; random owner token only.'),
  store('reviewed_product_terms', 'global', null, null, 'Product-level reviewed insurer terms (migration 084); no household, case or consent link; retire = superseded_at.'),
  store('product_term_reads', 'global', null, null, 'Machine reads of public insurer wording (migration 096); no household, holding, member, case or consent link, nothing derives from a household, so no erasure path; retire = superseded_at.'),
  store('network_hospitals', 'global', null, null, 'Public hospital directory synced from the reference service (migration 055); no household, case or consent link.'),
  store('schema_migrations', 'global', null, null, 'Migration ledger.'),
  store('coverage_parameter_registry_versions', 'global', null, null, 'Registry reference data.'),
  store('coverage_parameter_observation_rules', 'global', null, null, 'Rule reference data.'),
  store('curated_source_archives', 'global', null, null, 'Public insurer wording collected by operators; no household link.'),
  store('curated_product_submissions', 'global', null, null, 'Operator-curated public product data; names the curator adult only.'),
  store('curated_action_nonces', 'global', null, null, 'Operator signed-action nonces.'),
  store('source_curator_grants', 'global', null, null, 'Operator role grants; names the curator adult only.'),
]);

export const STORE_BY_TABLE = Object.freeze(Object.fromEntries(DATA_STORES.map(item => [item.table, item])));

// Export sections that are deliberately not in the export, with the reason. FOR LEGAL REVIEW.
export const EXPORT_EXCLUSIONS = Object.freeze([
  { section: 'document_bytes', reason: 'No route serves document bytes; the original files stay with the person who uploaded them.' },
  { section: 'ocr_text_and_clauses', reason: 'Text read from documents is never returned by any route; counts are included.' },
  { section: 'model_prompts_and_outputs', reason: 'Stored only as erased or unverified derived data; counts are included.' },
  { section: 'other_adults_private_data', reason: 'Places, preferences, scenarios and answers of another adult are exported to that adult only.' },
  { section: 'credentials', reason: 'Session tokens and sign-in identity hashes are never exported.' },
]);

// Retention periods are configuration with documented placeholders (docs/reference/architecture/data-lifecycle.md). A null period
// means "not scheduled": the sweep reports nothing and deletes nothing for it. FOR LEGAL REVIEW.
export const RETENTION_RULES = Object.freeze([
  { key: 'closedCaseDays', env: 'RETENTION_CLOSED_CASE_DAYS', placeholder: 365, appliesTo: 'cases that are closed or revoked', action: 'erase the case' },
  { key: 'inactiveHouseholdDays', env: 'RETENTION_INACTIVE_HOUSEHOLD_DAYS', placeholder: 730, appliesTo: 'households with no activity', action: 'erase the household' },
  { key: 'expiredSessionDays', env: 'RETENTION_EXPIRED_SESSION_DAYS', placeholder: 30, appliesTo: 'expired or revoked API sessions', action: 'delete the session' },
  { key: 'deletedDocumentTombstoneDays', env: 'RETENTION_DELETED_DOCUMENT_DAYS', placeholder: 0, appliesTo: 'document tombstones whose bytes are gone', action: 'delete the tombstone when nothing refers to it' },
  { key: 'erasureLedgerDays', env: 'RETENTION_ERASURE_LEDGER_DAYS', placeholder: 1825, appliesTo: 'deletion ledger rows', action: 'reported only (never deleted by the sweep)' },
]);

// Consent revocation reasons (S3 review): a code from this fixed set, never free text. The reason lands in the revocation row
// and in an audit payload that can never be erased, so a person's own words must not reach either. Anything else is stored as
// 'other'. Wording shown to people for these codes is FOR LEGAL REVIEW.
export const REVOCATION_REASONS = Object.freeze([
  'user_request', 'no_longer_needed', 'privacy_concern', 'other', 'household_erasure', 'data_subject_request', 'retention_expired',
]);

export function normalizeRevocationReason(reason) {
  if (reason === null || reason === undefined) return null;
  return REVOCATION_REASONS.includes(reason) ? reason : 'other';
}
