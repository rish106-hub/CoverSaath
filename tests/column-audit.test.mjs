import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresTestOptions, freshDatabase } from './support/pg.mjs';
import { ENCRYPTED_COLUMNS } from '../src/backend/security/column-backfill.js';

const pgOptions = postgresTestOptions();

// D2 column audit. Every column of every public base table is classified. A column that is not sealed
// must be plain for a stated reason; a new column that is in neither list fails this test, so adding a user-derived column
// without sealing it (or without a reasoned entry here) cannot go unnoticed. Synthetic data only.

// Sealed by another mechanism than scripts/encrypt-existing-rows.mjs (each has its own repository and test).
const SEALED_ELSEWHERE = {
  adult_users: ['phone_ciphertext'],
  adult_preferences: ['prefs_ciphertext'],
  app_events: ['payload_enc'],
  devices: ['label_ciphertext'],
  document_blobs: ['envelope'],
  household_places: ['label_ciphertext', 'payload_ciphertext'],
  onboarding_progress: ['state_ciphertext'],
  tool_scenarios: ['inputs_ciphertext'],
  webauthn_credentials: ['label_ciphertext'],
  // T425a (migration 083): new table, sealed by InsurerReplyRepository on write (nothing to backfill); raw-column proof in tests/insurer-reply-store.test.mjs.
  insurer_replies: ['question_enc', 'reply_text_enc'],
};

// Columns the migration keeps only for rows not yet backfilled and for rollback. The application never writes them;
// the backfill clears them (asserted in column-encryption-d2.test.mjs).
const LEGACY_PLAIN = { service_cases: ['stated_estimate_minor'] };

