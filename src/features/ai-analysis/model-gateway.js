import { createHash } from 'node:crypto';
import { providerErrorClass } from './provider-error-class.js';

// Codes this gateway throws itself; any other error code comes from a provider and is reduced to a closed class.
const GATEWAY_OUTCOME_CODES = new Set(['aborted', 'budget_not_configured', 'budget_refused', 'fixture_missing', 'gateway_busy', 'input_limit', 'invalid_gateway_config', 'invalid_model_result', 'live_not_configured', 'reservation_exceeded', 'reservation_limit', 'ungated_model_input']);
import { unknownOutput } from './gateway-contract.js';
import { buildPromptContract, PROMPT_VERSION } from './prompts.js';
import { TASK_OUTPUT_SCHEMAS, repairChatAnswerSentences, trimChatEvidence, validateTaskOutput } from './schemas.js';
import { assertModelTask } from './responsibility-matrix.js';
import { AI_CONTRACT_VERSION } from './responsibility-matrix.js';
import { isSealedModelInput, sealedInputCounts } from './privacy-evidence-gate.js';

const DEFAULT_LIMITS = Object.freeze({ maxInputBytes: 48_000, maxOutputTokens: 1_500, timeoutMs: 30_000, maxRetries: 0, maxReservationUsd: 0.05, maxConcurrentCalls: 3 });

