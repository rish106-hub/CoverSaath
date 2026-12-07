import { createHash } from 'node:crypto';
import { providerErrorClass, providerErrorCode } from './provider-error-class.js';
import { createAiSdkRunner, createProviderModelLoader } from './ai-sdk-runner.js';
import { createModelGateway } from './model-gateway.js';
import { createLedgerScope, createBudgetScope } from './live-coverage-runtime.js';
import { CHAT_SCHEMA_FIELDS, GATEWAY_TASK_LIST, POLICY_DIGEST_BUILD_TASK, unknownOutput } from './gateway-contract.js';
import { createEmbedRunner } from './embed-runner.js';
import { AI_CONTRACT_VERSION } from './responsibility-matrix.js';
import { PROMPT_VERSION } from './prompts.js';

// Provider-routed model calls for chat, intent, fact extraction and embedding. The one path that builds a gateway
// for these tasks. Everything here sits behind CHAT_MODEL_ENABLED (off unless exactly "true"): with the flag off, `call`
// returns the task's typed unknown without touching a provider, a key or the database.
//
// Routing is data (src/integrations model-routing, MODEL_PROVIDERS). A route with no key, no rates, no SDK adapter or no
// entry answers a typed unknown through the gateway (nothing dispatched, reservation released). Keys come from the
// environment inside the router only. Each gateway event becomes one provider_calls row (counts and a payload digest).
export const CHAT_GATEWAY_LIMITS = Object.freeze({ maxInputBytes: 48_000, maxOutputTokens: 1_500, timeoutMs: 30_000, maxConcurrentCalls: 4, queueTimeoutMs: 5_000 });

/** CHAT_MAX_CONCURRENT_CALLS (1 to 8, per machine) overrides the default. A bad value keeps the default. */
export function chatGatewayLimits(env = process.env) {
  const n = Number(env.CHAT_MAX_CONCURRENT_CALLS);
  return Number.isInteger(n) && n >= 1 && n <= 8 ? { ...CHAT_GATEWAY_LIMITS, maxConcurrentCalls: n } : CHAT_GATEWAY_LIMITS;
}
/** The digest build writes up to 20 lines plus section JSON: it needs more output room and time than a chat answer (8192 tokens, 120 s). */
export const DIGEST_GATEWAY_LIMITS = Object.freeze({ maxOutputTokens: 8_192, timeoutMs: 120_000 });
const clampedInt = (raw, min, max, fallback) => { const n = Number(raw); return raw !== undefined && String(raw).trim() !== '' && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback; };

/** POLICY_DIGEST_MAX_OUTPUT_TOKENS (1024 to 16384) and POLICY_DIGEST_TIMEOUT_MS (30000 to 300000) override the digest-only limits. A bad value keeps the default. */
export function digestGatewayLimits(env = process.env) {
  return {
    maxOutputTokens: clampedInt(env.POLICY_DIGEST_MAX_OUTPUT_TOKENS, 1_024, 16_384, DIGEST_GATEWAY_LIMITS.maxOutputTokens),
    timeoutMs: clampedInt(env.POLICY_DIGEST_TIMEOUT_MS, 30_000, 300_000, DIGEST_GATEWAY_LIMITS.timeoutMs),
  };
}
const UNAVAILABLE_RESERVATION_USD = 0.000001;

// A failure that must stop the chain rather than move to the next provider: the gate, the budget, the caller's own abort and
// consent are the same for every provider, so retrying elsewhere would not help (or would bypass them).
const NO_FAILOVER = new Set(['ungated_model_input', 'budget_refused', 'budget_not_configured', 'reservation_limit', 'reservation_exceeded', 'input_limit', 'aborted',
  'invalid_gateway_config', 'gateway_busy', 'live_not_configured', 'unsupported_ai_task', 'CONSENT_REQUIRED']);

// G10: a provider failure worth one more try: a network error, a timeout, 408/429/5xx. Never a 4xx, a schema failure or a refusal (those have no status and
// are not retryable: the same input would fail the same way). The error text and the provider's own message are never read or kept.
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
export const RETRY_MIN_REMAINING_MS = 3000;
export function isTransientProviderError(error) {
  const status = [error?.statusCode, error?.status, error?.lastError?.statusCode, error?.cause?.statusCode].map(Number).find(Number.isInteger);
  if (status !== undefined) return status === 408 || status === 409 || status === 429 || status >= 500;
  const code = error?.code ?? error?.cause?.code;
  if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return true;
  return error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError';
}