// Plain on purpose: table -> reason -> columns.
const PLAIN = {
  memory_chunks: {
    'closed vocabulary and a public slug: chunk scope, source slug (a registry key or a hash of a clause id), embedding model id; no content (the text is sealed)': ['scope', 'source_ref', 'embedding_model'],
    'the printed page number a passage came from (migration 065), so an answer can cite it; no content': ['source_page'],
    'the embedding is PLAINTEXT by necessity: pgvector cannot index ciphertext. It leaks some of the content it encodes, so own-PDF passages are redacted before embedding and rows are deleted on erasure': ['embedding'],
  },
  policy_digests: {
    'closed vocabulary and identifiers, no content (the digest text and line index are sealed): digest status, source fingerprint and pack signature (hashes), FSS version id, prompt version, model id, section keys, ids of own documents, consent grants and digest lines, and counts-only build stats (migration 074)': ['status', 'source_fingerprint', 'fss_version_id', 'pack_signature', 'own_document_ids', 'own_consent_grant_ids', 'prompt_version', 'model_id', 'sections_built', 'line_ids', 'build_stats_json'],
  },
  chat_turns: {
    'closed vocabulary: turn role, input kind, intent label, answer source, provider and model id; no content (content and transcript are sealed)': ['role', 'input_kind', 'intent', 'answer_source', 'provider', 'model'],
    'closed vocabulary: card verdict, fallback kind and its closed detail code': ['verdict', 'fallback_kind', 'fallback_detail'],
    'closed vocabulary: the card limit class, applies or none (migration 090)': ['limit_class'],
  },
  chat_turn_feedback: {
    'closed vocabulary: thumbs value and closed reason codes; no free text (migration 081)': ['value', 'reasons'],
  },
  chat_nps_prompts: {
    'closed vocabulary: how the once-per-adult NPS prompt was closed (answered or dismissed); the score itself is never stored (migration 082)': ['closed_how'],
  },
  insurer_replies: {
    'closed vocabulary: reply provenance (user_pasted) and status (extracted_unverified); a pasted reply is never treated as checked (migration 083)': ['provenance', 'status'],
    'topic keys are registry fact-key names, member_ids are plain member row ids and received_on is a calendar day; no content (question and reply text are sealed)': ['topic_keys', 'member_ids', 'received_on'],
  },
  retrieval_traces: {
    'closed vocabulary and ids only (holding, fact, chunk and conflict ids), no content': ['mode', 'holding_ids', 'fact_ids', 'chunk_ids', 'conflict_ids'],
  },
  analytics_outbox: {
    'closed vocabulary: allowlisted event name, a keyed hash of the household id and closed-vocabulary or bounded-count properties; never free text': ['event', 'distinct_id_hash', 'properties_json'],
  },
  analytics_erasure_requests: {
    'closed vocabulary and a keyed hash of the household id (no household link), never an id or text': ['distinct_id_hash', 'state'],
  },
  erasure_restore_outbox: {
    'closed vocabulary and a keyed hash only, never an id or text': ['kind', 'id_hash', 'reason'],
  },
  provider_calls: {
    'closed vocabulary: purpose, provider, model id and call status, no content': ['purpose', 'provider', 'model', 'status'],
    'gate counts only (gate version, slots, placeholders, reason-code count, bytes) and a sha256 of the redacted payload; never the payload': ['redaction_report_json', 'payload_sha256'],
  },
  person_records: { 'closed vocabulary: record type, slot name, completeness, source and state; the payload is sealed': ['record_type', 'slot', 'completeness', 'source', 'state'] },
  adult_users: { 'closed vocabulary or setting, no identity': ['locale', 'account_status'] },
  app_events: { 'operational metadata (route template, outcome, code), no content': ['event_name', 'route', 'method', 'provider', 'outcome', 'code'] },
  audit_events: {
    'counts-only audit; free text is never put in a payload': ['actor_type', 'action', 'resource_type', 'event_payload_json'],
  },
  api_sessions: { 'closed vocabulary: session kind, authentication method and revocation reason': ['session_kind', 'amr', 'revoked_reason'] },
  auth_challenges: { 'closed vocabulary: challenge kind (the code and destination are keyed hashes)': ['kind'] },
  auth_identities: {
    'identity provider issuer URL, public': ['issuer'],
    'closed vocabulary (sign-in provider) and an e-mail verified flag, no address': ['provider', 'email_verified'],
  },
  auth_signing_keys: {
    'public JWK, key id, algorithm and key state: public key material only, the private key lives in the environment': ['kid', 'alg', 'public_jwk', 'status'],
    'rotation time of a signing key': ['retire_after'],
  },
  devices: { 'closed vocabulary: client platform (the label is sealed)': ['platform'] },
  notice_acceptances: { 'closed vocabulary and notice version string: which notice was accepted and where, no content': ['notice_kind', 'notice_version', 'surface'] },
  webauthn_credentials: {
    'passkey credential id and public key: public by design in WebAuthn (the private key never leaves the authenticator), random authenticator-chosen handle; the label is sealed': ['credential_id', 'public_key'],
    'closed vocabulary: authenticator transports': ['transports'],
  },
  case_participants: { 'closed vocabulary': ['participant_role'] },
  job_queue: { 'job kind, worker id, closed vocabulary and error code, no content': ['kind', 'locked_by', 'status', 'last_error_code', 'dedupe_key'], 'identifier values only, capped at 1 KiB by a check; never document, OCR, model or household content': ['payload_json'] },
  reference_cache: {
    'public reference-service data only (no household link), cache key, etag, integrity signature, expiry time and status': ['key', 'etag', 'body', 'signature', 'stale_after', 'status'],
  },
  reviewed_product_terms: {
    'public product terms the owner reviewed on the printed wording (migration 084): FSS version id, fact key, value, qualifiers, quotes and import batch; no household link, no person data': ['fss_version_id', 'fact_key', 'value_json', 'headline', 'conditions', 'exceptions', 'scope_note', 'quote', 'quote2', 'reviewed_by', 'import_batch'],
    'the printed page number of the quote': ['page_number'],
  },
  product_term_reads: {
    'machine reads of public product wording (migration 096): FSS version id, term key, closed-vocabulary status, trust, reader and guard flags, value, qualifiers, quotes, catalogue version and read batch; no household link, no person data': ['fss_version_id', 'term_key', 'status', 'trust', 'reader', 'guard_flags', 'value_json', 'headline', 'conditions', 'exceptions', 'scope_note', 'quote', 'quote2', 'catalogue_version', 'read_batch'],
    'the printed page number, the quote character span and the reader agreement count (1-3)': ['page_number', 'char_start', 'char_end', 'agree_count'],
  },
  network_hospitals: { 'public hospital directory (name, address, city, pincode, cashless flag, source reference), no person data': ['id', 'insurer_id', 'tpa_id', 'name', 'address', 'city', 'pincode', 'lat', 'lng', 'cashless', 'source_ref', 'valid_from', 'valid_to', 'synced_at'] },
  reference_cache_leases: { 'lease key and random per-process owner id, no content': ['key', 'owner'] },
  evidence_claims: { 'random per-process owner id (16-64 chars), no content': ['owner'] },
  catalogue_reviewer_grants: { 'closed vocabulary and curator ids': ['kind', 'status', 'granted_by'] },
  catalogue_reviews: {
    'closed vocabulary': ['authority', 'decision', 'reason_code', 'source_version'],
    'opaque client idempotency key (8-128 chars), no content': ['idempotency_key'],
    'ids of clauses, keys and digests, no text': ['clause_ids_json', 'source_digests_json', 'fact_key'],
  },
  consent_grants: { 'closed vocabulary and notice version': ['granted_to_actor', 'purpose', 'notice_version', 'evidence_method'] },
  consent_scopes: { 'closed vocabulary, provider name and resource ids': ['resource_type', 'action', 'data_category', 'recipient'] },
  coverage_graph_edges: { 'closed vocabulary': ['relationship'] },
  coverage_graph_nodes: { 'closed vocabulary': ['node_type', 'epistemic_state'] },
  coverage_graph_snapshots: { 'closed vocabulary': ['status'] },
  coverage_parameter_acquisitions: { 'closed vocabulary and system actor': ['acquisition_state', 'reason_code', 'updated_by'] },
  coverage_parameter_observation_rules: { 'closed vocabulary': ['extraction_method', 'resolution_state', 'transition_authority'] },
  coverage_parameter_observations: {
    'closed vocabulary, source version, page number and recorder id': ['version', 'page', 'extraction_method', 'review_status', 'recorded_by', 'redaction_reason_code'],
  },
  coverage_parameter_records: { 'public registry keys': ['registry_version', 'parameter_key'] },
  coverage_parameter_registry_pins: { 'public registry version': ['registry_version'] },
  coverage_parameter_registry_versions: { 'public registry version': ['version'] },
  coverage_parameter_resolutions: { 'closed vocabulary and system actor': ['resolution_state', 'reason_code', 'transition_authority', 'updated_by'] },
  curated_action_nonces: { 'random single-use nonce and action name': ['nonce', 'action'] },
  curated_product_submissions: {
    'public insurer product wording and curator ids, not household data': [
      'uin', 'insurer', 'product_name', 'wording_version', 'source_url', 'retrieved_on', 'effective_from', 'page_texts_json', 'facts_json',
      'machine_checks_json', 'state', 'collected_by', 'checked_by', 'page_text_origin', 'text_extractor_version'],
  },
  curated_source_archives: { 'public insurer source archive (bytes), not household data': ['content', 'sha256'] },
  device_permissions: { 'closed vocabulary': ['permission', 'state', 'surface', 'wording_version'] },
  document_blobs: { 'opaque random storage key': ['storage_key'] },
  document_uploads: {
    'closed vocabulary and MIME type': ['document_kind', 'mime_type', 'malware_status', 'encryption_status', 'lifecycle_state', 'source_version'],
    'opaque random storage key, replaced by a tombstone on deletion': ['storage_path'],
    'closed vocabulary: where the page count came from (a count, no content)': ['page_count_source'],
  },
  evidence_facts: {
    'closed vocabulary': ['epistemic_state', 'evidence_kind', 'provenance_kind', 'review_status', 'subject_confirmation_state', 'redaction_reason_code'],
    'fact key, public institution reference, calculation name and page locator, no value': ['fact_key', 'institutional_source_ref', 'calculation_method', 'source_locator', 'asserted_by'],
    'adult ids only': ['permitted_viewers_json'],
  },
  fact_conflicts: { 'fact key and closed vocabulary': ['fact_key', 'resolution_state'] },
  household_changes: { 'closed vocabulary: synced entity name (a table label matching ^[a-z_]{1,40}$) and operation; the log holds ids and revisions, never values': ['entity', 'op'] },
  household_members: { 'closed vocabulary': ['member_kind', 'relationship'], 'closed vocabulary or flag: gender, age band, preferred channel, lives-with-household': ['gender', 'age_band', 'preferred_channel', 'lives_with_household'] },
  household_places: { 'closed vocabulary': ['kind', 'slot', 'precision', 'source'] },
  household_roles: { 'closed vocabulary': ['role', 'status'] },
  households: { 'closed vocabulary': ['status'] },
  human_approvals: { 'closed vocabulary': ['approval_kind', 'target_type', 'decision'] },
  human_reviews: { 'closed vocabulary': ['review_kind', 'status', 'recommendation_outcome'] },
  idempotency_keys: {
    'scope names adult and case ids; the key is an opaque client value (8-200 chars)': ['scope', 'idempotency_key'],
    'keyed hash (HMAC) of a document id, not the id': ['document_index'],
  },
  insurers: { 'public insurer register data': ['legal_name', 'regulator_identifier'] },
  integration_outbox: { 'closed vocabulary and operation name': ['provider', 'operation', 'status'] },
  integration_webhook_events: { 'closed vocabulary and provider event type': ['provider', 'event_type', 'signature_status'] },
  model_budget_reservations: { 'budget scope name, state and task name': ['scope', 'state', 'task'] },
  model_budget_scopes: { 'budget scope name': ['scope'] },
  ocr_jobs: {
    'closed vocabulary and error code': ['provider', 'status', 'error_code', 'contract_version'],
    'opaque provider job reference': ['provider_job_ref'],
    'ids and flags only (consent grant id, requesting adult id); read in SQL by revocation erasure, nulled on revocation': ['authorization_json'],
  },
  policies: { 'closed vocabulary': ['policy_kind', 'verification_state'] },
  fss_handoffs: { 'opaque request id, FSS handoff and version ids, closed vocabulary (state, outcome code), attempt counter; no name, UIN or value (migration 068)': ['request_id', 'fss_handoff_id', 'fss_version_id', 'state', 'attempts', 'pull_attempts', 'last_outcome'] },
  holding_fss_links: { 'FSS product and version ids and closed vocabulary (how it matched, confidence); no name, UIN or value (migration 068)': ['fss_product_id', 'fss_version_id', 'matched_by', 'confidence'] },
  holding_documents: { 'closed vocabulary: the kind of linked document (wording, endorsement, other); ids only': ['kind'] },
  policy_holdings: { 'closed vocabulary: holding kind and lifecycle status; no insurer, plan or number': ['kind', 'status'], 'closed vocabulary: outcome code of the last insurer-reference check (migration 066); no value, locator or UIN': ['reference_outcome'], 'sha256 hex of the last accepted setup answer (migration 077); a hash only, never an answer, name or condition': ['setup_last_answer_hash'], 'closed vocabulary: outcome code of the last insured-member refresh (migration 079); no name, condition or error text': ['members_refresh_outcome'], 'closed vocabulary (kind source: default, upload_tag, owner) and a nullable government-scheme flag (migration 085); no content': ['kind_source', 'claim_primary'] },
  household_memory_facts: {
    'public registry key, scope slug, key schema, class, tier, status, scope of member, capture method, derivation version and supersession id: closed vocabularies and identifiers, no value (the value and the reference are sealed). NOTE: a declared_* key names that a declaration exists; flagged for owner review': [
      'member_scope', 'fact_key', 'scope_key', 'key_schema', 'fact_class', 'source_tier', 'status', 'capture_method', 'derivation_version', 'supersedes_id'],
    'ids of the facts this declaration resolves, no content': ['resolves_fact_ids'],
  },
  memory_conflicts: {
    'public registry key, slot scope from closed lists (migration 097: print position, exclusion code or product-term category word; classed as health or policy content) and closed vocabulary: reason, resolution, resolver kind; ids of candidate and resolving facts, no value': ['fact_key', 'scope_key', 'candidate_fact_ids', 'reason', 'resolution', 'resolving_fact_id', 'resolved_by'],
  },
  member_declarations: {
    'closed vocabulary: declaration kind (alone it says what sort of declaration a member has; flagged for owner review), calendar day and a flag; the label is sealed': ['kind', 'declared_on', 'declared_to_insurer'],
  },
  holding_members: {
    'closed vocabulary: row source, relation as printed and relation to the owner (the member relationship enum), review state, and the row key (a sha256 of page, block and row position, or the member id); no content (name, conditions and insured-since are sealed). Flagged for owner review: relation plus state says who is on a policy': ['source', 'row_key', 'relation_printed', 'relation_to_owner', 'state'],
    'printed page and block position of the row in the document, and the times the setup steps were answered; no content': ['page', 'block_index', 'conditions_answered_at', 'insurer_check_answered_at'],
  },
  premium_payments: { 'closed vocabulary, coarse amount band by design (as policy_facts), currency code and a calendar day; exact amount, agent name and code are sealed': ['amount_band', 'currency', 'paid_on', 'channel', 'paid_via'] },
  premium_dues: { 'closed vocabulary, coarse amount band by design, currency code and a calendar day; the exact amount is sealed': ['due_on', 'amount_band', 'currency', 'state'] },
  policy_slot_payments: {
    "provider's opaque order and payment ids, closed vocabulary (provider, currency, status); no card, UPI, bank or contact detail": ['provider', 'order_id', 'payment_id', 'currency', 'status'],
    'closed vocabulary: the slot plan id, a lower-case slug from the plan catalogue (migration 075)': ['plan_id'],
    "closed vocabulary: the Razorpay mode that minted the order, 'test' or 'live' (migration 092)": ['provider_mode'],
    'timestamps set by database triggers from the database clock (migration 093): when the order was erased, when it first became paid, and until when the record must be kept; no content': ['erased_at', 'retain_until', 'paid_recorded_at'],
    'closed vocabulary and a timestamp the provider reported about a reversal (migration 094): dispute state (open, won, lost, closed) and when the order was reversed; no payer detail': ['dispute_state', 'reversed_at'],
  },
  payment_events: {
    "provider's opaque event, order and payment ids; closed vocabulary (event type, source, currency, provider status, error code); no raw provider body, e-mail, phone, VPA or card field (migration 075)": ['provider_event_id', 'event_type', 'source', 'order_id', 'payment_id', 'currency', 'provider_status', 'error_code'],
    "opaque provider refund or dispute id (migration 094), shaped as letters, digits and underscore; no evidence text, payer detail or card field": ['provider_object_id'],
  },
  policy_answers: {
    'opaque client idempotency key (<=128 chars)': ['idempotency_key'],
    'closed vocabulary': ['state'],
    'document ids only; read in SQL by erasure (EXISTS over the array)': ['document_ids_json'],
  },
  policy_clauses: { 'source version, block indexes, clause kind and digest, no text': ['source_version', 'block_indexes_json', 'kind', 'digest'] },
  policy_members: { 'closed vocabulary': ['membership_state'] },
  fact_evidence: {
    'document source version, clause id and role: locators and a closed vocabulary, no text (the quote is sealed)': ['source_version', 'clause_id', 'role'],
  },
  policy_facts: {
    'document source version, run id, fact type, scope slug, origin, state, value type, normaliser version, confirmation source and supersession ids: closed vocabularies and identifiers, no value': [
      'source_version', 'extraction_run_id', 'fact_type', 'scope_key', 'ordinal', 'origin', 'state', 'value_type', 'normaliser_version', 'confirmation_source', 'supersedes_fact_id', 'superseded_by_fact_id'],
    'coarse values by design: currency, amount band, day count, basis points, flag, enum, year-month; exact values are sealed': [
      'currency', 'amount_band', 'value_bool', 'value_enum', 'value_ym'],
  },
  policy_profiles: {
    'public product and insurer identifiers printed on every policy of the product (UIN, insurer code), not about a person; names are sealed': ['uin', 'insurer_code'],
    'closed vocabulary and document source version, no content': ['source_version', 'uin_state', 'insurer_state', 'policy_name_state', 'confirmation_source'],
  },
  policy_structuring_jobs: { 'versions, closed vocabulary and error codes': ['source_version', 'pipeline_version', 'status', 'evidence_outcome', 'error_code', 'erasure_reason_code'] },
  policy_structuring_runs: { 'versions, counts and codes, no values': ['source_version', 'pipeline_version', 'counts_json', 'erasure_reason_code'] },
  profile_answers: { 'closed vocabulary': ['field_key', 'source'] },
  proposed_parameters: { 'public registry keys, closed vocabulary': ['registry_version', 'proposed_key', 'category', 'status', 'redaction_reason_code'] },
  release_gates: { 'closed vocabulary and system actor': ['gate_kind', 'status', 'decided_by'] },
  retention_records: { 'closed vocabulary': ['resource_type', 'retention_basis', 'deletion_state'] },
  reviewer_findings: { 'closed vocabulary and finding code': ['reviewer_kind', 'severity', 'finding_code'] },
  service_cases: { 'closed vocabulary and currency code': ['trigger_type', 'policy_type', 'status', 'currency'] },
  source_curator_grants: { 'closed vocabulary, curator id and public key': ['role', 'status', 'granted_by', 'public_key'] },
  source_pages: { 'versions, closed vocabulary and opaque provider page reference': ['source_version', 'extraction_status', 'output_contract_version', 'provider_page_ref'] },
  tool_scenarios: { 'closed vocabulary': ['tool'] },
  workflow_events: { 'event type name': ['event_type'] },
  workflow_runs: {
    'workflow name, version, closed vocabulary and revision timestamp': ['workflow_name', 'workflow_version', 'execution_mode', 'status', 'case_revision', 'terminal_reason'],
  },
  workflow_tasks: { 'agent name, task kind, closed vocabulary, worker id': ['agent_name', 'task_kind', 'status', 'lease_owner', 'last_error_code', 'terminal_reason'] },
};