// A dispatched call always sends a non-empty prompt, so a real reading has inputTokens > 0. {0,0}, {0,n} or missing counts mean "usage unknown".
function billedUsage(tokens) {
  return tokens !== null && typeof tokens === 'object' && Number.isInteger(tokens.inputTokens) && Number.isInteger(tokens.outputTokens)
    && tokens.inputTokens > 0 && tokens.outputTokens >= 0;
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

// Registry of the requests this module hands to a provider runner. Private: only `isGatewayRequest` reads it.
const GATEWAY_REQUESTS = new WeakSet();
// Opaque turn id shape (same as the chat API id and provider_calls_turn_id_shape); anything else is dropped, never audited.
const TURN_ID = /^[A-Za-z0-9_.:-]{1,100}$/;

/** True only for a request object built by the gateway's live path after the sealed-input check. */
export function isGatewayRequest(request) {
  return request !== null && typeof request === 'object' && GATEWAY_REQUESTS.has(request);
}

/** Throws `ungated_model_input` unless `input` was minted by the privacy gate for this exact task. The one check every gateway call makes first. */
export function assertGatewayInput(task, input) {
  if (!isSealedModelInput(input, task)) fail('ungated_model_input', 'Model input did not come from the privacy gate.');
}

function positiveNumber(value, label, { allowZero = false } = {}) {
  if (!Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) fail('invalid_gateway_config', `${label} is invalid.`);
}

function limitsWithDefaults(limits) {
  const value = { ...DEFAULT_LIMITS, ...limits };
  positiveNumber(value.maxInputBytes, 'maxInputBytes');
  positiveNumber(value.maxOutputTokens, 'maxOutputTokens');
  positiveNumber(value.timeoutMs, 'timeoutMs');
  if (!Number.isInteger(value.maxRetries) || value.maxRetries < 0 || value.maxRetries > 2) fail('invalid_gateway_config', 'maxRetries must be between zero and two.');
  if (!Number.isInteger(value.maxConcurrentCalls) || value.maxConcurrentCalls < 1 || value.maxConcurrentCalls > 8) fail('invalid_gateway_config', 'maxConcurrentCalls must be between one and eight.');
  positiveNumber(value.maxReservationUsd, 'maxReservationUsd', { allowZero: true });
  // How long a call may wait for a free slot before it answers `gateway_busy` (null: wait as long as it takes, as before).
  if (value.queueTimeoutMs !== undefined && value.queueTimeoutMs !== null) positiveNumber(value.queueTimeoutMs, 'queueTimeoutMs');
  return Object.freeze(value);
}

function validateExecutionResult(result, request, mode, { repairChatAnswer = false } = {}) {
  if (!result || typeof result !== 'object') fail('invalid_model_result', 'Model gateway returned no result.');
  const metadata = result.metadata;
  if (!metadata || typeof metadata.provider !== 'string' || typeof metadata.model !== 'string' || typeof metadata.modelVersion !== 'string') {
    fail('invalid_model_result', 'Provider, model and model version must be recorded.');
  }
  if (metadata.contractVersion !== AI_CONTRACT_VERSION || metadata.promptVersion !== PROMPT_VERSION || metadata.mode !== mode) fail('invalid_model_result', 'Contract, prompt version or execution mode is not recorded correctly.');
  if (![metadata.inputTokens, metadata.outputTokens, metadata.totalTokens, metadata.calls].every(value => Number.isInteger(value) && value >= 0)) fail('invalid_model_result', 'Token and call metrics must be recorded.');
  if (metadata.totalTokens !== metadata.inputTokens + metadata.outputTokens) fail('invalid_model_result', 'Token totals are inconsistent.');
  if ((mode === 'live' && metadata.calls < 1) || (mode === 'fixture' && metadata.calls !== 0)) fail('invalid_model_result', 'Call count does not match execution mode.');
  if (!Number.isFinite(metadata.latencyMs) || metadata.latencyMs < 0) fail('invalid_model_result', 'Latency must be recorded.');
  if (!Number.isFinite(metadata.costUsd) || metadata.costUsd < 0) fail('invalid_model_result', 'Actual model cost must be recorded.');
  if (mode === 'fixture' && (metadata.inputTokens !== 0 || metadata.outputTokens !== 0 || metadata.costUsd !== 0)) fail('invalid_model_result', 'Fixture execution cannot report provider usage or cost.');
  try {
    // Flag-gated: a chat answer whose extra sentences carry no condition is trimmed to its first two sentences before validation (see schemas.js).
    const trimmed = request.task === 'chat_answer' ? trimChatEvidence(result.output, request.input?.payload?.facts) : null;
    const output = trimmed ?? result.output;
    const repaired = repairChatAnswer && request.task === 'chat_answer' ? repairChatAnswerSentences(output) : null;
    if (repaired) return { output: validateTaskOutput(request.task, repaired, request.input), metadata: { ...structuredClone(metadata), outputRepair: trimmed ? 'evidence_bounds+answer_sentences' : 'answer_sentences' } };
    return { output: validateTaskOutput(request.task, output, request.input), metadata: { ...structuredClone(metadata), ...(trimmed ? { outputRepair: 'evidence_bounds' } : {}) } };
  } catch (error) {
    // The provider answered and billed; the metadata passed the checks above, so carry its real cost on the reject for the settle in `execute`.
    if (mode === 'live' && error && typeof error === 'object' && !Number.isFinite(error.usageCostUsd)) {
      error.usageCostUsd = metadata.costUsd;
      error.usageTokens = { inputTokens: metadata.inputTokens, outputTokens: metadata.outputTokens };
    }
    throw error;
  }
}

// `onEvent` (optional) hears one metadata-only event per live call: { task, outcome, latencyMs, dispatched, inputTokens,
// outputTokens, costUsd } plus, once the input is known to be sealed, the counts-only gate summary { gateVersion,
// gatedSlots, placeholders, reasonCodes, gatedBytes }, and once the prompt is built its version label (promptVersion), plus `turnId` when the caller passed one (an opaque id). It never receives prompt or output text, digests,
// reason codes or placeholder kinds, and a throwing listener cannot affect the call.
// A provider runner that cannot call out (no key, no SDK, flag off, no route) returns `{ unavailable: true, provider, model,
// reason }` instead of throwing. The gateway turns it into the task's typed unknown output: nothing was dispatched, the
// reservation is released and the metadata records zero calls and zero cost.
function unavailableResult(task, runnerResult, input) {
  const output = validateTaskOutput(task, unknownOutput(task), input);
  return {
    output,
    metadata: {
      contractVersion: AI_CONTRACT_VERSION, mode: 'live', provider: String(runnerResult.provider ?? 'none'), model: String(runnerResult.model ?? 'none'),
      modelVersion: String(runnerResult.model ?? 'none'), promptVersion: PROMPT_VERSION, inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0,
      latencyMs: 0, costUsd: 0, unavailableReason: String(runnerResult.reason ?? 'unavailable'),
    },
  };
}

export function createModelGateway({ mode, liveRunner, fixtures = {}, budget: gatewayBudget, limits, onEvent, repairChatAnswer = false } = {}) {
  if (!['fixture', 'live'].includes(mode)) fail('invalid_gateway_config', 'Choose fixture or live mode explicitly.');
  if (mode === 'live' && typeof liveRunner !== 'function') fail('live_not_configured', 'Live mode needs an explicit model runner.');
  const bounded = limitsWithDefaults(limits);
  const emit = event => { try { onEvent?.(event); } catch { /* telemetry must not affect a model call */ } };
  let activeCalls = 0;
  const waiters = [];
  const acquire = async signal => {
    if (signal?.aborted) fail('aborted', 'AI task was cancelled before execution.');
    if (activeCalls < bounded.maxConcurrentCalls) { activeCalls += 1; return; }
    await new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal };
      entry.abort = () => {
        const index = waiters.indexOf(entry);
        if (index >= 0) waiters.splice(index, 1);
        clearTimeout(entry.timer);
        reject(Object.assign(new Error('AI task was cancelled while queued.'), { code: 'aborted' }));
      };
      signal?.addEventListener('abort', entry.abort, { once: true });
      if (bounded.queueTimeoutMs) {
        entry.timer = setTimeout(() => {
          const index = waiters.indexOf(entry);
          if (index < 0) return;
          waiters.splice(index, 1);
          signal?.removeEventListener('abort', entry.abort);
          reject(Object.assign(new Error('Too many AI tasks are running; try again in a moment.'), { code: 'gateway_busy' }));
        }, bounded.queueTimeoutMs);
        entry.timer.unref?.();
      }
      waiters.push(entry);
    });
  };
  const release = () => {
    const next = waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.signal?.removeEventListener('abort', next.abort);
      next.resolve();
    } else activeCalls -= 1;
  };

  return Object.freeze({
    mode,
    limits: bounded,
    async execute({ task, input, reservationUsd, signal, householdId = null, turnId = null, provider = null, model = null, budget: callBudget } = {}) {
      // A per-call budget scope (per household per day) overrides the gateway-wide one.
      const budget = callBudget ?? gatewayBudget;
      assertModelTask(task);
      const caller = { ...(householdId ? { householdId } : {}), ...(typeof turnId === 'string' && TURN_ID.test(turnId) ? { turnId } : {}), ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
      // Only an input minted by the privacy gate for this exact task reaches a reservation, a prompt or a
      // provider. Enforced in fixture mode as well, so tests prove the seal too.
      try {
        assertGatewayInput(task, input);
      } catch (error) {
        emit({ task, outcome: 'ungated_model_input', latencyMs: 0, dispatched: false, inputTokens: 0, outputTokens: 0, costUsd: 0, ...caller });
        throw error;
      }
      const gate = sealedInputCounts(input);
      positiveNumber(reservationUsd, 'reservationUsd', { allowZero: mode === 'fixture' });
      if (reservationUsd > bounded.maxReservationUsd) fail('reservation_limit', 'Request exceeds the per-call cost reservation limit.');
      const contract = buildPromptContract(task, input);
      // Digest of the redacted outbound payload (never the payload itself) for the provider_calls audit row.
      const payloadSha256 = createHash('sha256').update(`${contract.system}\n${contract.evidence}`).digest('hex');
      // promptVersion: the per-purpose prompt version label (prompt-pack.js), never prompt text.
      const audit = { ...caller, payloadSha256, promptVersion: contract.purposeVersion };
      if (Buffer.byteLength(contract.evidence, 'utf8') > bounded.maxInputBytes) fail('input_limit', 'Prompt evidence exceeds the gateway limit.');
      if (signal?.aborted) fail('aborted', 'AI task was cancelled before execution.');
      if (mode === 'live') {
        if (!budget || typeof budget.reserve !== 'function' || typeof budget.settle !== 'function') fail('budget_not_configured', 'Live mode needs a reservation ledger.');
        const reservation = await budget.reserve(reservationUsd, { task, promptVersion: PROMPT_VERSION });
        if (!reservation) {
          emit({ task, outcome: 'budget_refused', latencyMs: 0, dispatched: false, inputTokens: 0, outputTokens: 0, costUsd: 0, ...gate, ...audit });
          fail('budget_refused', 'The budget ledger refused this model call.');
        }
        const startedAt = Date.now();
        const timeoutSignal = AbortSignal.timeout(bounded.timeoutMs);
        const abortSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        let result;
        let acquired = false;
        let request = null;
        try {
          await acquire(abortSignal);
          acquired = true;
          request = {
            task,
            provider: provider ?? null,
            input: structuredClone(input),
            prompt: contract,
            outputSchema: TASK_OUTPUT_SCHEMAS[task],
            maxOutputTokens: bounded.maxOutputTokens,
            maxRetries: bounded.maxRetries,
            abortSignal,
            reservation: structuredClone(reservation),
          };
          // The provider runner accepts only a request built here, after the seal check (see isGatewayRequest).
          GATEWAY_REQUESTS.add(request);
          const raw = await liveRunner(request);
          if (raw?.unavailable === true) {
            const unavailable = unavailableResult(task, raw, input);
            emit({ task, outcome: 'provider_unavailable', latencyMs: 0, dispatched: false, inputTokens: 0, outputTokens: 0, costUsd: 0, reason: unavailable.metadata.unavailableReason, ...gate, ...audit, provider: unavailable.metadata.provider, model: unavailable.metadata.model });
            await budget.settle(reservation, 0);
            return { ...unavailable, reservation: structuredClone(reservation) };
          }
          result = validateExecutionResult(raw, { task, input }, mode, { repairChatAnswer });
        } catch (error) {
          // A call that never reached the provider (no concurrency slot, or the
          // runner refused it before dispatch) releases its reservation; any
          // other failure keeps it reserved, since the provider may have charged.
          const dispatched = acquired && error?.modelDispatched !== false;
          // Settle order, one budget.settle call each:
          // (i) the failure reports a real reading (input tokens > 0, see billedUsage): settle at that cost. A reported cost above the reservation is
          //     settled at the reservation (the ledger never books more than it reserved), the real tokens and cost go on the audit row, and the call
          //     ends as reservation_exceeded (as the success path does): further paid work must stop.
          // (ii) dispatched, but usage is zero, partial or missing (a zero reading is "unknown", never "free"), and the runner set a dispatch ceiling on
          //     the request (bytes sent x rates + output cap + thinking allowance): settle at the larger of the ceiling and any reported cost, capped at
          //     the reservation. An estimate is never reservation_exceeded.
          // (iii) otherwise a dispatched failure stays reserved (the provider may have charged) and an undispatched one is released.
          const cost = dispatched && Number.isFinite(error?.usageCostUsd) && error.usageCostUsd >= 0 ? error.usageCostUsd : null;
          const billed = cost !== null && billedUsage(error?.usageTokens);
          const over = cost !== null && cost > reservation.amountUsd;
          const tokens = billed ? error.usageTokens : { inputTokens: 0, outputTokens: 0 };
          emit({ task, outcome: over ? 'reservation_exceeded' : GATEWAY_OUTCOME_CODES.has(error?.code) ? error.code : `provider_${providerErrorClass(error)}`, latencyMs: Date.now() - startedAt, dispatched, inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, costUsd: cost ?? 0, ...gate, ...audit });
          const ceiling = request?.dispatchCeilingUsd;
          if (over) await budget.settle(reservation, reservation.amountUsd);
          else if (billed) await budget.settle(reservation, cost);
          else if (dispatched && Number.isFinite(ceiling) && ceiling > 0) await budget.settle(reservation, Math.min(Math.max(ceiling, cost ?? 0), reservation.amountUsd));
          else await budget.settle(reservation, dispatched ? null : 0, { failed: dispatched });
          if (over) throw Object.assign(new Error('Actual model cost exceeded the reserved amount. Further paid work must stop.'), { code: 'reservation_exceeded', usageCostUsd: cost, usageTokens: error.usageTokens });
          throw error;
        } finally {
          if (acquired) release();
        }
        emit({ task, outcome: 'ok', latencyMs: result.metadata.latencyMs, dispatched: true, inputTokens: result.metadata.inputTokens, outputTokens: result.metadata.outputTokens, costUsd: result.metadata.costUsd, ...gate, ...audit, provider: result.metadata.provider, model: result.metadata.model });
        // Success path: books the reported cost, but never below the ceiling estimate when the reading is not a real one.
        const okCeiling = request?.dispatchCeilingUsd;
        const estimateUsd = Number.isFinite(okCeiling) && okCeiling > 0 ? Math.min(okCeiling, reservation.amountUsd) : reservation.amountUsd;
        const bookedUsd = billedUsage(result.metadata) ? result.metadata.costUsd : Math.max(result.metadata.costUsd, estimateUsd);
        await budget.settle(reservation, bookedUsd);
        if (result.metadata.costUsd > reservation.amountUsd) fail('reservation_exceeded', 'Actual model cost exceeded the reserved amount. Further paid work must stop.');
        return { ...result, reservation: structuredClone(reservation) };
      }

      const fixture = fixtures[task];
      if (!fixture) fail('fixture_missing', `No fixture exists for ${task}. Live mode is not used as fallback.`);
      return validateExecutionResult(typeof fixture === 'function' ? await fixture({ task, input: structuredClone(input), prompt: contract }) : fixture, { task, input }, mode);
    },
  });
}

