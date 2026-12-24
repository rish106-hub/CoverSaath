import { randomBytes } from 'node:crypto';
import pino from 'pino';
import { safeStackFrames } from './frames.js';
import { PINO_REDACT_PATHS, REDACTED, scrubText, scrubValue } from './redact.js';

// Structured JSON logging. Metadata only: a log line never carries a request or response body, a header, a
// document, OCR text, a prompt, a model output or an error message. Callers cannot add free-form text: events are named
// from a fixed pattern, helpers keep an allowlist of fields, and every line is parsed and scrubbed again just before it
// is written, so an identifier that slipped into any field is replaced instead of printed.

const LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);
const EVENT_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const CODE = /^[A-Za-z0-9_.-]{1,80}$/;
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
// Keys a caller may never set: they belong to pino or to this module.
const RESERVED_KEYS = new Set(['level', 'time', 'service', 'event', 'msg', 'pid', 'hostname', 'v']);
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export function newRequestId() {
  // Generated here and never taken from a client header, so a caller cannot put its own text into every log line.
  return `req_${randomBytes(12).toString('base64url')}`;
}

// Issue #201: `warn` must mean a real problem an operator should look at, so alerts on it stay quiet. Expected paths (the
// product doing its job: consent gone, feature off, budget refused, a client error) log at `info`. Level only: the event
// name, fields and control flow of every caller are unchanged.
const EXPECTED_SERVICE_EVENTS = new Set([
  'holding_consent_inactive',
  'policy_digest_queued', 'policy_digest_superseded', 'policy_digest_no_consent', 'policy_digest_lease_lost', 'policy_digest_consent_revoked',
  'policy_digest_stored', 'policy_digest_not_stored',
  'policy_doc_prose_fallback', 'chat_wording_wait', 'chat_answer_repaired', 'chat_ped_context', 'chat_typo_route',
  'chat_clarify_asked', 'chat_clarify_failed', 'chat_bundle_shadow', 'chat_bundle_answer',
  'fss_pull_skipped', 'fss_pull_dropped', 'fss_notice_dropped', 'fss_handoff_states', 'fss_handoff_state', 'fss_backfilled', 'fss_redriven',
  'fss_send_resumed', 'fss_pull_stored', 'fss_pull_busy', 'fss_chat_expedite',
  'product_terms_read_queued', 'product_terms_read_skipped', 'product_terms_read_quarantined', 'product_terms_read_stored',
  'document_scanning_disabled',
]);
// The same event name can be expected or a failure depending on its outcome; only these outcomes are expected.
const EXPECTED_SERVICE_OUTCOMES = Object.freeze({
  fss_handoff_send_failed: new Set(['doc_not_ready', 'names_missing']),
  fss_pull_failed: new Set(['pack_not_available', 'version_mismatch']),
  chat_claim_route: new Set(['route', 'ask_first', 'needs_answers']),
});
// Guard checks after which the chat turn retries or falls back to the fixed card (the guard's RETRYABLE set). A drop on any other
// check (advice, outcome promise, identifier echo, contact, shape) is a model breaking a safety rule and stays at warn. This is a
// pinned copy because shared code cannot import features; tests/log-levels-201.test.mjs asserts it equals the guard's own set.
export const RETRYABLE_GUARD_CHECKS = Object.freeze(['citation_present', 'quote_exact', 'number_grounded']);
// Closed field codes of a chat answer the schema check rejected (invalid_schema). Pinned copy of CHAT_SCHEMA_FIELDS for the same reason;
// tests/chat-schema-field-s3.test.mjs asserts the two lists are equal.
export const CHAT_SCHEMA_FIELD_CODES = Object.freeze(['keys', 'status_enum', 'headline_len', 'answer_len', 'answer_sentences', 'member_enum', 'evidence_bounds', 'facts_bounds']);
const CHAT_SCHEMA_FIELD_SET = new Set(CHAT_SCHEMA_FIELD_CODES);
const RETRYABLE_GUARD_CHECK_SET = new Set(RETRYABLE_GUARD_CHECKS);
const onlyRetryableChecks = checks => Array.isArray(checks) && checks.length > 0 && checks.every(check => RETRYABLE_GUARD_CHECK_SET.has(check));
export function serviceEventLevel(event, fields = {}) {
  const name = String(event ?? '').replace(/\./g, '_');
  // Conditional on the checks: an unknown or empty list is not proof the drop was routine, so it warns.
  if (name === 'chat_answer_dropped') return onlyRetryableChecks(fields?.checks) ? 'info' : 'warn';
  if (EXPECTED_SERVICE_EVENTS.has(name)) return 'info';
  return EXPECTED_SERVICE_OUTCOMES[name]?.has(fields?.outcome) ? 'info' : 'warn';
}