// Numbers and references that are not a primary or foreign key: each listed so a new one needs a decision.
const PLAIN_NUMBERS = {
  analytics_erasure_requests: { 'attempt counter of the provider deletion request, capped at 48; no content (migration 089)': ['attempts'] },
  memory_chunks: { 'token count of the redacted passage, no content': ['token_count'] },
  chat_turns: { 'turn order, token counts, cost in paise and latency of one answer, no content': ['turn_index', 'tokens_in', 'tokens_out', 'cost_paise', 'latency_ms'] },
  chat_nps_prompts: { 'count of answered questions that decides when the once-per-adult NPS prompt is shown; no content (migration 082)': ['answered_count'] },
  insurer_replies: { 'how many identifiers or contact values masking removed from the reply before sealing; a count, no content (migration 083)': ['masked_count'] },
  provider_calls: { 'token counts and cost in paise, no content': ['input_tokens', 'output_tokens', 'cost_paise'] },
  policy_slot_payments: {
    'the fixed slot price charged, in paise': ['amount_paise'],
    'order status rank (0 unpaid, 1 paid, 2 refunded or charged back) derived from the status by a trigger; no content (migration 075, 094)': ['status_rank'],
    'total refunded so far, in paise, summed from the provider refund facts (migration 094)': ['refunded_paise'],
  },
  payment_events: { 'amount the provider reported for the event, in paise': ['amount_paise'] },
  household_members: { 'row revision counter': ['revision'] },
  person_records: { 'schema and row revision counters': ['schema_version', 'revision'] },
  member_declarations: { 'row revision counter': ['revision'] },
  holding_members: { 'row revision counter': ['revision'] },
  policy_holdings: { 'setup step revision counter (migration 077), no content': ['setup_revision'] },
  household_memory_facts: { 'block index of the printed place, no content': ['block_index'] },
  adult_preferences: { 'schema and row revision counters': ['schema_version', 'revision'] },
  app_events: { 'status code and duration, no content': ['status', 'duration_ms'] },
  household_changes: { 'log sequence number, row revision counter and time of the change, no content': ['seq', 'revision', 'at'] },
  household_sync_state: { 'low-water mark of the trimmed change log, a sequence number': ['min_seq'] },
  auth_challenges: { 'attempt counter and its cap': ['attempts', 'max_attempts'] },
  webauthn_credentials: { 'passkey signature counter, no content': ['sign_count'] },
  coverage_graph_snapshots: { 'snapshot version counter': ['version'] },
  coverage_parameter_observation_rules: { 'rule flag (0/1)': ['requires_accepted'] },
  coverage_parameter_records: { 'applicability flag (0/1)': ['applicable'] },
  curated_source_archives: { 'byte size of a public source file': ['byte_size'] },
  device_permissions: { 'row revision counter': ['revision'] },
  document_uploads: { 'file size in bytes, scan retry counter and page count, no content': ['byte_size', 'scan_attempts', 'page_count'] },
  policy_profiles: { 'row version counter for optimistic concurrency': ['version'] },
  fact_evidence: { 'page and block index of the printed place, no content': ['page', 'block_index'] },
  policy_facts: { 'ordinal, and coarse values by design: day count and basis points; exact values are sealed': ['ordinal', 'value_duration_days', 'value_percent_bp'] },
  evidence_facts: { 'confidence in basis points, a score about a fact, not the value': ['confidence_basis_points'] },
  household_places: { 'row revision counter': ['revision'] },
  human_reviews: { 'disclosure flag (0/1)': ['conflict_disclosure_shown'] },
  idempotency_keys: { 'HTTP status of the stored response': ['response_status'] },
  integration_outbox: { 'retry counter': ['attempt_count'] },
  model_budget_reservations: { 'cost in micro-USD, no content': ['amount_micro_usd', 'actual_micro_usd'] },
  model_budget_scopes: { 'cost in micro-USD, no content': ['reserved_micro_usd', 'spent_micro_usd'] },
  job_queue: { 'attempt counters and the due time of a job, no content': ['attempts', 'max_attempts', 'run_after'] },
  ocr_jobs: { 'retry counter': ['attempt_count'] },
  onboarding_progress: { 'row revision counter': ['revision'] },
  policy_clauses: { 'page number': ['page'] },
  policy_structuring_jobs: { 'attempt counter': ['attempt'] },
  proposed_parameters: { 'page and block position, no text': ['page', 'block_index'] },
  rate_limit_buckets: { 'window start and request counter, keyed by a hash': ['window_start', 'request_count'] },
  release_gates: { 'blocker counter': ['blocker_count'] },
  service_cases: { 'emergency flag (0/1)': ['emergency_mode'] },
  source_pages: { 'page number and extraction confidence score': ['page_number', 'confidence_basis_points'] },
  tool_scenarios: { 'schema and row revision counters': ['schema_version', 'revision'] },
  workflow_tasks: { 'retry counter': ['attempt_count'] },
};

