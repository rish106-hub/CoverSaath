// Purpose registry: every stored column, which purpose it serves, and what the notice, legal basis, retention and consenter are.
// DPDP Act 2023 s5 (notice), s6 (consent), s8 (storage limitation) and s9 (children) mapped for engineering.
//
// FOR LEGAL REVIEW: legal bases, retention classes and the guardian rules below are PLACEHOLDERS, not legal advice and not
// final. No retention period is decided. Deterministic code, not this file, decides consent; this file only
// describes the data so that a notice can be shown and a drift test can fail when a column appears without a purpose.
//
// Shape: DATA_REGISTRY[table] = { purpose, consenter?, retentionClass?, personal: { category: [columns] }, system: [columns] }.
// `personal` lists columns a person typed, uploaded or that are derived from what they did; `system` lists keys, timestamps,
// enums, counters and workflow bookkeeping. tests/data-purposes.test.mjs compares both lists with the migrated schema
// (information_schema), so adding a column without classifying it, or classifying one that does not exist, fails the build.
// No personal data lives in this file.
import { NOTICES, NOTICE_SET_VERSION, NOTICE_LEGAL_REVIEW_STATUS, NOTICE_LANGUAGE } from './notices/index.js';

export const PERSONAL_DATA_CATEGORIES = Object.freeze({
  identity: 'Names a person typed or a document holds.',
  contact: 'Email address or phone number.',
  demographic: 'Date of birth and similar facts about a person.',
  relationship: 'Role or relationship between people in a household.',
  location: 'Addresses, saved places and current location.',
  profile_answer: 'Answers the person gave to profile questions.',
  preference: 'Settings, permission choices and set-up progress.',
  financial: 'Amounts the person entered or estimated.',
  insurance_policy: 'Policy number (masked), dates and cover details.',
  health_or_policy_content: 'Text, facts and clauses read from policy or health documents, and sealed document bytes.',
  free_text: 'Filenames, questions, notes and reasons typed by a person, reviewer or a provider error message.',
  derived_content: 'JSON payloads and stored results made from the above.',
  derived_digest: 'Fingerprints (hashes) of the above content.',
  derived_identifier: 'Keyed fingerprints of contact or identity values.',
  credential_hash: 'Fingerprints of sign-in tokens.',
  behavioural: 'Activity records and fingerprints of a network address.',
});

// Placeholder retention classes. FOR LEGAL REVIEW. `period` stays pending until the owner records.
export const RETENTION_CLASSES = Object.freeze({
  until_consent_ends: { description: 'Erased when the permission is withdrawn or expires, or after the household closes.', period: 'pending_owner_decision' },
  account_lifetime: { description: 'Kept while the household exists, then erased after it closes.', period: 'pending_owner_decision' },
  operational_short: { description: 'Short technical window, removed automatically.', period: 'pending_owner_decision' },
  audit_record: { description: 'Content-free record kept for the period counsel sets.', period: 'pending_owner_decision' },
  reference_no_personal: { description: 'Holds no personal data.', period: 'not_applicable' },
});

export const CONSENTERS = Object.freeze({
  self: 'The person the data is about.',
  self_or_guardian: 'The person, or a parent or lawful guardian when the person is a child or cannot decide (DPDP s9). Verifiable guardian consent is NOT built yet.',
  not_applicable: 'No personal data, or a record that no permission governs.',
});

const placeholderBasis = candidate => Object.freeze({ status: 'pending_legal_review', candidate });

export const PURPOSES = Object.freeze({
  account_access: { noticeId: 'notice_account_access', legalBasis: placeholderBasis('contract_or_legitimate_use'), retentionClass: 'account_lifetime', consenter: 'self' },
  profile_intake: { noticeId: 'notice_profile_intake', legalBasis: placeholderBasis('consent'), retentionClass: 'account_lifetime', consenter: 'self_or_guardian' },
  affordability_planning: { noticeId: 'notice_affordability_planning', legalBasis: placeholderBasis('consent'), retentionClass: 'account_lifetime', consenter: 'self_or_guardian' },
  device_and_location: { noticeId: 'notice_device_and_location', legalBasis: placeholderBasis('consent'), retentionClass: 'account_lifetime', consenter: 'self_or_guardian' },
  document_processing: { noticeId: 'notice_document_processing', legalBasis: placeholderBasis('consent'), retentionClass: 'until_consent_ends', consenter: 'self_or_guardian' },
  coverage_reconstruction: { noticeId: 'notice_coverage_reconstruction', legalBasis: placeholderBasis('consent'), retentionClass: 'until_consent_ends', consenter: 'self_or_guardian' },
  ai_assisted_analysis: { noticeId: 'notice_ai_assisted_analysis', legalBasis: placeholderBasis('consent'), retentionClass: 'until_consent_ends', consenter: 'self_or_guardian' },
  human_review: { noticeId: 'notice_human_review', legalBasis: placeholderBasis('consent'), retentionClass: 'until_consent_ends', consenter: 'self_or_guardian' },
  // Product analytics (migration 057): server-side, allowlisted events sent to PostHog only with this consent. FOR LEGAL REVIEW.
  analytics: { noticeId: 'notice_analytics', legalBasis: placeholderBasis('consent'), retentionClass: 'until_consent_ends', consenter: 'self' },
  consent_and_audit_record: { noticeId: 'notice_consent_and_audit_record', legalBasis: placeholderBasis('legal_obligation_or_legitimate_use'), retentionClass: 'audit_record', consenter: 'self_or_guardian' },
  service_operations: { noticeId: 'notice_service_operations', legalBasis: placeholderBasis('legitimate_use'), retentionClass: 'operational_short', consenter: 'self' },
  // No personal data: catalogue, registry and migration bookkeeping. Needs no notice.
  reference_data: { noticeId: null, legalBasis: placeholderBasis('not_applicable'), retentionClass: 'reference_no_personal', consenter: 'not_applicable' },
});

