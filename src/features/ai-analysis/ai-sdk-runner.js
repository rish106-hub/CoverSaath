import { ToolLoopAgent, Output, isStepCount, jsonSchema } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createMoonshotAI } from '@ai-sdk/moonshotai';
import { PROMPT_VERSION } from './prompts.js';
import { AI_CONTRACT_VERSION } from './responsibility-matrix.js';
import { isGatewayRequest } from './model-gateway.js';
import { providerOptionsFor, samplingFor } from './prompt-pack.js';

// The only place a provider SDK is constructed (check:architecture: only this file may import `ai` or `@ai-sdk/*`).
// SDK-backed providers only (anthropic, google, openai, deepseek, moonshotai). Which of them may be called is decided by the router
// (MODEL_PROVIDERS, key, rates) and the caller's per-provider consent, never here. deepseek and moonshotai are China-hosted: FOR LEGAL REVIEW.
// The key is passed in by the caller from the environment; it is never read here.
const SDK_FACTORIES = Object.freeze({
  anthropic: apiKey => createAnthropic({ apiKey }),
  google: apiKey => createGoogleGenerativeAI({ apiKey }),
  openai: apiKey => createOpenAI({ apiKey }),
  deepseek: apiKey => createDeepSeek({ apiKey }),
  moonshotai: apiKey => createMoonshotAI({ apiKey }),
});

export function createProviderModelLoader({ provider, apiKey } = {}) {
  // Built on first use, as the previous inline loaders were.
  let client;
  return async ({ model }) => {
    const factory = SDK_FACTORIES[provider];
    if (!factory) throw Object.assign(new TypeError(`No SDK adapter for provider ${provider}.`), { code: 'provider_sdk_missing', modelDispatched: false });
    if (typeof apiKey !== 'string' || !apiKey) throw Object.assign(new TypeError('A provider key is required.'), { code: 'provider_key_missing', modelDispatched: false });
    client ||= factory(apiKey);
    return client(model);
  };
}

// Bytes added on top of system, evidence and schema for message framing; bytes are counted as tokens, the same worst-case assumption `reservationFor` makes.
export const DISPATCH_CEILING_OVERHEAD_BYTES = 512;

/**
 * The most a dispatched call could have been billed for the bytes really sent: input units at the input rate plus the full output cap at the
 * output rate, times the attempts the SDK may make. Used to settle a failed call that reported no usage, so a hold never stays reserved forever.
 * `thinkingAllowanceTokens` is added to the output cap and billed at the output rate: thinking is documented to sit inside maxOutputTokens, but no
 * billing data has confirmed it, so the ceiling over-books rather than under-books (default 0 keeps the plain formula).
 * Pure; never reads or returns prompt text.
 */
export function dispatchCeilingUsd({ prompt, outputSchema, maxOutputTokens, maxRetries = 0, thinkingAllowanceTokens = 0, inputUsdPerMillion, outputUsdPerMillion }) {
  const inputUnits = Buffer.byteLength(prompt.system, 'utf8') + Buffer.byteLength(prompt.evidence, 'utf8')
    + Buffer.byteLength(JSON.stringify(outputSchema ?? {}), 'utf8') + DISPATCH_CEILING_OVERHEAD_BYTES;
  return (((inputUnits * inputUsdPerMillion) + ((maxOutputTokens + thinkingAllowanceTokens) * outputUsdPerMillion)) * (1 + maxRetries)) / 1_000_000;
}

/** Thinking tokens the ceiling allows on top of maxOutputTokens: the numeric thinkingBudget actually sent (Gemini 2.5), else the full output cap. */
export function thinkingAllowanceTokens({ providerOptions, maxOutputTokens }) {
  const budget = providerOptions?.google?.thinkingConfig?.thinkingBudget;
  return Number.isInteger(budget) && budget >= 0 ? budget : maxOutputTokens;
}