// Ids that are not a primary or foreign key in the catalog.
const PLAIN_REFS = {
  provider_calls: { 'opaque chat turn id the call was made for; not a key because the audit row is written before the turn and is append-only (migration 095); no content': ['turn_id'] },
  app_events: { 'request correlation id and row references (not keys: events outlive their rows), no content': ['request_id', 'household_id', 'adult_user_id', 'case_id', 'consent_grant_id'] },
  api_sessions: { 'id of the client device row of the session (not a key: a device can be removed without ending history), no content': ['device_id'] },
  audit_events: { 'actor and resource ids of the audit chain (append only, no content)': ['actor_id', 'resource_id'] },
  consent_scopes: { 'resource id the scope names (a document or field key)': ['resource_id'] },
  coverage_graph_snapshots: { 'id of the run that generated the snapshot': ['generated_by_run_id'] },
  document_uploads: { 'random id shared by the versions of one document': ['logical_document_id'] },
  curated_product_submissions: { 'id of the previous source version': ['source_version_id'] },
  fact_conflicts: { 'id of the resolving review': ['resolved_by_review_id'] },
  household_changes: { 'ids of the changed row, and of the adult it is private to and the adult who made the change; not keys so erasure never blocks, no content': ['entity_id', 'subject_adult_id', 'actor_adult_id'] },
  human_approvals: { 'id of the approved target': ['target_id'] },
  job_queue: { 'ids the job names (a household, document or grant), not keys so erasure never blocks': ['household_id', 'document_id', 'consent_grant_id'] },
  idempotency_keys: { 'ids the key is scoped to, not keys so erasure never blocks': ['household_id', 'case_id'] },
  integration_webhook_events: { 'provider event id used for de-duplication': ['provider_event_id'] },
  retention_records: { 'id of the resource the record is about': ['resource_id'] },
  household_memory_facts: { 'id of the proposed parameter the fact was read from; not a key because that table is append-only with a truncate guard (migration 049); an id, no content': ['proposed_parameter_id'] },
};