function flagOn(env) { return env.CHAT_MODEL_ENABLED === 'true'; }

function reservationFor(route, limits) {
  if (route.status !== 'ready') return UNAVAILABLE_RESERVATION_USD;
  return ((limits.maxInputBytes * route.inputUsdPerMillion) + (limits.maxOutputTokens * route.outputUsdPerMillion)) / 1_000_000;
}

/** A per-household, per-day budget scope over the runtime-limits ledger (RuntimeLimitsRepository), or an in-memory one. */
export function createHouseholdDayBudget({ ledger = null, maxUsd, clock = () => new Date() } = {}) {
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw Object.assign(new Error('A per-household daily budget is required.'), { code: 'LIVE_AI_CONFIG_INVALID' });
  const memory = new Map();
  return householdId => {
    // model_budget_scopes.scope allows only [a-z0-9_.-]{1,64}: a household id ("household-<uuid>") with colons broke every live chat
    // call (CHECK 23514). The scope is a short digest of the id plus the UTC day, so it fits the column and names no household.
    const day = clock().toISOString().slice(0, 10);
    const scope = `chat.${createHash('sha256').update(String(householdId ?? 'none')).digest('hex').slice(0, 32)}.${day}`;
    if (ledger) return createLedgerScope(ledger, scope, maxUsd);
    // SCALE: per-process; the ledger variant above is the multi-machine one.
    if (!memory.has(scope)) memory.set(scope, createBudgetScope(maxUsd));
    return memory.get(scope);
  };
}