function rate(value, label) {
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${label} must be a verified positive rate.`);
  return value;
}

export function createAiSdkRunner({ loadModel, provider, model, modelVersion, inputUsdPerMillion, outputUsdPerMillion, createAgent = settings => new ToolLoopAgent(settings), chatThinking = 'low' } = {}) {
  if (typeof loadModel !== 'function') throw new TypeError('loadModel is required.');
  for (const [label, value] of Object.entries({ provider, model, modelVersion })) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} is required.`);
  }
  const inputRate = rate(inputUsdPerMillion, 'inputUsdPerMillion');
  const outputRate = rate(outputUsdPerMillion, 'outputUsdPerMillion');

  return async function runWithAiSdk(request) {
    // A provider call is made only for a request the gateway built after its sealed-input check (ADR 0017). Handing the
    // runner a hand-made request, from any module that managed to build one, fails here before the model is loaded.
    if (!isGatewayRequest(request)) throw Object.assign(new Error('Model input did not come from the privacy gate.'), { code: 'ungated_model_input', modelDispatched: false });
    const { task, prompt, outputSchema, maxOutputTokens, maxRetries, abortSignal } = request;
    const startedAt = Date.now();
    let agent;
    // Pre-dispatch block: nothing in here reaches the provider. A throw releases the reservation (modelDispatched: false).
    try {
      const providerOptions = providerOptionsFor(provider, task, { chatThinking, model });
      const languageModel = await loadModel({ provider, model, modelVersion });
      agent = createAgent({
        id: `knowvia-${task}`,
        model: languageModel,
        instructions: prompt.system,
        tools: {},
        stopWhen: isStepCount(1),
        maxOutputTokens,
        maxRetries,
        // Lowest sampling temperature the provider accepts (prompt-pack.js): grounded extraction, not creative text.
        ...samplingFor(provider),
        // Gemini thinking control (prompt-pack.js providerOptionsFor, chosen by model family): thinking tokens count against maxOutputTokens.
        ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
        output: Output.object({ schema: jsonSchema(outputSchema) }),
      });
      // The ceiling rides on this per-call request, never on the error: one abort reason object can be thrown by several in-flight calls,
      // so a field on it would be last-write-wins and could under-count. It is not usage, so it stays out of usageCostUsd / usageTokens.
      request.dispatchCeilingUsd = dispatchCeilingUsd({
        prompt,
        outputSchema,
        maxOutputTokens,
        maxRetries,
        thinkingAllowanceTokens: thinkingAllowanceTokens({ providerOptions, maxOutputTokens }),
        inputUsdPerMillion: inputRate,
        outputUsdPerMillion: outputRate,
      });
      // An abort that landed during setup (for example while loadModel was pending) means generate is never called, so nothing was sent
      // and the hold is released. The tag goes on a fresh error, never on the abort reason: one reason object is shared by every call on
      // the signal, and a tag on it would make calls that did dispatch look undispatched and release a hold the provider may have charged.
      if (abortSignal?.aborted) {
        const reason = abortSignal.reason;
        throw Object.assign(new Error('Model call aborted before dispatch.', { cause: reason }), {
          name: typeof reason?.name === 'string' ? reason.name : 'AbortError',
          ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
        });
      }
    } catch (error) {
      throw Object.assign(error !== null && typeof error === 'object' ? error : new Error('Model setup failed before dispatch.', { cause: error }), { modelDispatched: false });
    }
    let result;
    try {
      result = await agent.generate({ prompt: prompt.evidence, abortSignal });
    } catch (error) {
      // NoObjectGeneratedError carries the provider's usage: expose the real cost (numbers only) so the gateway can settle the call at it.
      // totalUsage sums every step of a multi-step call, so it is preferred when present; usage is the last step only. Both are numbers.
      const valid = u => [u?.inputTokens, u?.outputTokens].every(value => Number.isInteger(value) && value >= 0);
      const used = [error?.totalUsage, error?.usage].find(valid);
      if (error && typeof error === 'object' && used) {
        error.usageTokens = { inputTokens: used.inputTokens, outputTokens: used.outputTokens };
        error.usageCostUsd = ((used.inputTokens * inputRate) + (used.outputTokens * outputRate)) / 1_000_000;
      }
      throw error;
    }
    const inputTokens = result.totalUsage?.inputTokens;
    const outputTokens = result.totalUsage?.outputTokens;
    if (![inputTokens, outputTokens].every(value => Number.isInteger(value) && value >= 0)) {
      throw Object.assign(new Error('Provider usage is missing.'), { code: 'usage_unknown' });
    }
    return {
      output: result.output,
      metadata: {
        contractVersion: AI_CONTRACT_VERSION,
        mode: 'live',
        provider,
        model,
        modelVersion,
        promptVersion: PROMPT_VERSION,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        calls: 1,
        latencyMs: Date.now() - startedAt,
        costUsd: ((inputTokens * inputRate) + (outputTokens * outputRate)) / 1_000_000,
      },
    };
  };
}