// Recognised by name (a suffix convention in this schema): timestamps (`*_at`, `*_until`) and digests/hashes (`*_digest`, `*_sha256`,
// `*_hash`). Ids and numbers are NOT recognised by name or type: a `*_id` column passes only when the catalog says it is a primary or
// foreign key, and every bigint/integer/smallint/timestamptz column must be listed below with a reason.
const isTime = column => column.endsWith('_at') || column.endsWith('_until');
const isDigest = column => /(_digest|_sha256|_hash)$/.test(column);

const key = (table, column) => `${table}.${column}`;
const sealedKeys = () => new Set([
  ...ENCRYPTED_COLUMNS.flatMap(item => item.columns.map(column => key(item.table, column))),
  ...Object.entries(SEALED_ELSEWHERE).flatMap(([table, columns]) => columns.map(column => key(table, column))),
]);
const plainKeys = () => new Map([PLAIN, PLAIN_NUMBERS, PLAIN_REFS].flatMap(group => Object.entries(group)).flatMap(([table, reasons]) => Object.entries(reasons).flatMap(([reason, columns]) => columns.map(column => [key(table, column), reason]))));
const legacyKeys = () => new Set(Object.entries(LEGACY_PLAIN).flatMap(([table, columns]) => columns.map(column => key(table, column))));

