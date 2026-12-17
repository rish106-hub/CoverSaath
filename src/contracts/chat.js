// Chat v0 contract (P7a). Deterministic, cited, no model. The one place that defines what a chat response may point to:
// routes and labels come from this fixed allowlist, never from user text.

export const CHAT_MESSAGE_MAX = 500;
export const CHAT_PAGE_PATTERN = /^\/[a-z0-9/_-]{0,64}$/;
export const CHAT_REQUEST_KEYS = Object.freeze(['message', 'page']);
export const CHAT_ANSWER_STATUSES = Object.freeze(['evidence_found', 'unknown', 'out_of_scope']);
export const CHAT_SOURCE_TIERS = Object.freeze(['household_evidence', 'insurer_wording', 'reference', 'none']);

// In-app paths of the beta app. Keys are internal; values are the only route and button label a reply may carry.
export const CHAT_ROUTES = Object.freeze({
  documents: Object.freeze({ route: '/documents', goLabel: 'Open documents' }),
  claims: Object.freeze({ route: '/claims', goLabel: 'Open claims' }),
  family: Object.freeze({ route: '/family', goLabel: 'Open family' }),
  hospitals: Object.freeze({ route: '/hospitals', goLabel: 'Open hospitals' }),
  settings: Object.freeze({ route: '/settings', goLabel: 'Open settings' }),
});

// Chat v1 (memory + model). Extends v0: v0 stays as the deterministic fallback when CHAT_MODEL_ENABLED is not "true" or the
// budget is spent. Routes (src/server/routes/chat-v1-routes.js), owner or member of the household only, off unless MEMORY_ENABLED:
//   POST /api/v1/chat/threads                    body { household_id, holding_id? }            -> 201 { thread }
//   POST /api/v1/chat/threads/{id}/turns         body below                                    -> 200 text/event-stream
//   GET  /api/v1/chat/threads/{id}/turns?after=...  (B6) -> 200 { state, turns } stored assistant turns of the caller's own thread
//   POST /api/v1/chat/nps                        body { score } or { dismissed: true } (S5c, CHAT_FEEDBACK_ENABLED) -> 200 { nps: { closed } }
//   PUT  /api/v1/chat/turns/{id}/feedback        body { value, reasons? } (S5b, CHAT_FEEDBACK_ENABLED)  -> 200 { feedback, changed }
export const CHAT_V1_MESSAGE_MAX = 1000;
export const CHAT_THREAD_REQUEST_KEYS = Object.freeze(['household_id', 'holding_id']);
export const CHAT_TURN_REQUEST_KEYS = Object.freeze(['message', 'input_kind', 'audio_document_id', 'procedure']);
// Structured inputs of a procedure-planning question (amounts in whole rupees, converted to paise by the server).
export const CHAT_PROCEDURE_KEYS = Object.freeze(['planned_date', 'estimated_cost_inr', 'room_rent_per_day_inr', 'stay_days']);
export const CHAT_INPUT_KINDS = Object.freeze(['text', 'voice']);
export const CHAT_ANSWER_SOURCES = Object.freeze(['model', 'deterministic']);
// Closed set of `model_error_class` on a failed turn's meta and answer events (a provider failure class, or the budget or consent stop). Never provider text.
export const CHAT_MODEL_ERROR_CLASSES = Object.freeze(['http_408', 'http_429', 'http_4xx', 'http_5xx', 'timeout', 'network', 'schema', 'aborted', 'unknown', 'budget_refused', 'consent_required']);
// Outcome of an answered turn, stored on the assistant turn only (migration 080); never on the SSE stream.
export const CHAT_ANSWER_FALLBACKS = Object.freeze(['none', 'not_found', 'model_unknown', 'invalid_schema', 'model_error', 'model_uncited', 'guard_dropped', 'decline']);
export const CHAT_DECLINE_KINDS = Object.freeze(['registry_id', 'claim_decision', 'personal_data', 'medical_advice', 'other_insurer', 'product_advice', 'schedule_pointer', 'off_topic', 'out_of_scope']);
// Thumbs feedback (S5b, migration 081). Closed value and reasons only: no free-text key exists, so an unknown key is refused.
export const CHAT_FEEDBACK_VALUES = Object.freeze(['up', 'down']);
export const CHAT_FEEDBACK_REASONS = Object.freeze(['wrong_answer', 'not_clear', 'did_not_answer', 'wrong_source', 'too_long']);
export const CHAT_FEEDBACK_REASONS_MAX = 3;
export const CHAT_FEEDBACK_REQUEST_KEYS = Object.freeze(['value', 'reasons']);
// NPS prompt (S5c, migration 082). The backend decides when to ask: `nps_due: true` rides on the `answer` event (key present only when
// CHAT_FEEDBACK_ENABLED is on) for exactly one answer per adult, the CHAT_NPS_AFTER_ANSWERS-th answered question with analytics consent active.
// POST /api/v1/chat/nps takes { score: 0..10 } or { dismissed: true }; the score is never stored in our database, only sent through the outbox.
export const CHAT_NPS_AFTER_ANSWERS = 3;
export const CHAT_NPS_REQUEST_KEYS = Object.freeze(['score', 'dismissed']);
export const CHAT_NPS_OUTCOMES = Object.freeze(['answered', 'dismissed']);
export const CHAT_RETRIEVAL_MODES = Object.freeze(['vector', 'keyword', 'facts_only', 'digest']);
// `digest` is a meta-event value only: the stored retrieval_traces.mode column keeps the CHECK of migration 054, so a trace stores the underlying mode.
// SSE events of a turn, in order: meta, delta (zero or more), answer, done. An error after the stream opened is one `error` event
// { code } and the stream ends. Failures before it opens (validation, ownership) are ordinary JSON errors. A heartbeat is not an
// event: it is the SSE comment line `: heartbeat`, written first and repeated while the turn works, which every SSE client skips.
// `stage` (RM4.5, flag CHAT_STAGE_EVENTS_ENABLED exactly "true") is data { id } with id from CHAT_STAGE_IDS: progress only, never text of the question or answer.
// It is sent once per stage that ran, in CHAT_STAGE_IDS order, and may come before `meta`. The `answer` event also carries `elapsed_ms` (integer ms since the turn began).
// A wording source's `holding_id` is null when its document is linked to no holding while more than one holding is in scope; it is never guessed.
export const CHAT_SSE_EVENTS = Object.freeze(['meta', 'delta', 'answer', 'error', 'done', 'stage']);
export const CHAT_STAGE_IDS = Object.freeze(['declines', 'member', 'memory', 'bank', 'router', 'wording', 'model']);
// Per-turn server deadline (#200). CHAT_TURN_DEADLINE_MS ends a slow turn with the coded error event { code: 'CHAT_TURN_TIMEOUT' } (the model
// call is aborted, nothing is stored, the same message can be sent again). Heartbeat comments are written at once and every
// CHAT_HEARTBEAT_MS while the turn works, so the stream never looks hung. Bounds are inclusive; out-of-range values use the fallback.
export const CHAT_TURN_DEADLINE = Object.freeze({
  deadlineMs: Object.freeze({ min: 1000, max: 120000, fallback: 25000 }),
  heartbeatMs: Object.freeze({ min: 20, max: 30000, fallback: 5000 }),
});