// Provider outcomes that are the gateway refusing or being unconfigured, not a provider failing. `ungated_model_input` (a privacy
// gate bypass), `reservation_exceeded` (a cost overrun) and every provider_* error class stay at warn.
// `provider_unavailable` is conditional (see PROVIDER_UNAVAILABLE_WARN_REASONS): a missing key or missing rates is a deployment
// misconfiguration an operator must fix, so it warns.
const EXPECTED_PROVIDER_OUTCOMES = new Set([
  'budget_refused', 'budget_not_configured', 'live_not_configured', 'input_limit', 'gateway_busy', 'reservation_limit', 'aborted', 'provider_aborted',
]);
const PROVIDER_UNAVAILABLE_WARN_REASONS = new Set(['key_missing', 'rates_missing']);
export const providerCallLevel = (outcome, reason) => {
  if (outcome === 'ok') return 'info';
  if (outcome === 'provider_unavailable') return PROVIDER_UNAVAILABLE_WARN_REASONS.has(reason) ? 'warn' : 'info';
  return EXPECTED_PROVIDER_OUTCOMES.has(outcome) ? 'info' : 'warn';
};
// Structuring failures are levelled from the raw gateway code, not the client code: several gateway codes collapse into
// STRUCTURING_BUDGET_REFUSED, but only a deliberate budget stop is expected. reservation_exceeded (a cost overrun),
// reservation_limit and input_limit signal a problem to look at, so they warn.
const EXPECTED_STRUCTURING_GATEWAY_CODES = new Set(['budget_refused']);
export const structuringFailureLevel = gatewayCode => (EXPECTED_STRUCTURING_GATEWAY_CODES.has(gatewayCode) ? 'info' : 'warn');

// A 401 or 403 is a credential or permission problem worth seeing in volume; any other 4xx is the client's input and is info.
const failureLevel = status => (status >= 500 || !status ? 'error' : status === 401 || status === 403 ? 'warn' : 'info');

export const safeCode = value => (typeof value === 'string' && CODE.test(value) ? value : null);
const safeId = value => (typeof value === 'string' && SAFE_ID.test(value) ? value : null);
const safeInt = (value, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : null);

// chat_bundle_shadow (#847) reports evidence coverage. Its fields are accepted for that event only, each in a closed shape: a bounded count
// or one of the fixed slot states. Pinned copies of BUNDLE_EMPTY_REASONS and BUNDLE_FAILED_REASONS, because shared code cannot import
// contracts; tests/chat-bundle-shadow.test.mjs asserts the lists are equal.
export const BUNDLE_SHADOW_REASONS = Object.freeze({
  empty: Object.freeze(['no_document', 'no_wording', 'not_printed', 'not_declared', 'not_on_topic', 'uncited', 'conflicting', 'unreadable']),
  failed: Object.freeze(['source_error', 'timeout', 'gate_refused', 'truncated']),
});
const BUNDLE_SHADOW_CODES = new Set(['built', 'invalid', 'error']);
const BUNDLE_SLOT_STATES = new Set([
  'not_configured', 'not_built', ...Object.entries(BUNDLE_SHADOW_REASONS).flatMap(([status, reasons]) => reasons.map(reason => `${status}:${reason}`)),
]);
const BUNDLE_SLOT_OK = /^ok:(?:[1-9]\d?|1\d\d|200)$/; // a slot holds at most 200 items
const bundleCount = value => safeInt(value, 0, 10_000);
const bundleSlot = value => (typeof value === 'string' && (BUNDLE_SLOT_STATES.has(value) || BUNDLE_SLOT_OK.test(value)) ? value : null);
const EVENT_FIELD_SHAPES = Object.freeze({
  chat_bundle_shadow: Object.freeze({
    version: value => (typeof value === 'string' && /^chat-bundle-shadow\/v[1-9]\d?$/.test(value) ? value : null),
    code: value => (BUNDLE_SHADOW_CODES.has(value) ? value : null),
    holdings: bundleCount, items: bundleCount, cited: bundleCount, gaps: bundleCount,
    policyTerms: bundleSlot, scheduleFacts: bundleSlot, household: bundleSlot, insurerProcess: bundleSlot, irdaiRules: bundleSlot,
    computed: bundleSlot, verdicts: bundleSlot, hospitalNetwork: bundleSlot, insurerRatios: bundleSlot,
    ms: value => safeInt(value, 0, 86_400_000),
  }),
});

/**
 * The only facts about an error that may be logged or reported: its class, a machine code, an HTTP status and (for
 * unexpected failures) the top stack frames. Never its message, detail, cause, query or parameters.
 */
// An application error code: UPPER_SNAKE with at least one underscore, not a Node ERR_* code (same rule as errorResponse).
export const isApplicationCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9]*_[A-Z0-9_]{1,78}$/.test(value) && !value.startsWith('ERR_');