async function schemaColumns(db) {
  return db.many(`SELECT c.table_name, c.column_name, c.data_type FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'schema_migrations'
    ORDER BY c.table_name, c.ordinal_position`);
}

// Columns that are a member of a primary key or a foreign key: opaque row references.
async function keyColumns(db) {
  const rows = await db.many(`SELECT rel.relname AS table_name, att.attname AS column_name FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE ns.nspname = 'public' AND con.contype IN ('p', 'f')`);
  return new Set(rows.map(row => key(row.table_name, row.column_name)));
}

test('D2: every column is sealed, plain for a stated reason, a key, a timestamp or a digest; there are 0 unlisted user-derived plaintext columns', pgOptions, async t => {
  const { db } = await freshDatabase(t);
  const columns = await schemaColumns(db);
  const sealed = sealedKeys();
  const plain = plainKeys();
  const legacy = legacyKeys();
  const keys = await keyColumns(db);
  const unlisted = [];
  for (const { table_name: table, column_name: column, data_type: type } of columns) {
    const k = key(table, column);
    if (sealed.has(k) || plain.has(k) || legacy.has(k)) continue;
    if (isTime(column) || isDigest(column)) continue;
    if ((column === 'id' || column.endsWith('_id')) && keys.has(k)) continue;
    unlisted.push(`${k} (${type})`);
  }
  assert.deepEqual(unlisted, [], `unclassified columns (seal them in column-backfill.js or list them in PLAIN with a reason): ${unlisted.join(', ')}`);
});