export function createChatModelGateway({ env = process.env, router, providerCalls = null, budgetFor, loadModel, createAgent, embedClientFor = null, limits = chatGatewayLimits(env), onEvent } = {}) {
  if (!router || typeof router.resolve !== 'function') throw new TypeError('A model router is required.');
  const enabled = flagOn(env);
  const runners = new Map();
  const pending = [];

  const runnerFor = route => {
    const key = `${route.provider}:${route.model}`;
    if (!runners.has(key) && route.sdk === 'voyage') {
      // Embeddings: the client is built by the composition root from the route (key and URL live under src/integrations).
      const client = embedClientFor?.(route);
      if (!client) return async () => ({ unavailable: true, provider: route.provider, model: route.model, reason: 'no_embed_client' });
      runners.set(key, createEmbedRunner({ client, provider: route.provider, model: route.model, inputUsdPerMillion: route.inputUsdPerMillion }));
    }
    if (!runners.has(key)) {
      runners.set(key, createAiSdkRunner({
        loadModel: loadModel ?? createProviderModelLoader({ provider: route.sdk, apiKey: route.apiKey }),
        provider: route.provider, model: route.model, modelVersion: route.modelVersion,
        inputUsdPerMillion: route.inputUsdPerMillion, outputUsdPerMillion: route.outputUsdPerMillion, createAgent,
        chatThinking: env.CHAT_MODEL_THINKING === 'default' ? 'default' : 'low',
      }));
    }
    return runners.get(key);
  };

  const liveRunner = async request => {
    // `request.provider` pins the attempt to one provider (callRouted); absent, the first ready route answers.
    // Route and runner setup happen before any dispatch: a throw here releases the reservation (modelDispatched: false).
    let runner;
    try {
      const route = router.resolve(request.task, request.provider ? { provider: request.provider } : undefined);
      if (route.status !== 'ready') return { unavailable: true, provider: route.provider, model: route.model, reason: route.reason };
      runner = runnerFor(route);
    } catch (error) {
      throw Object.assign(error !== null && typeof error === 'object' ? error : new Error('Model route setup failed before dispatch.', { cause: error }), { modelDispatched: false });
    }
    return runner(request);
  };

  const record = async event => {
    try { onEvent?.(event); } catch { /* telemetry must not affect a call */ }
    if (!providerCalls) return;
    try { await providerCalls.record(event); } catch { /* an audit write failure must not fail the household's answer; the digest is also on the event */ }
  };
  // The gateway's emit is synchronous; collect the row writes of a call and let `call` await them before it returns.
  // One gateway per distinct limit set, built on first use: the digest build has its own output and time limits; every other task keeps `limits`.
  const gateways = new Map();
  const limitsFor = task => (task === POLICY_DIGEST_BUILD_TASK ? { ...limits, ...digestGatewayLimits(env) } : limits);
  const gatewayFor = task => {
    const key = task === POLICY_DIGEST_BUILD_TASK ? 'digest' : 'default';
    if (!gateways.has(key)) {
      gateways.set(key, createModelGateway({
        mode: 'live', liveRunner,
        onEvent: event => { pending.push(record(event)); },
        limits: { ...limitsFor(task), maxRetries: 0, maxReservationUsd: 0.5 },
        repairChatAnswer: env.CHAT_ANSWER_REPAIR_ENABLED === 'true',
      }));
    }
    return gateways.get(key);
  };

  const unknownResult = (task, reason) => ({ output: unknownOutput(task), metadata: { contractVersion: AI_CONTRACT_VERSION, mode: 'live', provider: 'none', model: 'none', modelVersion: 'none', promptVersion: PROMPT_VERSION, inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0, latencyMs: 0, costUsd: 0, unavailableReason: reason } });

  const api = {
    enabled,
    /** Worst-case reservation (USD) of ONE call of `task` on `provider`, from the route rates and the task's limits (the amount the gateway reserves). */
    reservationUsd(task, provider = null) { return reservationFor(provider ? router.resolve(task, { provider }) : router.resolve(task), limitsFor(task)); },
    /** The dearest reservation across the ready routes of `task` (0 when none is ready). */
    worstReservationUsd(task) {
      return Math.max(0, ...(router.candidates?.(task) ?? []).map(({ provider }) => reservationFor(router.resolve(task, { provider }), limitsFor(task))));
    },
    /** The ready routes for `task` in failover order: [{ provider, model }] (no key, no rate, no SDK or not enabled: absent). */
    candidates(task) { return (router.candidates?.(task) ?? []).map(({ provider, model }) => ({ provider, model })); },
    /**
     * Failover chain (Gemini, then anthropic, openai, deepseek, kimi: MODEL_ROUTES). For each ready provider in order:
     * `authorize(provider)` must resolve the caller's current exact consent for THAT provider and re-check it (a non-null value, or null to skip
     * the provider: nothing is sent to it); then the gated input is dispatched to it alone. The chain moves on only when the provider answers
     * a typed unavailable or its call fails; a gate, budget, abort or consent failure stops it. Resolves the first answered call as
     * { output, metadata, authorization } (authorization = what `authorize` returned for the provider that answered), or a typed unknown.
     * `retryTransient` (G10, chat answers only) and `retrySchema` (R11, chat answers only) share ONE extra attempt in the whole call after a transient
     * (isTransientProviderError) or schema (providerErrorClass === 'schema') failure, only when `deadlineAt` (epoch ms) leaves more than RETRY_MIN_REMAINING_MS,
     * after `authorize` has re-checked consent for that provider (a refusal or a throw ends the chain as it does for a first attempt). The retry is a full
     * call: budget reservation, provider_calls row and cost count like any other. Optional `onAttemptError` receives closed failure metadata per failed attempt.
     */
    async callRouted({ task, input, householdId = null, signal, authorize, retryTransient = false, retrySchema = false, deadlineAt = null, onAttemptError = null } = {}) {
      if (typeof authorize !== 'function') throw new TypeError('authorize is required.');
      if (!GATEWAY_TASK_LIST.includes(task)) throw Object.assign(new Error(`Task ${task} is not a gateway task.`), { code: 'unsupported_ai_task' });
      if (!enabled) return unknownResult(task, 'flag_off');
      const candidates = router.candidates?.(task) ?? [];
      // No ready provider: one pinned-free call records the typed unavailable (reason, audit row) exactly as a single route does.
      if (candidates.length === 0) return api.call({ task, input, householdId, signal });
      let consentSkips = 0;
      let lastUnavailable = null;
      let lastError = null;
      let retriesLeft = retryTransient || retrySchema ? 1 : 0;
      let attempt = 0;
      // Real usage that failed calls reported (numbers only, settled by the gateway): returned on the failure or the answer so callers count it.
      const failedUsage = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
      const tally = error => {
        if (Number.isFinite(error?.usageCostUsd) && error.usageCostUsd >= 0) failedUsage.costUsd += error.usageCostUsd;
        for (const key of ['inputTokens', 'outputTokens']) if (Number.isInteger(error?.usageTokens?.[key]) && error.usageTokens[key] >= 0) failedUsage[key] += error.usageTokens[key];
      };
      const notifyAttemptError = (error, willRetry) => {
        if (typeof onAttemptError !== 'function') return;
        const errorCode = providerErrorCode(error);
        const payload = {
          attempt,
          errorClass: providerErrorClass(error),
          ...(errorCode ? { errorCode } : {}),
          ...(CHAT_SCHEMA_FIELDS.includes(error?.schemaField) ? { schemaField: error.schemaField } : {}),
          willRetry,
        };
        try { onAttemptError(payload); } catch { /* telemetry must not affect a call */ }
      };
      for (const route of candidates) {
        let authorization = await authorize(route.provider);
        if (authorization === null || authorization === undefined || authorization === false) { consentSkips += 1; continue; }
        for (;;) {
          attempt += 1;
          try {
            const result = await api.call({ task, input, householdId, signal, provider: route.provider });
            if (result.metadata.calls === 0) lastUnavailable = result;
            else return { ...result, authorization, ...(failedUsage.costUsd > 0 || failedUsage.inputTokens > 0 || failedUsage.outputTokens > 0 ? { failedUsage: { ...failedUsage } } : {}) };
            break;
          } catch (error) {
            tally(error);
            if (signal?.aborted || NO_FAILOVER.has(error?.code)) throw Object.assign(error, { failedUsage: { ...failedUsage } });
            lastError = error;
            const timeLeft = deadlineAt === null ? Infinity : deadlineAt - Date.now();
            const retryable = (retryTransient && isTransientProviderError(error)) || (retrySchema && providerErrorClass(error) === 'schema');
            const canRetry = retriesLeft > 0 && retryable && timeLeft > RETRY_MIN_REMAINING_MS;
            let again = null;
            if (canRetry) {
              try { again = await authorize(route.provider); }
              catch (authError) { notifyAttemptError(error, false); throw authError; }
            }
            const willRetry = canRetry && again !== null && again !== undefined && again !== false;
            notifyAttemptError(error, willRetry);
            if (!willRetry) break;
            retriesLeft -= 1;
            authorization = again;
          }
        }
      }
      // Every consented provider failed: a typed failure (never the provider's own message), so the caller falls back to its deterministic path.
      if (lastError) {
        const errorCode = providerErrorCode(lastError);
        throw Object.assign(new Error('Every routed model provider failed.'), { code: 'provider_failure', errorClass: providerErrorClass(lastError), ...(errorCode ? { errorCode } : {}), ...(CHAT_SCHEMA_FIELDS.includes(lastError?.schemaField) ? { schemaField: lastError.schemaField } : {}), failedUsage });
      }
      return lastUnavailable ?? unknownResult(task, 'consent_required');
    },
    /** call({ task, input, householdId, signal }) -> { output, metadata }. `input` must be a sealed model input for `task`. */
    async call({ task, input, householdId = null, signal, provider = null } = {}) {
      if (!GATEWAY_TASK_LIST.includes(task)) throw Object.assign(new Error(`Task ${task} is not a gateway task.`), { code: 'unsupported_ai_task' });
      if (!enabled) return unknownResult(task, 'flag_off');
      const route = provider ? router.resolve(task, { provider }) : router.resolve(task);
      const budget = budgetFor ? budgetFor(householdId) : undefined;
      try {
        return await gatewayFor(task).execute({
          task, input, householdId, signal, budget,
          reservationUsd: reservationFor(route, limitsFor(task)), provider: route.provider, model: route.model,
        });
      } finally {
        const writes = pending.splice(0);
        await Promise.all(writes);
      }
    },
  };
  return Object.freeze(api);
}
