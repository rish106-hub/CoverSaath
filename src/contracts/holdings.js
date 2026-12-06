// Holdings pipeline contract (complete.md section 3.2 as amended by section 9). Shared by the backend, the
// worker, the BFF and its mock adapter. Identifiers and closed vocabularies only; no personal data.
//
// Job kinds run on the existing worker (src/server/worker.js, job_queue 034/037). Every job carries identifiers only:
//   household_id, document_id, consent_grant_id columns and payload { holdingId, inputSha? }.
// dedupe_key = sha256 hex of (holding_id, step, input_sha) (see holdingJobDedupeKey in src/backend/services/holding-pipeline.js).
//
//   holding.parse_own_pdf    own-PDF tier: runs the existing policy_facts.extract work for the holding's document
//   holding.fetch_reference  IDA tier: only queues collate, never waits for reference data (the import is the reference.import job)
//   holding.collate          resolver as a job: writes machine-tier memory rows and memory_conflicts
//   holding.memorise         settles the status (conflicts or ready), then embeds confirmed facts and own-PDF clauses through the memory service (needs MEMORY_ENABLED and the voyage grant; never blocks the status)

export const HOLDING_JOB_KINDS = Object.freeze({
  parseOwnPdf: 'holding.parse_own_pdf',
  fetchReference: 'holding.fetch_reference',
  collate: 'holding.collate',
  memorise: 'holding.memorise',
});
// GET /holdings/{id}/documents: per linked document, whether its facts are part of the holding's facts.
//   included  the document's facts are collated into the holding's facts
//   none      nothing read from it yet, or nothing found
//   off       fact reading is switched off (POLICY_FACTS_ENABLED), so it adds no facts
export const LINKED_DOCUMENT_FACTS_STATES = Object.freeze(['included', 'none', 'off']);
export const HOLDING_JOB_KIND_LIST = Object.freeze(Object.values(HOLDING_JOB_KINDS));
export const HOLDING_JOB_STEPS = Object.freeze({
  [HOLDING_JOB_KINDS.parseOwnPdf]: 'parse_own_pdf',
  [HOLDING_JOB_KINDS.fetchReference]: 'fetch_reference',
  [HOLDING_JOB_KINDS.collate]: 'collate',
  [HOLDING_JOB_KINDS.memorise]: 'memorise',
});
export const HOLDING_JOB_MAX_ATTEMPTS = 3;
// Retry of holding creation after OCR: when creating the holding (or queuing its insurer detection) throws after the OCR pages are stored,
// a `holding.create` job re-runs it (identifiers only, dedupe per document, HOLDING_JOB_MAX_ATTEMPTS attempts). After the last attempt the job
// is dead with this code, and GET /households/{id}/holdings lists the document under `creation_issues` with state 'failed'.
export const HOLDING_CREATE_JOB_KIND = 'holding.create';
export const HOLDING_CREATE_FAILED = 'HOLDING_CREATE_FAILED';
export const HOLDING_CREATION_STATES = Object.freeze(['retrying', 'failed']);

// policy_holdings.status (migration 048). A holding status, never a fact status: the step after the owner states the insurer and
// plan is product_reported (written to policy_profiles in state reported), not "confirmed".
export const HOLDING_STATUSES = Object.freeze(['uploaded', 'insurer_pending', 'product_reported', 'parsed', 'conflicts', 'ready']);

// memory_conflicts vocabulary (migration 050).
export const CONFLICT_REASONS = Object.freeze(['own_vs_insurer', 'two_pages', 'model_disagree', 'own_vs_declaration']);
export const CONFLICT_RESOLUTIONS = Object.freeze(['pending', 'user_chose', 'insurer_wins', 'own_wins', 'dismissed']);

// Resolved slot statuses a read can return. No bare "confirmed" (AGENTS.md,).
export const RESOLVED_STATUSES = Object.freeze(['extracted_unverified', 'conflicting', 'unknown', 'reviewed_reference', 'user_confirmed']);

// `summary` of a holding in GET /api/v1/households/{id}/holdings and /holdings/{holdingId} (deterministic, stored data only):
//   { insurerName: string | null, productName: string | null, sumInsured: Headline | null, policyPeriod: Headline | null, premium: Headline | null }
//   Headline = { factKey, value, status }, status from RESOLVED_STATUSES. Names are null until the owner confirmed the product (policy_profiles
//   state 'reported'); never a candidate, never the UIN. Field -> existing fact key of src/contracts/policy-facts.js:
export const HOLDING_SUMMARY_HEADLINES = Object.freeze({ sumInsured: 'sum_insured', policyPeriod: 'policy_period', premium: 'premium_total' });
// GET /api/v1/holdings/{id}/facts: each source `page` is { pageId, blockIndex, documentKind, pageNumber } where pageNumber is the 1-based page of the document and documentKind is the document_kind of the
// page's document (policy_schedule, policy_wording, ...), or null.

// Coded, client-safe errors of the holdings routes are registered in src/contracts/error-codes.js (HOLDING_*, MEMORY_CONFLICT_*).

// HOLDINGS_ENABLED (off unless exactly "true") lives in src/backend/services/holdings-flag.js.

// Insurer wording state of a holding, derived at read time, never stored: `fss` when a current ida_wording row exists (insurer terms
// read from the FSS reference service) or when a current FSS link of the household has a verified cached pack with at least one chunk and a
// readable holding document (the checks chat makes before it quotes the pack), else `manual` when the owner linked a wording document, else `missing`.
// `wordingReason` says why a `missing` holding has no insurer terms: the closed codes of policy_holdings.reference_outcome (migration 066)
// other than `attached`, `pending` while the FSS handoff for the holding is still open or matched but not yet pulled (the insurer terms are on
// their way; collate re-runs when the pack lands), or `not_checked` when no check has run (or its rows are gone). It is null when the state is
// `fss` or `manual`. `pending` is derived at read time and never stored.
export const WORDING_STATES = Object.freeze(['fss', 'manual', 'missing']);
export const REFERENCE_OUTCOMES = Object.freeze([
  'attached', 'unavailable', 'rate_limited', 'unauthorized', 'no_match', 'version_unresolved', 'synthetic_only', 'invalid_response', 'disabled', 'no_usable_facts',
]);
export const WORDING_REASONS = Object.freeze([...REFERENCE_OUTCOMES.filter(code => code !== 'attached'), 'pending', 'not_checked']);
// Refresh rule: a holding open queues fetch_reference when the last check is older than 24 h (1 h after a transient failure).
export const REFERENCE_REFRESH_MS = 24 * 60 * 60 * 1000;
export const REFERENCE_RETRY_MS = 60 * 60 * 1000;
export const REFERENCE_TRANSIENT_OUTCOMES = Object.freeze(['unavailable', 'rate_limited']);