// A startup configuration error says which setting is wrong ("Invalid PORT.") and never carries the value, so its name may be logged.
const settingOf = error => {
  const match = typeof error?.message === 'string' ? /^Invalid ([A-Z][A-Z0-9_]{2,60})\.$/.exec(error.message) : null;
  return match ? match[1] : null;
};

// An error class name is logged only when it is on this closed list: a name such as "Asha" or "ASHA_SHARMA"
// would otherwise pass a shape check and be written as errorType. Anything else is reported as plain Error.
const ERROR_CLASSES = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError', 'AbortError',
  'TimeoutError', 'DOMException', 'SystemError', 'DatabaseError', 'AssertionError',
  // This codebase's own classes (each sets this.name to a fixed string).
  'CatalogueError', 'DocumentIntakeError', 'HouseholdReasoningError', 'InsuranceRulesValidationError', 'PdfSandboxError', 'PostgresDatabaseError', 'ProfileIntakeError', 'ProviderAuthorizationError', 'ProviderUnavailableError', 'UnconfiguredConnectorError', 'UnverifiedConnectorError',
]);

export function describeError(error, { frames = false } = {}) {
  const raw = error !== null && typeof error === 'object' ? error : {};
  const setting = settingOf(raw);
  const type = typeof raw.name === 'string' && ERROR_CLASSES.has(raw.name) ? raw.name : 'Error';
  const status = safeInt(raw.statusCode ?? raw.status, 100, 599);
  return { errorType: type, errorCode: safeCode(raw.code), ...(setting ? { setting } : {}), ...(status ? { status } : {}), ...(frames ? { frames: safeStackFrames(raw.stack) } : {}) };
}

function sanitizingStream(target) {
  return {
    write(line) {
      let output;
      try {
        output = `${JSON.stringify(scrubValue(JSON.parse(line)))}\n`;
      } catch {
        // Not parseable: still never write it raw.
        output = `${JSON.stringify({ level: 'error', event: 'log_line_unparseable', detail: scrubText(String(line).slice(0, 200)) })}\n`;
      }
      target.write(output);
    },
  };
}

/**
 * @param {object} options
 * @param {object} [options.env] reads LOG_LEVEL (fatal|error|warn|info|debug|trace|silent), default info.
 * @param {{write(chunk: string): unknown}} [options.destination] defaults to standard output (synchronous).
 */