const entry = (purpose, personal, system, extra = {}) => Object.freeze({ purpose, personal: Object.freeze(personal), system: Object.freeze(system), ...extra });

export const DATA_REGISTRY = Object.freeze({
  // ---- account_access ----
  adult_users: entry('account_access',
    { identity: ['display_name'], contact: ['contact_email', 'contact_phone', 'phone_ciphertext'], derived_identifier: ['phone_hash', 'contact_email_hash'], preference: ['locale'] },
    ['id', 'account_status', 'created_at', 'updated_at']),
  auth_identities: entry('account_access',
    { derived_identifier: ['subject_sha256'] },
    ['id', 'adult_user_id', 'issuer', 'created_at', 'last_used_at', 'revoked_at', 'provider', 'linked_via_session_id', 'email_verified']),
  api_sessions: entry('account_access',
    { credential_hash: ['token_sha256'], behavioural: ['user_agent_hash', 'ip_prefix_hash'] },
    ['id', 'adult_user_id', 'issued_at', 'expires_at', 'revoked_at', 'last_seen_at', 'created_at', 'session_kind', 'household_id', 'device_id', 'auth_identity_id', 'amr', 'absolute_expires_at', 'revoked_reason']),
  // Migration 045. Refresh tokens and one-time codes are keyed HMACs; device and passkey labels are sealed.
  auth_refresh_tokens: entry('account_access',
    { credential_hash: ['token_hash'] },
    ['id', 'session_id', 'parent_id', 'issued_at', 'expires_at', 'used_at']),
  auth_challenges: entry('account_access',
    { credential_hash: ['code_hash', 'nonce_hash'], derived_identifier: ['destination_hash'], behavioural: ['ip_prefix_hash'] },
    ['id', 'kind', 'attempts', 'max_attempts', 'created_at', 'expires_at', 'consumed_at']),
  auth_signing_keys: entry('account_access', {},
    ['kid', 'alg', 'public_jwk', 'status', 'created_at', 'activated_at', 'retire_after', 'revoked_at']),
  webauthn_credentials: entry('account_access',
    { derived_identifier: ['credential_id'], credential_hash: ['public_key'], free_text: ['label_ciphertext'] },
    ['id', 'adult_user_id', 'sign_count', 'transports', 'created_at', 'last_used_at', 'revoked_at']),
  devices: entry('account_access',
    { free_text: ['label_ciphertext'] },
    ['id', 'adult_user_id', 'platform', 'first_seen_at', 'last_seen_at', 'revoked_at']),
  households: entry('account_access',
    { identity: ['display_name'] },
    ['id', 'status', 'created_at', 'updated_at']),
  household_roles: entry('account_access',
    { relationship: ['role'] },
    ['id', 'household_id', 'adult_user_id', 'status', 'starts_at', 'ends_at', 'created_at']),

  // ---- profile_intake ----
  household_members: entry('profile_intake',
    { identity: ['display_name', 'aliases'], demographic: ['date_of_birth', 'gender', 'age_band'], relationship: ['relationship', 'relationship_label', 'member_kind', 'lives_with_household', 'dependent_on_member_id', 'guardian_member_id'],
      contact: ['mobile_ciphertext', 'email_ciphertext', 'preferred_channel'], derived_identifier: ['mobile_hash'] },
    ['id', 'household_id', 'adult_user_id', 'created_at', 'updated_at', 'revision', 'deleted_at']),
  // Long-tail person records: one sealed payload per record; the type, slot and state columns are closed enums.
  person_records: entry('profile_intake',
    { health_or_policy_content: ['payload_ciphertext'] },
    ['id', 'household_id', 'subject_member_id', 'record_type', 'slot', 'schema_version', 'completeness', 'source', 'state', 'revision', 'created_at', 'updated_at', 'deleted_at']),
  // Declarations a member made to an insurer or on a proposal form (migration 051): the label is sealed health data.
  member_declarations: entry('profile_intake',
    { health_or_policy_content: ['label_enc'], demographic: ['declared_on'] },
    ['id', 'household_id', 'member_id', 'holding_id', 'kind', 'declared_to_insurer', 'document_id', 'consent_grant_id', 'declared_by_adult_id', 'revision', 'created_at', 'updated_at']),
  // Replies from an insurer that an owner pastes beside a Depends answer (migration 083): the question copy and the masked reply text are
  // sealed. The row is the person's own addition under their profile_intake grant; it never changes a verdict. FOR LEGAL REVIEW.
  insurer_replies: entry('profile_intake',
    { health_or_policy_content: ['question_enc', 'reply_text_enc', 'received_on'] },
    ['id', 'household_id', 'holding_id', 'source_turn_id', 'member_ids', 'topic_keys', 'provenance', 'status', 'masked_count', 'consent_grant_id', 'created_by_adult_id', 'created_at']),
  // Who is insured under a holding and the conditions its schedule lists for them (migration 076): the printed name, listed conditions,
  // insured-since and the age band (migration 086, a coarse band, never a date of birth) are sealed. FOR LEGAL REVIEW: family members' names and conditions, children included.
  // Two purposes: rows read from a document rest on the document_processing (reading) grant and the store re-checks it on write; owner-added
  // rows rest on profile_intake. The table entry names profile_intake (the owner-facing purpose); the column registry lists both.
  holding_members: entry('profile_intake',
    { identity: ['printed_name_enc'], health_or_policy_content: ['listed_conditions_enc'], demographic: ['insured_since_enc', 'age_band_enc'] },
    ['id', 'household_id', 'holding_id', 'source', 'document_id', 'consent_grant_id', 'row_key', 'relation_printed', 'page', 'block_index', 'member_id', 'relation_to_owner', 'state', 'conditions_answered_at', 'insurer_check_answered_at', 'revision', 'created_at', 'updated_at']),
  // Premiums paid and due (migration 052): exact amounts, agent name and agent code are sealed; the band, dates and enums are plain.
  premium_payments: entry('profile_intake',
    { financial: ['amount_enc', 'amount_band', 'currency', 'paid_on'], identity: ['agent_name_enc', 'agent_code_enc'] },
    ['id', 'household_id', 'holding_id', 'channel', 'paid_via', 'payer_member_id', 'receipt_document_id', 'consent_grant_id', 'created_at']),
  premium_dues: entry('profile_intake',
    { financial: ['amount_enc', 'amount_band', 'currency', 'due_on'] },
    ['id', 'household_id', 'holding_id', 'state', 'paid_payment_id', 'consent_grant_id', 'created_at', 'updated_at']),
  profile_answers: entry('profile_intake',
    { profile_answer: ['value_ciphertext'] },
    ['id', 'household_id', 'case_id', 'adult_user_id', 'field_key', 'source', 'created_at', 'updated_at']),
  adult_preferences: entry('profile_intake', { preference: ['prefs_ciphertext'] },
    ['adult_user_id', 'household_id', 'schema_version', 'revision', 'updated_at'], { consenter: 'self' }),
  onboarding_progress: entry('profile_intake', { preference: ['state_ciphertext'] },
    ['adult_user_id', 'household_id', 'completed_at', 'revision', 'updated_at'], { consenter: 'self' }),

  // ---- affordability_planning ----
  tool_scenarios: entry('affordability_planning',
    { financial: ['inputs_ciphertext'] },
    ['id', 'household_id', 'adult_user_id', 'tool', 'schema_version', 'revision', 'updated_at']),

  // ---- device_and_location ----
  device_permissions: entry('device_and_location',
    { preference: ['state'] },
    ['id', 'household_id', 'adult_user_id', 'permission', 'surface', 'wording_version', 'decided_at', 'updated_at', 'revision'], { consenter: 'self' }),
  household_places: entry('device_and_location',
    { location: ['label_ciphertext', 'payload_ciphertext'] },
    ['id', 'household_id', 'adult_user_id', 'member_id', 'kind', 'slot', 'precision', 'source', 'captured_at', 'expires_at', 'revision']),

  // ---- document_processing ----
  document_uploads: entry('document_processing',
    { free_text: ['original_filename'], derived_digest: ['content_sha256'] },
    ['id', 'household_id', 'case_id', 'uploaded_by_adult_id', 'consent_grant_id', 'document_kind', 'storage_path', 'mime_type', 'byte_size', 'malware_status', 'encryption_status', 'lifecycle_state', 'uploaded_at', 'deleted_at', 'logical_document_id', 'source_version', 'scan_attempts', 'next_scan_at', 'page_count', 'page_count_source']),
  document_blobs: entry('document_processing',
    { health_or_policy_content: ['envelope'] },
    ['document_id', 'storage_key', 'household_id', 'created_at']),
  ocr_jobs: entry('document_processing',
    { health_or_policy_content: ['result_json'], derived_digest: ['result_digest'], free_text: ['error_message'] },
    ['id', 'document_upload_id', 'provider', 'provider_job_ref', 'status', 'attempt_count', 'error_code', 'requested_at', 'started_at', 'completed_at', 'contract_version', 'authorization_json', 'updated_at']),
  source_pages: entry('document_processing',
    { health_or_policy_content: ['extracted_text', 'blocks_json', 'provenance_json'], derived_digest: ['page_sha256', 'text_sha256'] },
    ['id', 'document_upload_id', 'ocr_job_id', 'page_number', 'source_version', 'extraction_status', 'confidence_basis_points', 'created_at', 'output_contract_version', 'provider_page_ref', 'blocks_upgrade_job_id']),

  // ---- coverage_reconstruction ----
  policies: entry('coverage_reconstruction',
    { insurance_policy: ['policy_number_masked', 'starts_on', 'ends_on'] },
    ['id', 'household_id', 'insurer_id', 'policy_kind', 'policy_version', 'source_document_id', 'verification_state', 'created_at', 'updated_at']),
  policy_members: entry('coverage_reconstruction',
    { insurance_policy: ['member_reference_masked'] },
    ['policy_id', 'household_member_id', 'membership_state', 'source_page_id', 'created_at']),
  service_cases: entry('coverage_reconstruction',
    { financial: ['stated_estimate_minor', 'stated_estimate_ciphertext'] },
    ['id', 'household_id', 'subject_member_id', 'opened_by_adult_id', 'trigger_type', 'policy_type', 'status', 'emergency_mode', 'currency', 'created_at', 'updated_at', 'closed_at']),
  case_participants: entry('coverage_reconstruction', {},
    ['case_id', 'adult_user_id', 'participant_role', 'consent_grant_id', 'created_at']),
  evidence_facts: entry('coverage_reconstruction',
    { health_or_policy_content: ['value_json', 'source_locator', 'institutional_source_ref'] },
    ['id', 'household_id', 'case_id', 'policy_id', 'subject_member_id', 'fact_key', 'epistemic_state', 'evidence_kind', 'provenance_kind', 'source_page_id', 'statement_adult_id', 'calculation_method', 'asserted_by', 'effective_at', 'observed_at', 'retrieved_at', 'confidence_basis_points', 'review_status', 'subject_confirmation_state', 'permitted_viewers_json', 'expires_at', 'supersedes_fact_id', 'created_at', 'redacted_at', 'redaction_reason_code']),
  fact_conflicts: entry('coverage_reconstruction', {},
    ['id', 'fact_key', 'left_fact_id', 'right_fact_id', 'resolution_state', 'resolved_by_review_id', 'created_at', 'resolved_at']),
  // Holdings and memory (migrations 048-050). A holding is a thin link of ids and closed enums.
  // setup_revision (counter) and setup_last_answer_hash (HMAC under the data key of the last setup answer, never a value; cleared when a member is erased) belong to the setup steps (migration 077).
  // reference_outcome (closed code) and reference_checked_at (timestamp) record the last insurer-terms check (migration 066).
  // members_refreshed_at (timestamp) and members_refresh_outcome (closed code) record the last insured-member refresh (migration 079).
  // kind_source (closed code: default, upload_tag, owner) and claim_primary (nullable flag, government scheme only) feed the claim-route engine (migration 085); no content.
  policy_holdings: entry('document_processing', {},
    ['id', 'household_id', 'policy_id', 'document_id', 'policy_profile_id', 'kind', 'status', 'reference_outcome', 'reference_checked_at', 'setup_revision', 'setup_last_answer_hash', 'members_refreshed_at', 'members_refresh_outcome', 'kind_source', 'claim_primary', 'created_at', 'updated_at']),
  // Documents linked to a holding (migration 065): ids and a closed enum only.
  holding_documents: entry('document_processing', {},
    ['id', 'household_id', 'holding_id', 'document_id', 'kind', 'created_at']),
  // FSS handoff (migration 068): ids, closed enums, a counter and timestamps only.
  fss_handoffs: entry('document_processing', {},
    ['id', 'household_id', 'holding_id', 'request_id', 'fss_handoff_id', 'fss_version_id', 'state', 'attempts', 'pull_attempts', 'last_outcome', 'created_at', 'updated_at', 'decided_at']),
  holding_fss_links: entry('document_processing', {},
    ['holding_id', 'household_id', 'fss_product_id', 'fss_version_id', 'matched_by', 'confidence', 'matched_at']),
  household_memory_facts: entry('coverage_reconstruction',
    { health_or_policy_content: ['value_enc', 'reference_ref_enc'] },
    ['id', 'household_id', 'holding_id', 'policy_id', 'subject_member_id', 'member_scope', 'fact_key', 'scope_key', 'key_schema', 'fact_class', 'source_tier', 'status',
      'consent_grant_id', 'source_document_id', 'source_page_id', 'block_index', 'policy_fact_id', 'parameter_record_id', 'proposed_parameter_id', 'policy_clause_id',
      'declared_by_adult_id', 'capture_method', 'resolves_fact_ids', 'derivation_version', 'supersedes_id', 'superseded_at', 'created_at']),
  // scope_key (migration 097) is a product-term word or bonus year, classed like policy_facts.scope_key. FOR LEGAL REVIEW: the classification.
  memory_conflicts: entry('coverage_reconstruction', { health_or_policy_content: ['scope_key'] },
    ['id', 'household_id', 'holding_id', 'fact_key', 'candidate_fact_ids', 'reason', 'resolution', 'resolving_fact_id', 'resolved_by', 'resolved_by_adult_id', 'resolved_at', 'created_at']),
  policy_clauses: entry('coverage_reconstruction',
    { health_or_policy_content: ['title', 'text'], derived_digest: ['digest'] },
    ['id', 'household_id', 'case_id', 'document_id', 'source_version', 'page', 'block_indexes_json', 'kind', 'created_at']),
  policy_profiles: entry('document_processing',
    { health_or_policy_content: ['policy_name_enc', 'insurer_name_enc'] },
    ['id', 'household_id', 'uin', 'insurer_code', 'case_id', 'document_id', 'source_version', 'uin_state', 'insurer_state', 'policy_name_state', 'confirmation_source', 'confirmed_at', 'confirmed_by_adult_id', 'version', 'created_at', 'updated_at']),
  policy_facts: entry('document_processing',
    { health_or_policy_content: ['value_enc', 'raw_text_enc', 'scope_key', 'currency', 'amount_band', 'value_duration_days', 'value_percent_bp', 'value_bool', 'value_enum', 'value_ym'] },
    ['id', 'household_id', 'case_id', 'document_id', 'source_version', 'extraction_run_id', 'fact_type', 'ordinal', 'origin', 'state', 'value_type', 'normaliser_version', 'confirmation_source', 'confirmed_at', 'confirmed_by_adult_id', 'supersedes_fact_id', 'superseded_by_fact_id', 'created_at']),
  fact_evidence: entry('document_processing',
    { health_or_policy_content: ['quote_enc'], derived_digest: ['source_digest'] },
    ['id', 'fact_id', 'household_id', 'case_id', 'document_id', 'source_version', 'page', 'block_index', 'clause_id', 'role', 'created_at']),
  coverage_graph_snapshots: entry('coverage_reconstruction',
    { derived_content: ['graph_json'] },
    ['id', 'household_id', 'case_id', 'version', 'status', 'generated_by_run_id', 'created_at']),
  coverage_graph_nodes: entry('coverage_reconstruction',
    { health_or_policy_content: ['label'] },
    ['id', 'snapshot_id', 'node_type', 'entity_ref', 'epistemic_state', 'source_fact_id', 'created_at']),
  coverage_graph_edges: entry('coverage_reconstruction', {},
    ['id', 'snapshot_id', 'from_node_id', 'to_node_id', 'relationship', 'source_fact_id', 'created_at']),
  coverage_parameter_records: entry('coverage_reconstruction', {},
    ['id', 'workflow_run_id', 'registry_version', 'parameter_key', 'household_id', 'case_id', 'subject_id', 'policy_id', 'applicable', 'created_at', 'updated_at']),
  coverage_parameter_observations: entry('coverage_reconstruction',
    { health_or_policy_content: ['value_json'], derived_digest: ['source_digest'] },
    ['id', 'parameter_record_id', 'source_id', 'document_id', 'version', 'page', 'extraction_method', 'review_status', 'observed_at', 'recorded_by', 'created_at', 'redacted_at', 'redaction_reason_code']),
  coverage_parameter_acquisitions: entry('coverage_reconstruction', {},
    ['parameter_record_id', 'acquisition_state', 'reason_code', 'requested_at', 'received_at', 'updated_by', 'updated_at']),
  coverage_parameter_resolutions: entry('coverage_reconstruction',
    { health_or_policy_content: ['resolved_value_json'] },
    ['parameter_record_id', 'resolution_state', 'resolved_observation_id', 'reason_code', 'transition_authority', 'updated_by', 'updated_at']),
  workflow_runs: entry('coverage_reconstruction',
    { health_or_policy_content: ['input_json'], derived_digest: ['input_digest'] },
    ['id', 'case_id', 'workflow_name', 'workflow_version', 'execution_mode', 'status', 'started_at', 'finished_at', 'created_at', 'case_revision', 'consent_grant_id', 'terminal_reason']),
  workflow_tasks: entry('coverage_reconstruction',
    { health_or_policy_content: ['input_json', 'output_json'], derived_digest: ['input_digest', 'output_digest'], free_text: ['last_error_message'] },
    ['id', 'workflow_run_id', 'parent_task_id', 'agent_name', 'task_kind', 'status', 'attempt_count', 'started_at', 'finished_at', 'created_at', 'lease_owner', 'lease_expires_at', 'retry_available_at', 'last_error_code', 'terminal_reason']),
  workflow_task_dependencies: entry('coverage_reconstruction', {},
    ['workflow_task_id', 'depends_on_task_id', 'created_at']),
  workflow_events: entry('coverage_reconstruction',
    { derived_content: ['event_payload_json'] },
    ['id', 'workflow_run_id', 'workflow_task_id', 'event_type', 'occurred_at']),
  integration_outbox: entry('coverage_reconstruction',
    { derived_content: ['payload_json'], derived_digest: ['payload_digest'], free_text: ['last_error'] },
    ['id', 'case_id', 'provider', 'operation', 'consent_grant_id', 'human_approval_id', 'release_gate_id', 'status', 'attempt_count', 'available_at', 'locked_at', 'created_at', 'updated_at']),
  integration_webhook_events: entry('coverage_reconstruction',
    { derived_content: ['payload_json'], free_text: ['processing_error'] },
    ['id', 'provider', 'provider_event_id', 'event_type', 'signature_status', 'received_at', 'processed_at']),

  // ---- ai_assisted_analysis ----
  policy_answers: entry('ai_assisted_analysis',
    { free_text: ['question'], health_or_policy_content: ['answer_json'], derived_digest: ['request_digest'] },
    ['id', 'household_id', 'case_id', 'requested_by_adult_id', 'idempotency_key', 'state', 'document_ids_json', 'created_at']),
  proposed_parameters: entry('ai_assisted_analysis',
    { health_or_policy_content: ['label', 'value_json'] },
    ['id', 'structuring_run_id', 'household_id', 'document_id', 'source_page_id', 'registry_version', 'proposed_key', 'category', 'page', 'block_index', 'status', 'created_at', 'redacted_at', 'redaction_reason_code']),
  policy_structuring_jobs: entry('ai_assisted_analysis', {},
    ['id', 'household_id', 'case_id', 'workflow_run_id', 'document_id', 'source_version', 'pipeline_version', 'status', 'evidence_outcome', 'error_code', 'attempt', 'consent_grant_id', 'started_at', 'updated_at', 'finished_at', 'structuring_run_id', 'erased_at', 'erasure_reason_code']),
  policy_structuring_runs: entry('ai_assisted_analysis', {},
    ['id', 'household_id', 'case_id', 'workflow_run_id', 'document_id', 'source_version', 'pipeline_version', 'counts_json', 'created_at', 'erased_at', 'erasure_reason_code']),

  // ---- human_review ----
  human_reviews: entry('human_review', {},
    ['id', 'case_id', 'workflow_run_id', 'reviewer_adult_id', 'review_kind', 'status', 'recommendation_outcome', 'conflict_disclosure_shown', 'started_at', 'completed_at', 'created_at']),
  human_approvals: entry('human_review',
    { derived_digest: ['approved_payload_digest'] },
    ['id', 'case_id', 'adult_user_id', 'consent_grant_id', 'approval_kind', 'target_type', 'target_id', 'decision', 'decided_at', 'created_at']),
  reviewer_findings: entry('human_review',
    { free_text: ['message', 'resolution_note'] },
    ['id', 'workflow_run_id', 'workflow_task_id', 'reviewer_kind', 'severity', 'finding_code', 'source_fact_id', 'resolved_at', 'created_at']),
  release_gates: entry('human_review', {},
    ['id', 'workflow_run_id', 'gate_kind', 'status', 'blocker_count', 'decided_by', 'decided_at', 'created_at']),
  catalogue_reviewer_grants: entry('human_review', {},
    ['id', 'household_id', 'adult_user_id', 'kind', 'status', 'granted_by', 'created_at', 'revoked_at', 'expires_at', 'case_id', 'granted_at']),
  catalogue_reviews: entry('human_review',
    { health_or_policy_content: ['fact_json'], derived_digest: ['request_digest', 'source_digests_json'] },
    ['id', 'household_id', 'case_id', 'grant_id', 'reviewer_adult_id', 'authority', 'decision', 'reason_code', 'idempotency_key', 'document_id', 'source_version', 'clause_ids_json', 'fact_key', 'created_at']),

  // ---- consent_and_audit_record ----
  consent_grants: entry('consent_and_audit_record', {},
    ['id', 'household_id', 'subject_adult_id', 'granted_to_actor', 'purpose', 'notice_version', 'evidence_method', 'granted_at', 'expires_at', 'revoked_at', 'created_at']),
  consent_scopes: entry('consent_and_audit_record', {},
    ['id', 'consent_grant_id', 'resource_type', 'resource_id', 'action', 'data_category', 'recipient', 'created_at']),
  consent_revocations: entry('consent_and_audit_record',
    { free_text: ['reason'] },
    ['id', 'consent_grant_id', 'revoked_by_adult_id', 'revoked_at', 'downstream_deletion_due_at', 'created_at']),
  notice_acceptances: entry('consent_and_audit_record', {},
    ['id', 'adult_user_id', 'notice_kind', 'notice_version', 'accepted_at', 'surface', 'withdrawn_at']),
  audit_events: entry('consent_and_audit_record',
    { derived_content: ['event_payload_json'] },
    ['id', 'household_id', 'case_id', 'actor_type', 'actor_id', 'action', 'resource_type', 'resource_id', 'previous_event_hash', 'event_hash', 'occurred_at']),
  retention_records: entry('consent_and_audit_record', {},
    ['id', 'household_id', 'resource_type', 'resource_id', 'retention_basis', 'retain_until', 'deletion_state', 'requested_by_adult_id', 'requested_at', 'deleted_at', 'verified_at', 'created_at', 'updated_at']),

  // ---- service_operations ----
  app_events: entry('service_operations',
    { behavioural: ['client_hash', 'payload_enc'] },
    ['id', 'occurred_at', 'expires_at', 'event_name', 'request_id', 'household_id', 'adult_user_id', 'case_id', 'consent_grant_id', 'route', 'method', 'status', 'duration_ms', 'provider', 'outcome', 'code', 'redacted_at']),
  job_queue: entry('service_operations',
    { derived_identifier: ['payload_json'] },
    ['id', 'kind', 'household_id', 'document_id', 'consent_grant_id', 'dedupe_key', 'status', 'attempts', 'max_attempts', 'run_after', 'locked_by', 'lease_expires_at', 'last_error_code', 'created_at', 'updated_at', 'finished_at']),
  rate_limit_buckets: entry('service_operations',
    { behavioural: ['key_hash'] },
    ['window_start', 'request_count']),
  idempotency_keys: entry('service_operations',
    { derived_content: ['response_json'], derived_digest: ['request_digest'], derived_identifier: ['document_index'] },
    ['scope', 'idempotency_key', 'response_status', 'locked_until', 'expires_at', 'created_at', 'household_id', 'case_id']),
  model_budget_reservations: entry('service_operations', {},
    ['id', 'scope', 'amount_micro_usd', 'state', 'actual_micro_usd', 'task', 'created_at', 'settled_at']),
  // Evidence-question leases (migration 032): hashed claim key, random owner token and timestamps; no household content.
  evidence_claims: entry('service_operations', {},
    ['claim_hash', 'owner', 'claimed_at', 'expires_at']),
  // Sync change log (migration 046): ids, revisions and operations only, no values. Trimmed by a maintenance job.
  household_changes: entry('service_operations', {},
    ['seq', 'household_id', 'entity', 'entity_id', 'op', 'revision', 'subject_adult_id', 'actor_adult_id', 'at']),
  household_sync_state: entry('service_operations', {},
    ['household_id', 'min_seq', 'updated_at']),
  // Memory chunks and chat v1 (migrations 053-054,). The text columns are sealed. The embedding is plaintext by necessity
  // (pgvector cannot index ciphertext) and leaks some of the content it encodes: own-PDF passages are redacted before embedding.
  memory_chunks: entry('coverage_reconstruction',
    { health_or_policy_content: ['chunk_text_enc', 'embedding'] },
    ['id', 'household_id', 'holding_id', 'scope', 'source_ref', 'content_sha256', 'embedding_model', 'token_count', 'source_document_id', 'source_page', 'consent_grant_id', 'created_at']),
  // Policy digests (migration 074): chat answer grounding derived from the household's own document plus public insurer wording. Text and line
  // index are sealed; every other column is an id, a hash, a closed-vocabulary label or a count.
  policy_digests: entry('coverage_reconstruction',
    { health_or_policy_content: ['digest_md_enc', 'line_index_enc'] },
    ['id', 'household_id', 'holding_id', 'status', 'source_fingerprint', 'fss_version_id', 'pack_signature', 'own_document_ids', 'own_consent_grant_ids', 'model_consent_grant_id', 'prompt_version', 'model_id', 'sections_built', 'line_ids', 'build_stats_json', 'built_at', 'updated_at']),
  chat_threads: entry('coverage_reconstruction', {},
    ['id', 'household_id', 'holding_id', 'created_by_adult_id', 'created_at', 'updated_at']),
  chat_turns: entry('coverage_reconstruction',
    { health_or_policy_content: ['content_enc', 'transcript_enc'] },
    ['id', 'household_id', 'thread_id', 'turn_index', 'role', 'input_kind', 'audio_document_id', 'consent_grant_id', 'intent', 'answer_source', 'provider', 'model', 'redacted_prompt_hash', 'tokens_in', 'tokens_out', 'cost_paise', 'latency_ms', 'created_at', 'verdict', 'fallback_kind', 'fallback_detail', 'limit_class']),
  // Thumbs feedback on an answer (migration 081, S5b): a closed value and closed reasons, never free text. Erased with its turn.
  // Registered under analytics (its notice lists the category) so the coverage_reconstruction notice is unchanged. FOR LEGAL REVIEW.
  chat_turn_feedback: entry('analytics', { derived_content: ['value', 'reasons'] },
    ['turn_id', 'household_id', 'adult_id', 'created_at', 'updated_at']),
  // Once-per-adult NPS prompt state (migration 082, S5c): a counter, two timestamps and a closed outcome. The 0-10 answer is never stored. FOR LEGAL REVIEW.
  chat_nps_prompts: entry('analytics', { derived_content: ['answered_count', 'shown_at', 'closed_at', 'closed_how'] },
    ['adult_id', 'household_id', 'created_at', 'updated_at']),
  retrieval_traces: entry('coverage_reconstruction', {},
    ['id', 'household_id', 'thread_id', 'turn_id', 'mode', 'holding_ids', 'fact_ids', 'chunk_ids', 'conflict_ids', 'created_at']),
  // Provider call audit (migration 056): counts, a sha256 of the redacted payload, usage and cost and an opaque turn id; never a prompt or a response.
  provider_calls: entry('service_operations', {},
    ['id', 'household_id', 'purpose', 'provider', 'model', 'redaction_report_json', 'payload_sha256', 'input_tokens', 'output_tokens', 'cost_paise', 'status', 'turn_id', 'created_at']),
  // Paid policy slots (migration 067): Razorpay order and payment ids and the amount charged for an extra policy. No payment instrument.
  policy_slot_payments: entry('account_access',
    { financial: ['amount_paise', 'currency', 'status', 'paid_at', 'status_rank', 'attempted_at', 'provider_mode', 'refunded_paise', 'dispute_state', 'reversed_at'], derived_identifier: ['order_id', 'payment_id'] },
    ['id', 'household_id', 'adult_id', 'provider', 'created_at', 'plan_id', 'superseded_at', 'updated_at', 'erased_at', 'retain_until', 'paid_recorded_at']),
  // Payment events (migration 075, refund and dispute facts 094): provider ids, amounts and closed vocabularies only. No raw body, no payer detail, no dispute evidence.
  payment_events: entry('account_access', { financial: ['amount_paise', 'currency', 'provider_status'], derived_identifier: ['order_id', 'payment_id', 'provider_event_id', 'body_sha256', 'provider_object_id'] }, ['id', 'household_id', 'order_row_id', 'event_type', 'source', 'error_code', 'received_at']),
  // Analytics outbox (migration 057): the event name, a keyed hash of the household and closed-vocabulary properties. No free text.
  analytics_outbox: entry('analytics',
    { derived_identifier: ['distinct_id_hash'], derived_content: ['properties_json'] },
    ['id', 'household_id', 'event', 'created_at', 'sent_at']),
  // Analytics erasure queue (migration 089): a keyed distinct-id hash and queue state. No household link, no event content.
  analytics_erasure_requests: entry('analytics', { derived_identifier: ['distinct_id_hash'] }, ['id', 'state', 'attempts', 'next_attempt_at', 'created_at', 'updated_at']),
  // Restore ledger outbox (migration 087): a keyed hash of an erased household id, a closed kind and reason, and a time. No household link.
  erasure_restore_outbox: entry('consent_and_audit_record', { derived_content: ['id_hash'] }, ['id', 'kind', 'reason', 'occurred_at']),
  model_budget_scopes: entry('service_operations', {},
    ['scope', 'reserved_micro_usd', 'spent_micro_usd', 'updated_at']),

  // ---- reference_data (no personal data) ----
  insurers: entry('reference_data', {}, ['id', 'legal_name', 'regulator_identifier', 'created_at']),
  schema_migrations: entry('reference_data', {}, ['version', 'checksum', 'applied_at']),
  coverage_parameter_registry_versions: entry('reference_data', {}, ['version', 'registered_at']),
  coverage_parameter_registry_pins: entry('reference_data', {}, ['workflow_run_id', 'registry_version', 'pinned_at', 'created_at']),
  coverage_parameter_observation_rules: entry('reference_data', {}, ['extraction_method', 'resolution_state', 'transition_authority', 'requires_accepted']),
  curated_product_submissions: entry('reference_data', {},
    ['id', 'uin', 'insurer', 'product_name', 'wording_version', 'source_url', 'source_version_id', 'content_sha256', 'retrieved_on', 'effective_from', 'page_texts_json', 'facts_json', 'machine_checks_json', 'state', 'collected_by', 'checked_by', 'checked_at', 'published_at', 'previous_id', 'last_revalidated_at', 'created_at', 'page_text_origin', 'text_extractor_version']),
  curated_source_archives: entry('reference_data', {}, ['sha256', 'byte_size', 'content', 'created_at']),
  curated_action_nonces: entry('reference_data', {}, ['nonce', 'grant_id', 'action', 'submission_id', 'signature_sha256', 'used_at']),
  source_curator_grants: entry('reference_data', {}, ['id', 'adult_user_id', 'role', 'status', 'granted_by', 'created_at', 'expires_at', 'revoked_at', 'public_key']),
  reference_cache: entry('reference_data', {}, ['key', 'etag', 'body', 'signature', 'fetched_at', 'stale_after', 'status']),
  reference_cache_leases: entry('reference_data', {}, ['key', 'owner', 'claimed_at', 'expires_at']),
  // Network hospitals (migration 055): the public hospital directory synced from the reference service; no household link.
  // Owner-reviewed public product terms (migration 084): global, no person data, so nothing is sealed. FOR LEGAL REVIEW.
  reviewed_product_terms: entry('reference_data', {}, ['id', 'fss_version_id', 'document_sha256', 'fact_key', 'value_json', 'headline', 'conditions', 'exceptions', 'scope_note', 'page_number', 'page_sha256', 'quote', 'quote2', 'review_hash', 'reviewed_by', 'reviewed_at', 'import_batch', 'superseded_at', 'created_at']),
  // Machine reads of public product wording (migration 096): global, no person data, nothing sealed. FOR LEGAL REVIEW.
  product_term_reads: entry('reference_data', {}, ['id', 'fss_version_id', 'document_sha256', 'term_key', 'status', 'trust', 'reader', 'agree_count', 'guard_flags', 'value_json', 'headline', 'conditions', 'exceptions', 'scope_note', 'page_number', 'page_sha256', 'quote', 'quote2', 'char_start', 'char_end', 'catalogue_version', 'read_hash', 'read_batch', 'superseded_at', 'created_at']),
  network_hospitals: entry('reference_data', {}, ['id', 'insurer_id', 'tpa_id', 'name', 'address', 'city', 'pincode', 'lat', 'lng', 'cashless', 'source_ref', 'valid_from', 'valid_to', 'synced_at']),
});

