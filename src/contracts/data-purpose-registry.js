// DPDP field-to-purpose registry (docs/reference/architecture/dpdp-purpose-registry.md). One frozen, testable table that ties a
// stored column, a model-payload slot or an event key to a purpose, a recipient, a retention rule and an erasure path.
//
// EVERYTHING LEGAL HERE IS A DRAFT FOR LEGAL REVIEW: the classification of personal, health and government-identifier
// data, the purposes, retention strings, children's data, cross-border processing and notice wording. Nothing here is
// counsel-approved and no code may present it as such. SYNTHETIC DATA ONLY: this file holds no values, only field names.
//
// A contract: no imports, no I/O. Runtime enforcement by purpose is out of scope for v1 (tests check the table).

export const DATA_PURPOSE_REGISTRY_VERSION = 'data-purpose/v1-draft';
export const LEGAL_REVIEW = 'required';

// Exactly the consent_grants.purpose CHECK list (migration 001); tests/data-purpose-registry.test.mjs compares them.
export const CONSENT_PURPOSES = Object.freeze([
  'profile_intake', 'document_processing', 'coverage_reconstruction', 'voice_intake',
  'institutional_clarification', 'human_review', 'purchase_review', 'payment', 'analytics',
]);

const GEMINI = 'google-gemini';
const ANTHROPIC = 'anthropic';
// Household chat and fact extraction (S6). The grant that opens this scope is built with chat v1; FOR LEGAL REVIEW.
// Chat-model providers in failover order (MODEL_ROUTES chat_answer, intent_classify and fact_extract; a drift test ties the two). Each one is its
// own recipient: a grant naming one provider never covers another, so a failover never sends to a provider the household did not consent to.
// deepseek and kimi are cross-border processors; FOR LEGAL REVIEW before they are enabled (MODEL_PROVIDERS).
export const CHAT_PROVIDERS = Object.freeze(['gemini', ANTHROPIC, 'openai', 'deepseek', 'kimi']);
const chatScope = recipient => Object.freeze({ resourceType: 'household', action: 'derive', dataCategory: 'insurance_question', recipient });
export const CHAT_PROVIDER_SCOPES = Object.freeze(Object.fromEntries(CHAT_PROVIDERS.map(provider => [provider, chatScope(provider)])));
/** The consent scope a chat-model call to `provider` needs. Throws for a provider that is not a chat recipient. */
export function chatScopeFor(provider) {
  const scope = CHAT_PROVIDER_SCOPES[provider];
  if (!scope) throw Object.assign(new TypeError('Unknown chat provider.'), { code: 'CHAT_PROVIDER_UNKNOWN' });
  return scope;
}
const CHAT_SCOPE = CHAT_PROVIDER_SCOPES[ANTHROPIC];
// The embedding provider (MODEL_ROUTES routes `embed` to voyage): its own recipient, so a chat grant never covers it. FOR LEGAL REVIEW.
const EMBED_SCOPE = Object.freeze({ resourceType: 'household', action: 'derive', dataCategory: 'insurance_question', recipient: 'voyage' });
// The purpose a chat or embed grant must carry (resolved server side, re-checked at commit; src/backend/services/provider-consent.js).
export const CHAT_CONSENT_PURPOSE = 'coverage_reconstruction';
export { CHAT_SCOPE, EMBED_SCOPE };
const GEMINI_SCOPE = Object.freeze({ resourceType: 'document', action: 'derive', dataCategory: 'insurance_document', recipient: GEMINI });
const QUESTION_SCOPE = Object.freeze({ resourceType: 'document', action: 'derive', dataCategory: 'insurance_question', recipient: GEMINI });
const SARVAM_SCOPE = Object.freeze({ resourceType: 'document', action: 'derive', dataCategory: 'insurance_document', recipient: 'sarvam' });