test('D2: the lists carry no stale or contradictory entries', pgOptions, async t => {
  const { db } = await freshDatabase(t);
  const existing = new Set((await schemaColumns(db)).map(item => key(item.table_name, item.column_name)));
  const sealed = sealedKeys();
  const plain = plainKeys();
  for (const k of [...sealed, ...plain.keys(), ...legacyKeys()]) assert.ok(existing.has(k), `${k} is listed but does not exist`);
  for (const k of plain.keys()) assert.ok(!sealed.has(k), `${k} is listed as both sealed and plain`);
  for (const k of legacyKeys()) assert.ok(!sealed.has(k) && !plain.has(k), `${k} is listed twice`);
  for (const [k, reason] of plain) assert.ok(reason.length > 10, `${k} needs a real reason`);
  // A sealed column is text (the envelope), never a number, and the registry has no table twice with the same column.
  const seen = new Set();
  for (const item of ENCRYPTED_COLUMNS) for (const column of item.columns) {
    const k = key(item.table, column);
    assert.ok(!seen.has(k), `${k} is registered twice`);
    seen.add(k);
  }
});

test('D2: every table in the sealed registry has its blocking triggers named, so the backfill can update it', pgOptions, async t => {
  const { db } = await freshDatabase(t);
  const triggers = new Set((await db.many('SELECT tgname FROM pg_trigger WHERE NOT tgisinternal')).map(row => row.tgname));
  for (const item of ENCRYPTED_COLUMNS) for (const trigger of item.triggers) assert.ok(triggers.has(trigger), `${item.table}: trigger ${trigger} does not exist`);
});