/** One row per stored column: { table, column, kind: 'personal'|'system', category, purpose, noticeId, legalBasis, retentionClass, consenter }. */
export function registryFields() {
  const rows = [];
  for (const [table, spec] of Object.entries(DATA_REGISTRY)) {
    const purpose = PURPOSES[spec.purpose];
    const base = {
      table, purpose: spec.purpose, noticeId: purpose.noticeId, legalBasis: purpose.legalBasis,
      retentionClass: spec.retentionClass ?? purpose.retentionClass, consenter: spec.consenter ?? purpose.consenter,
    };
    for (const [category, columns] of Object.entries(spec.personal)) {
      for (const column of columns) rows.push({ ...base, column, kind: 'personal', category });
    }
    for (const column of spec.system) rows.push({ ...base, column, kind: 'system', category: null });
  }
  return rows;
}

/** One notice by id in the same shape as the list, or null. */
export function noticeView(id) {
  return noticeSetView().notices.find(notice => notice.id === id) ?? null;
}

/** The public notice list: static text and the registry facts a reader needs. No household, adult or other stored data. */
export function noticeSetView() {
  const consenterByPurpose = id => PURPOSES[id].consenter;
  return {
    version: NOTICE_SET_VERSION,
    language: NOTICE_LANGUAGE,
    legalReview: NOTICE_LEGAL_REVIEW_STATUS,
    notices: NOTICES.map(notice => ({
      id: notice.id,
      version: notice.version,
      purposeId: notice.purposeId,
      title: notice.title,
      summary: notice.summary,
      items: notice.items.map(item => ({ data: item.data, use: item.use })),
      recipients: [...notice.recipients],
      retention: notice.retention,
      retentionClass: PURPOSES[notice.purposeId].retentionClass,
      withdrawal: notice.withdrawal,
      consentBy: consenterByPurpose(notice.purposeId),
      guardianNote: notice.guardianNote,
      legalReview: notice.legalReview,
    })),
  };
}