// `member`: for a factory (fn names the factory), the method of the returned object that does the erasing; tests check it by name.
const erasure = (module, fn, test, member = null) => Object.freeze({ module, fn, test, member });
const ERASE = Object.freeze({
  userData: erasure('src/backend/repositories/user-data-repository.js', 'UserDataRepository.eraseForHousehold', 'tests/user-data-api.test.mjs'),
  profileAnswers: erasure('src/backend/repositories/profile-answer-repository.js', 'ProfileAnswerRepository.eraseForHousehold', 'tests/profile-answers-api.test.mjs'),
  policyFacts: erasure('src/backend/repositories/policy-facts-repository.js', 'PolicyFactsRepository.eraseForHousehold', 'tests/policy-facts.test.mjs'),
  policyProfiles: erasure('src/backend/repositories/policy-profile-repository.js', 'PolicyProfileRepository.eraseForHousehold', 'tests/policy-profiles.test.mjs'),
  appEvents: erasure('src/backend/repositories/app-event-repository.js', 'AppEventRepository.eraseForHousehold', 'tests/app-events.test.mjs'),
  clauses: erasure('src/backend/repositories/clause-repository.js', 'ClauseRepository.eraseDerived', 'tests/revocation-concurrency.test.mjs'),
  structuring: erasure('src/backend/repositories/policy-structuring-repository.js', 'PolicyStructuringRepository.eraseDerived', 'tests/policy-structuring-persistence.test.mjs'),
  documentBytes: erasure('src/features/input/encrypted-database-storage.js', 'createEncryptedDatabaseByteStorage', 'tests/document-blobs.test.mjs', 'remove'),
  derivedRun: erasure('src/backend/repositories/consent-repository.js', 'ConsentRepository.eraseDerivedRunData', 'tests/revocation-concurrency.test.mjs'),
  adultCascade: erasure('src/backend/repositories/erasure-repository.js', 'ErasureRepository.eraseHousehold', 'tests/data-erasure-api.test.mjs'),
  personRecords: erasure('src/backend/repositories/person-record-erasure.js', 'erasePersonRecordsForCategories', 'tests/person-records-api.test.mjs'),
  memory: erasure('src/backend/repositories/memory-erasure.js', 'eraseMemoryForHousehold', 'tests/holdings-memory.test.mjs'),
  memberDelete: erasure('src/backend/repositories/household-app-repository.js', 'HouseholdAppRepository.deleteMember', 'tests/household-app-api.test.mjs'),
});

/**
 * @typedef {Readonly<{
 *   field: string, personal: boolean, dataClass: 'PUBLIC'|'INTERNAL'|'CONFIDENTIAL'|'RESTRICTED',
 *   category: string, purposes: readonly string[], consentScope: object|null, recipients: readonly string[],
 *   modelEligible: boolean, sealed: boolean, retention: string,
 *   erasure: Readonly<{ module: string, fn: string, test: string, member: string|null }>|null,
 *   childData: 'possible'|'no', crossBorder: 'possible'|'no', legalReview: 'required',
 * }>} PurposeEntry
 */

const entry = fields => Object.freeze({
  personal: true, dataClass: 'CONFIDENTIAL', consentScope: null, recipients: Object.freeze(['none']), modelEligible: false, sealed: false,
  erasure: null, childData: 'no', crossBorder: 'no', ...fields,
  purposes: Object.freeze([...(fields.purposes ?? [])]),
  recipients: Object.freeze([...(fields.recipients ?? ['none'])]),
  legalReview: LEGAL_REVIEW,
});

// Slots of a model payload that carry gated free text. Document text can include member tables, so every one of them can
// carry content about a person under 18; and Gemini's processing location is unconfirmed (cross-border: FOR LEGAL REVIEW).
const modelText = (field, { purposes, scope, category = 'insurance_document', retention = 'not_stored_by_this_service' }) => entry({
  field, category, purposes, consentScope: scope, recipients: [GEMINI], modelEligible: true, retention,
  dataClass: 'CONFIDENTIAL', childData: 'possible', crossBorder: 'possible',
});

