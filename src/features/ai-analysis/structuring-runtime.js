import { createAiSdkRunner, createProviderModelLoader, dispatchCeilingUsd } from './ai-sdk-runner.js';
import { createModelGateway } from './model-gateway.js';
import { createBudgetScope, createRunBudget, positive, readConfig } from './live-coverage-runtime.js';
import { isStructuringTask } from './structuring-contract.js';
import { buildPromptContract } from './prompts.js';
import { TASK_OUTPUT_SCHEMAS } from './schemas.js';

// Live model calls for policy structuring go only through the model gateway: task allowlist,
// prompt contract, input cap, budget reservation per call, concurrency, timeout and output shape check.
// Every call is preceded by the caller's document-specific consent check; a refused check is marked as
// never dispatched so its reservation is released. Chunk text reaches this module as a sealed model input
// (sealModelInput): the gateway refuses anything else. Quotes are checked against the gated text by the validator.
export const STRUCTURING_GATEWAY_LIMITS = Object.freeze({
  maxInputBytes: 64_000, maxOutputTokens: 16_000, timeoutMs: 240_000, maxConcurrentCalls: 1,
});

function readStructuringConfig(env) {
  const base = readConfig(env);
  const maxInputBytes = positive(env.STRUCTURING_MAX_INPUT_BYTES ?? STRUCTURING_GATEWAY_LIMITS.maxInputBytes, 'STRUCTURING_MAX_INPUT_BYTES', { max: 96_000, integer: true });
  const maxOutputTokens = positive(env.STRUCTURING_MAX_OUTPUT_TOKENS ?? STRUCTURING_GATEWAY_LIMITS.maxOutputTokens, 'STRUCTURING_MAX_OUTPUT_TOKENS', { max: 32_000, integer: true });
  const timeoutMs = positive(env.STRUCTURING_TIMEOUT_MS ?? STRUCTURING_GATEWAY_LIMITS.timeoutMs, 'STRUCTURING_TIMEOUT_MS', { max: 300_000, integer: true });
  // Bytes stand in for input tokens (one token is at least one byte), so this is an upper bound. It is the per-call ceiling
  // (gateway maxReservationUsd and the startup check below); each call reserves structuringReservationUsd, never more than this.
  const reservationUsd = ((maxInputBytes * base.inputRate) + (maxOutputTokens * base.outputRate)) / 1_000_000;
  if (reservationUsd > base.runBudgetUsd) {
    throw Object.assign(new Error('Per-call reservation exceeds the run budget.'), { code: 'LIVE_AI_CONFIG_INVALID', statusCode: 503 });
  }
  return Object.freeze({ ...base, maxInputBytes, maxOutputTokens, timeoutMs, reservationUsd });
}

/**
 * The per-call budget reservation: the bytes really sent x the input rate plus the output cap x the output rate. It is an upper
 * bound of the cost the runner computes, because bytes >= tokens and thinking tokens sit inside maxOutputTokens (ai-sdk-runner.js).
 * It is capped at the config amount. The gateway checks the seal before it reads this amount, so an unsealed input is still refused as ungated_model_input.
 * Never throws.
 */
export function structuringReservationUsd({ task, input, config }) {
  try {
    const sized = dispatchCeilingUsd({
      prompt: buildPromptContract(task, input), outputSchema: TASK_OUTPUT_SCHEMAS[task], maxOutputTokens: config.maxOutputTokens,
      maxRetries: 0, thinkingAllowanceTokens: 0, inputUsdPerMillion: config.inputRate, outputUsdPerMillion: config.outputRate,
    });
    if (!Number.isFinite(sized) || sized <= 0) return config.reservationUsd;
    return Math.min(config.reservationUsd, sized);
  } catch {
    return config.reservationUsd;
  }
}

/**
 * Returns createCall({ consentCheck, onCall }) => call({ task, input }) => { json, usage, costUsd }, with
 * call.maxInputBytes set to the gateway input limit.
 * One run budget per createCall (one document run); the project budget is shared with live analysis when
 * `projectBudget` (createSharedProjectBudget) is passed, else one per factory. onCall receives
 * counts only (task, tokens, cost, outcome), never prompts or output.
 */
export function createStructuringModelCallFactory({ env = process.env, loadModel, createAgent, projectBudget, onProviderEvent } = {}) {
  let project;
  return ({ consentCheck, onCall = () => {} } = {}) => {
    if (typeof consentCheck !== 'function') {
      throw Object.assign(new Error('A consent check is required for live model dispatch.'), { code: 'LIVE_AI_CONFIG_INVALID', statusCode: 503 });
    }
    const config = readStructuringConfig(env);
    project ||= projectBudget ? projectBudget.get(config.projectBudgetUsd) : createBudgetScope(config.projectBudgetUsd);
    const modelRunner = createAiSdkRunner({
      loadModel: loadModel ?? createProviderModelLoader({ provider: 'google', apiKey: config.apiKey }),
      provider: 'google', model: config.model, modelVersion: config.modelVersion,
      inputUsdPerMillion: config.inputRate, outputUsdPerMillion: config.outputRate, createAgent,
    });
    const runner = async request => {
      try {
        await consentCheck();
      } catch (error) {
        throw Object.assign(error, { modelDispatched: false });
      }
      return modelRunner(request);
    };
    const gateway = createModelGateway({
      mode: 'live', liveRunner: runner, budget: createRunBudget(config.runBudgetUsd, project), onEvent: onProviderEvent,
      limits: {
        maxInputBytes: config.maxInputBytes, maxOutputTokens: config.maxOutputTokens, timeoutMs: config.timeoutMs,
        maxRetries: 0, maxReservationUsd: config.reservationUsd, maxConcurrentCalls: STRUCTURING_GATEWAY_LIMITS.maxConcurrentCalls,
      },
    });
    // maxInputBytes is stated on the call so callers derive their payload budgets from the real gateway limit.
    return Object.assign(async ({ task, input }) => {
      if (!isStructuringTask(task)) throw Object.assign(new Error('Not a structuring task.'), { code: 'unsupported_ai_task' });
      let result;
      try {
        // `input` is the sealed { payload } envelope from sealModelInput, passed on untouched: re-wrapping would drop the seal.
        result = await gateway.execute({ task, input, reservationUsd: structuringReservationUsd({ task, input, config }) });
      } catch (error) {
        onCall({ task, outcome: error?.code ?? 'error', inputTokens: 0, outputTokens: 0, costUsd: 0 });
        throw error;
      }
      const { inputTokens, outputTokens, costUsd } = result.metadata;
      onCall({ task, outcome: 'ok', inputTokens, outputTokens, costUsd });
      return { json: result.output, usage: { inputTokens, outputTokens }, costUsd };
    }, { maxInputBytes: config.maxInputBytes });
  };
}