export function createMemoryBudget(maxUsd) {
  positiveNumber(maxUsd, 'maxUsd', { allowZero: true });
  let reserved = 0;
  let spent = 0;
  let sequence = 0;
  // Open reservation ids and the amount each really holds. Same semantics as the PostgreSQL ledger (UPDATE ... WHERE state = 'reserved'): a repeat
  // or unknown id changes nothing, and the stored amount is released, never the amount the caller passes back.
  const open = new Map();
  return Object.freeze({
    async reserve(amount, metadata) {
      if (spent + reserved + amount > maxUsd) return null;
      reserved += amount;
      sequence += 1;
      const id = `reservation-${sequence}`;
      open.set(id, amount);
      return { id, amountUsd: amount, metadata: structuredClone(metadata) };
    },
    async settle(reservation, actualCostUsd, { failed = false } = {}) {
      if (failed || actualCostUsd === null) return false;
      positiveNumber(actualCostUsd, 'actualCostUsd', { allowZero: true });
      const amount = open.get(reservation?.id);
      if (amount === undefined) return false;
      open.delete(reservation.id);
      reserved -= amount;
      spent += actualCostUsd;
      return true;
    },
    snapshot() { return { maxUsd, reservedUsd: reserved, spentUsd: spent, availableUsd: maxUsd - reserved - spent }; },
  });
}