export function createLogger({ env = process.env, destination, level, service = 'knowvia-api' } = {}) {
  const chosen = level ?? env.LOG_LEVEL ?? 'info';
  if (!LEVELS.has(chosen)) throw new Error('Invalid LOG_LEVEL.');
  const target = destination ?? pino.destination({ fd: 1, sync: true });
  const base = pino({
    level: chosen,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: label => ({ level: label }) },
    redact: { paths: [...PINO_REDACT_PATHS], censor: REDACTED },
  }, sanitizingStream(target));

  // Generic events take only these keys, each with a fixed scalar shape. Anything else (a message, detail, note, url, query,
  // an error object, a nested value) is dropped, and the count of dropped keys is logged so the omission is visible.
  const FIELD_SHAPES = {
    errorCode: safeCode,
    code: safeCode,
    reason: value => (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : null),
    signal: value => (typeof value === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(value) ? value : null),
    setting: value => (typeof value === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(value) ? value : null),
    host: value => (typeof value === 'string' && /^[A-Za-z0-9.:-]{1,253}$/.test(value) ? value : null),
    exitCode: value => safeInt(value, -1, 255),
    port: value => safeInt(value, 1, 65_535),
    attempts: value => safeInt(value, 0, 1e6),
    attempt: value => safeInt(value, 1, 10),
    count: value => safeInt(value, 0, 1e9),
    // Worker and service events (FSS handoff, chat): closed codes, counts, one boolean and a latency; never an id of a person, a name or text.
    stage: value => (typeof value === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(value) ? value : null),
    state: value => (typeof value === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(value) ? value : null),
    outcome: value => (typeof value === 'string' && /^[a-z][a-z0-9_]{0,59}$/.test(value) ? value : null),
    retryable: value => (typeof value === 'boolean' ? value : null),
    retried: value => (typeof value === 'boolean' ? value : null),
    latencyMs: value => safeInt(value, 0, 86_400_000),
    errorName: value => (typeof value === 'string' && ERROR_CLASSES.has(value) ? value : null),
    workerId: value => (typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null),
    polled: value => safeInt(value, 0, 1e9),
    exhausted: value => safeInt(value, 0, 1e9),
    facts: value => safeInt(value, 0, 1e9),
    chunks: value => safeInt(value, 0, 1e9),
    // Payment events: the local order row id and the provider payment id are opaque ids, never a name, contact or free text.
    orderRowId: safeId,
    paymentId: safeId,
    // Guard check ids of a dropped chat answer (closed codes), joined with commas; never free text.
    checks: value => (Array.isArray(value) ? (value.filter(code => typeof code === 'string' && /^[a-z_]{1,40}$/.test(code)).slice(0, 10).join(',') || null) : null),
    schemaField: value => (CHAT_SCHEMA_FIELD_SET.has(value) ? value : null),
    eventType: value => (typeof value === 'string' && /^[a-z_.]{1,64}$/.test(value) ? value : null),
  };
  const levelOf = name => (LEVELS.has(name) && name !== 'silent' ? name : 'info');
  // The one place a line is written. Reserved keys are never taken from fields; `event` is written last and validated.
  const write = (levelName, event, fields) => {
    const clean = {};
    for (const [key, value] of Object.entries(fields)) if (!RESERVED_KEYS.has(key)) clean[key] = value;
    base[levelOf(levelName)]({ ...clean, event: typeof event === 'string' && EVENT_NAME.test(event) ? event : 'invalid_event_name' });
  };
  // Free-form callers (info/warn/error/debug/log): only FIELD_SHAPES keys, plus the event's own EVENT_FIELD_SHAPES keys, survive.
  const emit = (levelName, event, fields) => {
    const kept = {};
    const shapes = typeof event === 'string' && Object.hasOwn(EVENT_FIELD_SHAPES, event) ? { ...FIELD_SHAPES, ...EVENT_FIELD_SHAPES[event] } : FIELD_SHAPES;
    let dropped = 0;
    for (const [key, value] of Object.entries(fields ?? {})) {
      if (Object.hasOwn(shapes, key)) kept[key] = shapes[key](value);
      else dropped += 1;
    }
    write(levelName, event, dropped ? { ...kept, droppedFields: dropped } : kept);
  };

  const api = {
    level: chosen,
    /** A named event. Only the scalar keys in FIELD_SHAPES (and the event's own EVENT_FIELD_SHAPES) are kept; every other key is dropped and counted in droppedFields. */
    log: (levelName, event, fields = {}) => emit(levelName, event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
    debug: (event, fields) => emit('debug', event, fields),
    /** One line per finished HTTP request. Route is a template; no query string, header or body ever reaches here. */
    request({ requestId, method, route, status, durationMs, errorCode, aborted }) {
      const code = safeInt(status, 100, 599);
      write(code && code >= 500 ? 'error' : 'info', 'http_request', {
        requestId: safeId(requestId), method: METHODS.has(method) ? method : null,
        route: typeof route === 'string' && /^\/[A-Za-z0-9/_:.-]{0,200}$/.test(route) ? route : null,
        status: code, durationMs: safeInt(durationMs, 0, 86_400_000), errorCode: safeCode(errorCode), ...(aborted ? { aborted: true } : {}),
      });
    },
    /** A failed request or background task: class, code, status; stack frames only for unexpected failures. A 401 or 403 logs at warn, any other 4xx at info (#201). */
    failure(error, { requestId, status, event = 'request_failed', level: levelName } = {}) {
      const described = describeError(error, { frames: !(status >= 100 && status < 500) });
      write(levelName ?? failureLevel(status), event, { requestId: safeId(requestId), ...described, ...(status ? { status: safeInt(status, 100, 599) } : {}) });
    },
    /** One line per audit-chain append: what happened to which opaque record. The audit payload is never logged. */
    audit({ action, resourceType, resourceId, actorType, householdId, caseId } = {}) {
      write('info', 'audit_event', {
        action: safeId(action), resourceType: safeId(resourceType), resourceId: safeId(resourceId),
        actorType: safeId(actorType), householdId: safeId(householdId), caseId: safeId(caseId),
      });
    },
    /** One line per model/OCR provider call: outcome and counts only, never prompt, output or provider error text. */
    provider({ provider, task, outcome, code, reason, latencyMs, inputTokens, outputTokens, costMicroUsd, requestId } = {}) {
      // `reason` only decides the level; it is not written to the line.
      write(providerCallLevel(outcome, reason), 'provider_call', {
        requestId: safeId(requestId), provider: safeId(provider), task: safeId(task), outcome: safeId(String(outcome ?? '')),
        errorCode: safeCode(code), latencyMs: safeInt(Math.round(latencyMs), 0, 86_400_000),
        inputTokens: safeInt(inputTokens, 0, 1e9), outputTokens: safeInt(outputTokens, 0, 1e9), costMicroUsd: safeInt(costMicroUsd, 0, 1e12),
      });
    },
  };
  return Object.freeze(api);
}

/** A logger that writes nothing. The default for createApiServer so tests and embedders stay quiet. */
export const silentLogger = createLogger({ level: 'silent', destination: { write() {} } });