const COVERAGE_TASKS = Object.freeze(['profile_extraction', 'group_cover_extraction', 'personal_cover_extraction', 'evidence_synthesis', 'question_drafting']);
const coverageSlots = COVERAGE_TASKS.flatMap(task => ['context.purpose', 'sources[].version', 'sources[].text'].map(path => modelText(
  `model:${task}.${path}`, { purposes: ['coverage_reconstruction'], scope: GEMINI_SCOPE },
)));

const table = (field, fields) => entry({ field: `db:${field}`, ...fields });

export const DATA_PURPOSE_REGISTRY = Object.freeze([
  // Document intake: bytes go to Sarvam for OCR only (document_processing consent, recipient sarvam); never to a model.
  table('document_blobs.*', {
    category: 'insurance_document', purposes: ['document_processing'], consentScope: SARVAM_SCOPE, recipients: ['sarvam'], sealed: true,
    retention: 'until_document_deleted', childData: 'possible', crossBorder: 'possible', dataClass: 'RESTRICTED',
    erasure: ERASE.documentBytes,
  }),
  table('source_pages.blocks_json', {
    category: 'insurance_document', purposes: ['document_processing'], recipients: ['none'], retention: 'until_document_deleted', childData: 'possible', sealed: true,
    erasure: ERASE.derivedRun,
  }),
  table('policy_clauses.text', {
    category: 'insurance_document', purposes: ['document_processing', 'coverage_reconstruction'], recipients: ['none'], retention: 'until_revocation',
    childData: 'possible', sealed: true, erasure: ERASE.clauses, // clause-repository.js seals the text column on write and opens it on read
  }),
  // Policy profile (migration 043): the names the owner confirmed. Public product identifiers (UIN, insurer code) are plaintext.
  table('policy_profiles.policy_name_enc', {
    category: 'insurance_document', purposes: ['document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.policyProfiles,
  }),
  table('policy_profiles.insurer_name_enc', {
    category: 'insurance_document', purposes: ['document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.policyProfiles,
  }),
  // Policy facts (migration 044): exact values and quotes are sealed; amount bands, day counts, basis points, enums and
  // year-months are plaintext. recipients none: a model never receives these rows (modelEligible stays false, the default).
  table('policy_facts.value_enc', {
    category: 'insurance_document', purposes: ['document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.policyFacts,
  }),
  table('policy_facts.raw_text_enc', {
    category: 'insurance_document', purposes: ['document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.policyFacts,
  }),
  table('policy_facts.coarse', {
    category: 'insurance_document', purposes: ['document_processing'], recipients: ['none'], retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.policyFacts,
  }),
  table('fact_evidence.quote_enc', {
    category: 'insurance_document', purposes: ['document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.policyFacts,
  }),
  // Holdings and memory (migrations 048-052). Sealed: memory values and references, declaration labels, premium amounts and
  // agent name and code. recipients none: a model never receives these rows (modelEligible stays false, the default).
  // FOR LEGAL REVIEW (audit F2): the opened value is gated and sent to the chat model (anthropic) as a fact slot, and its redacted
  // passage to the embedding provider (voyage). Recipients name those processors; rows are still sent only under the chat/embed grants.
  table('household_memory_facts.value_enc', {
    category: 'insurance_document', purposes: ['coverage_reconstruction'], recipients: [...CHAT_PROVIDERS, 'voyage'], sealed: true, retention: 'until_revocation',
    childData: 'possible', crossBorder: 'possible', erasure: ERASE.memory,
  }),
  table('household_memory_facts.reference_ref_enc', {
    category: 'insurance_document', purposes: ['coverage_reconstruction'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  // Memory chunks and chat v1 (migrations 053-054). chunk_text_enc is the REDACTED passage; the embedding is plaintext
  // by necessity and is classified, not sealed. recipients (FOR LEGAL REVIEW): voyage receives the redacted passage once, at write time; anthropic receives it as a chat slot at answer time. The embedding vector goes to voyage only.
  table('memory_chunks.chunk_text_enc', {
    category: 'insurance_document', purposes: ['coverage_reconstruction'], recipients: [...CHAT_PROVIDERS, 'voyage'], sealed: true, retention: 'until_revocation',
    childData: 'possible', crossBorder: 'possible', erasure: ERASE.memory,
  }),
  table('memory_chunks.embedding', {
    category: 'insurance_document', purposes: ['coverage_reconstruction'], recipients: ['voyage'], sealed: false, retention: 'until_revocation',
    childData: 'possible', crossBorder: 'possible', erasure: ERASE.memory,
  }),
  // Policy digests (migration 074). Chat answer grounding derived from the household's own document plus public insurer wording.
  // recipients (FOR LEGAL REVIEW): the chat provider receives digest lines as chat slots at answer time.
  table('policy_digests.digest_md_enc', {
    category: 'insurance_document', purposes: ['coverage_reconstruction'], recipients: [...CHAT_PROVIDERS], sealed: true, retention: 'until_revocation',
    childData: 'possible', crossBorder: 'possible', erasure: ERASE.memory,
  }),
  // FOR LEGAL REVIEW: the line index carries the quoted statements, which reach the chat provider as answer slots.
  table('policy_digests.line_index_enc', {
    category: 'insurance_document', purposes: ['coverage_reconstruction'], recipients: [...CHAT_PROVIDERS], sealed: true, retention: 'until_revocation',
    childData: 'possible', crossBorder: 'possible', erasure: ERASE.memory,
  }),
  table('chat_turns.content_enc', {
    category: 'insurance_question', purposes: ['coverage_reconstruction'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  table('chat_turns.transcript_enc', {
    category: 'insurance_question', purposes: ['coverage_reconstruction'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  // Thumbs feedback (migration 081): a closed value and closed reasons about one answer; deleted with its turn.
  table('chat_turn_feedback.value', {
    category: 'preference', purposes: ['analytics'], recipients: ['none'], retention: 'until_revocation', erasure: ERASE.memory,
  }),
  table('chat_turn_feedback.reasons', {
    category: 'preference', purposes: ['analytics'], recipients: ['none'], retention: 'until_revocation', erasure: ERASE.memory,
  }),
  // NPS prompt state (migration 082): whether the adult was asked once and how it closed; erased with the household and with the adult.
  table('chat_nps_prompts.closed_how', {
    category: 'preference', purposes: ['analytics'], recipients: ['none'], retention: 'until_household_erased', erasure: ERASE.adultCascade,
  }),
  table('member_declarations.label_enc', {
    category: 'health_or_policy_content', purposes: ['profile_intake'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  // Insurer replies (migration 083): a pasted reply is masked, then sealed with the question it answers; both go with the profile_intake grant,
  // the holding, a member in member_ids and the household (memory-erasure.js). FOR LEGAL REVIEW: the notice does not name insurer replies yet.
  table('insurer_replies.question_enc', {
    category: 'health_or_policy_content', purposes: ['profile_intake'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  table('insurer_replies.reply_text_enc', {
    category: 'health_or_policy_content', purposes: ['profile_intake'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  // holding_members (migration 076) serves two purposes: a row read from a document rests on the document_processing (reading) grant, which
  // replaceRead re-checks on write; the owner's confirmation of that row and an owner-added row rest on profile_intake. FOR LEGAL REVIEW.
  table('holding_members.printed_name_enc', {
    category: 'identity', purposes: ['profile_intake', 'document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  table('holding_members.listed_conditions_enc', {
    category: 'health_or_policy_content', purposes: ['profile_intake', 'document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  table('holding_members.insured_since_enc', {
    category: 'demographic', purposes: ['profile_intake', 'document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  // Migration 086: a coarse age band read from the schedule, never a date of birth. FOR LEGAL REVIEW: children's age bands.
  table('holding_members.age_band_enc', { category: 'demographic', purposes: ['profile_intake', 'document_processing'], recipients: ['none'], sealed: true, retention: 'until_revocation', childData: 'possible', erasure: ERASE.memory }),
  table('premium_payments.amount_enc', {
    category: 'financial', purposes: ['profile_intake'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  table('premium_payments.agent_name_enc', {
    category: 'identity', purposes: ['profile_intake'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  table('premium_payments.agent_code_enc', {
    category: 'identity', purposes: ['profile_intake'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  table('premium_dues.amount_enc', {
    category: 'financial', purposes: ['profile_intake'], recipients: ['none'], sealed: true, retention: 'until_revocation',
    childData: 'possible', erasure: ERASE.memory,
  }),
  table('policy_structuring_runs.*', {
    category: 'insurance_document', purposes: ['document_processing'], recipients: ['none'], retention: 'until_revocation', childData: 'possible',
    erasure: ERASE.structuring,
  }),

  // Model payload slots (gated text only). One entry per gated slot of MODEL_INPUT_FIELDS.
  // Gateway tasks: gated chat, classification, fact-extraction and embedding text. Recipient is the routed provider
  // (the routed chat providers, in failover order; one consent scope per provider). Nothing is stored by this service; provider_calls keeps counts and a digest only.
  ...['chat_answer.payload.question', 'chat_answer.payload.history[].text', 'chat_answer.payload.facts[].label', 'chat_answer.payload.facts[].value',
    'chat_answer_bundle.payload.question', 'chat_answer_bundle.payload.items[].value',
    'chat_clarify.payload.question', 'chat_clarify.payload.history[].text', 'chat_clarify.payload.context_hints[].text',
    'intent_classify.payload.text', 'fact_extract.payload.text', 'policy_doc_prose.payload.lines[].text'].map(slot => entry({
    field: `model:${slot}`, category: 'insurance_question', purposes: ['coverage_reconstruction'], consentScope: CHAT_PROVIDER_SCOPES[CHAT_PROVIDERS[0]], recipients: CHAT_PROVIDERS, modelEligible: true,
    retention: 'not_stored_by_this_service', dataClass: 'CONFIDENTIAL', childData: 'possible', crossBorder: 'possible',
  })),
  // The digest build sends gated own-document windows, own facts and insurer pages to the chat provider as a background call under
  // the chat grant. FOR LEGAL REVIEW: background use of the chat grant, and the same recipients and cross-border flag as the chat slots.
  ...['policy_digest_build.payload.pages[].text', 'policy_digest_build.payload.own_facts[].value'].map(slot => entry({
    field: `model:${slot}`, category: 'insurance_document', purposes: ['coverage_reconstruction'], consentScope: CHAT_PROVIDER_SCOPES[CHAT_PROVIDERS[0]], recipients: CHAT_PROVIDERS, modelEligible: true,
    retention: 'not_stored_by_this_service', dataClass: 'CONFIDENTIAL', childData: 'possible', crossBorder: 'possible',
  })),
  // The product term readers send gated public insurer wording pages to the chat provider under the triggering household's chat grant,
  // classed like the digest's insurer pages. Pages are public insurer wording; a printed product UIN is public product data and may appear.
  // No household, holding, member or policy-number value is ever in the input. FOR LEGAL REVIEW.
  ...['product_terms_read_a.payload.pages[].text', 'product_terms_read_b.payload.pages[].text'].map(slot => entry({
    field: `model:${slot}`, category: 'insurance_document', purposes: ['coverage_reconstruction'], consentScope: CHAT_PROVIDER_SCOPES[CHAT_PROVIDERS[0]], recipients: CHAT_PROVIDERS, modelEligible: true,
    retention: 'not_stored_by_this_service', dataClass: 'CONFIDENTIAL', childData: 'possible', crossBorder: 'possible',
  })),
  entry({
    field: 'model:embed.payload.texts[].text', category: 'insurance_question', purposes: ['coverage_reconstruction'], consentScope: EMBED_SCOPE, recipients: ['voyage'], modelEligible: true,
    retention: 'not_stored_by_this_service', dataClass: 'CONFIDENTIAL', childData: 'possible', crossBorder: 'possible',
  }),
  modelText('model:policy_structuring_extract.payload.chunks[].text', { purposes: ['document_processing'], scope: GEMINI_SCOPE }),
  modelText('model:policy_structuring_extract.payload.chunks[].title', { purposes: ['document_processing'], scope: GEMINI_SCOPE }),
  modelText('model:policy_structuring_reconcile.payload.groups[].target', { purposes: ['document_processing'], scope: GEMINI_SCOPE }),
  modelText('model:policy_structuring_reconcile.payload.groups[].subject', { purposes: ['document_processing'], scope: GEMINI_SCOPE }),
  modelText('model:policy_structuring_reconcile.payload.groups[].readings[].value', { purposes: ['document_processing'], scope: GEMINI_SCOPE }),
  modelText('model:policy_structuring_reconcile.payload.groups[].readings[].quote', { purposes: ['document_processing'], scope: GEMINI_SCOPE }),
  modelText('model:policy_evidence_investigate.payload.questions[].text', { purposes: ['coverage_reconstruction'], scope: QUESTION_SCOPE }),
  modelText('model:policy_evidence_investigate.payload.clauses[].title', { purposes: ['coverage_reconstruction'], scope: GEMINI_SCOPE }),
  modelText('model:policy_evidence_investigate.payload.clauses[].text', { purposes: ['coverage_reconstruction'], scope: GEMINI_SCOPE }),
  modelText('model:policy_evidence_override_sweep.payload.questions[].text', { purposes: ['coverage_reconstruction'], scope: QUESTION_SCOPE }),
  modelText('model:policy_evidence_override_sweep.payload.findings[].subject', { purposes: ['coverage_reconstruction'], scope: GEMINI_SCOPE }),
  modelText('model:policy_evidence_override_sweep.payload.findings[].quote', { purposes: ['coverage_reconstruction'], scope: GEMINI_SCOPE }),
  modelText('model:policy_evidence_override_sweep.payload.clauses[].title', { purposes: ['coverage_reconstruction'], scope: GEMINI_SCOPE }),
  modelText('model:policy_evidence_override_sweep.payload.clauses[].text', { purposes: ['coverage_reconstruction'], scope: GEMINI_SCOPE }),
  ...coverageSlots,

  // Contact columns of an adult account: keyed HMACs of the phone and the e-mail (migration 029). A hash of an identifier is still
  // personal data. Same gap as the phone ciphertext: no household-level erasure of an adult account row exists today.
  table('adult_users.phone_hash', {
    category: 'contact', purposes: ['profile_intake'], retention: 'until_account_deleted', erasure: null,
  }),
  table('adult_users.contact_email_hash', {
    category: 'contact', purposes: ['profile_intake'], retention: 'until_account_deleted', erasure: null,
  }),

  // Sealed user-data columns (every *_ciphertext column of the migrations; R2).
  table('adult_users.phone_ciphertext', {
    category: 'contact', purposes: ['profile_intake'], sealed: true, retention: 'until_account_deleted',
    // GAP: no household-level erasure of an adult account row exists; only an invited placeholder is deleted with its member.
    erasure: null,
  }),
  table('profile_answers.value_ciphertext', {
    category: 'identity', purposes: ['profile_intake'], sealed: true, retention: 'until_revocation', childData: 'possible', erasure: ERASE.profileAnswers,
  }),
  table('person_records.payload_ciphertext', {
    category: 'health_or_policy_content', purposes: ['profile_intake'], sealed: true, retention: 'until_revocation', childData: 'possible', erasure: ERASE.personRecords,
  }),
  table('household_members.mobile_ciphertext', {
    category: 'contact', purposes: ['profile_intake'], sealed: true, retention: 'until_member_deleted', childData: 'possible', erasure: ERASE.memberDelete,
  }),
  table('household_members.aliases', {
    category: 'identity', purposes: ['profile_intake'], sealed: true, retention: 'until_member_deleted', childData: 'possible', erasure: ERASE.memberDelete,
  }),
  table('household_members.email_ciphertext', {
    category: 'contact', purposes: ['profile_intake'], sealed: true, retention: 'until_member_deleted', childData: 'possible', erasure: ERASE.memberDelete,
  }),
  table('household_places.label_ciphertext', {
    category: 'location', purposes: ['profile_intake'], sealed: true, retention: 'until_member_or_household_erased', erasure: ERASE.userData,
  }),
  table('household_places.payload_ciphertext', {
    category: 'location', purposes: ['profile_intake'], sealed: true, retention: 'until_member_or_household_erased', erasure: ERASE.userData,
  }),
  table('adult_preferences.prefs_ciphertext', {
    category: 'preference', purposes: ['profile_intake'], sealed: true, retention: 'until_household_erased', erasure: ERASE.userData,
  }),
  table('onboarding_progress.state_ciphertext', {
    category: 'preference', purposes: ['profile_intake'], sealed: true, retention: 'until_household_erased', erasure: ERASE.userData,
  }),
  table('service_cases.stated_estimate_ciphertext', {
    category: 'financial', purposes: ['profile_intake'], sealed: true, retention: 'until_household_erased',
    erasure: erasure('src/backend/services/retention-service.js', 'createRetentionService', 'tests/data-erasure-api.test.mjs'),
  }),
  table('tool_scenarios.inputs_ciphertext', {
    category: 'preference', purposes: ['profile_intake'], sealed: true, retention: 'until_household_erased', erasure: ERASE.userData,
  }),
  // Migration 045: labels a person types for a passkey or a device. Removed by foreign-key cascade when the adult row is
  // pruned by household erasure.
  table('webauthn_credentials.label_ciphertext', {
    category: 'identity', purposes: ['profile_intake'], sealed: true, retention: 'until_account_deleted', erasure: ERASE.adultCascade,
  }),
  table('devices.label_ciphertext', {
    category: 'identity', purposes: ['profile_intake'], sealed: true, retention: 'until_account_deleted', erasure: ERASE.adultCascade,
  }),

  // Sealed identity columns of a household member (column-crypto). Read only to build the known-identifier list; never sent to a model.
  table('household_members.date_of_birth', {
    category: 'identity', purposes: ['profile_intake'], sealed: true, retention: 'until_member_deleted', childData: 'possible', erasure: ERASE.memberDelete,
  }),
  table('household_members.display_name', {
    category: 'identity', purposes: ['profile_intake'], sealed: true, retention: 'until_member_deleted', childData: 'possible', erasure: ERASE.memberDelete,
  }),

  // Counts-only telemetry. No personal data by design: counts and the gate version only.
  ...['gateVersion', 'gatedSlots', 'placeholders', 'reasonCodes', 'gatedBytes'].map(key => entry({
    field: `event:provider_call.${key}`, personal: false, dataClass: 'INTERNAL', category: 'telemetry', purposes: [], retention: 'event_ttl_draft',
    erasure: ERASE.appEvents,
  })),
]);

const BY_FIELD = new Map(DATA_PURPOSE_REGISTRY.map(item => [item.field, item]));

/** The entry for a field, or a coded error: an unregistered field has no declared purpose. */
export function purposeEntry(field) {
  const found = BY_FIELD.get(field);
  if (!found) throw Object.assign(new Error('The field has no registered purpose.'), { code: 'PURPOSE_FIELD_UNKNOWN' });
  return found;
}
