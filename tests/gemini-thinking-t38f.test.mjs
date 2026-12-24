// T3.8f: Gemini 2.5 models take thinkingBudget (never thinkingLevel); other Gemini models and providers keep their old options.
// Pure: no provider call, no database. Exists because 2.5 Flash ignored thinkingLevel, so the router and answers ran with
// dynamic thinking, timed out and had their JSON cut short inside maxOutputTokens.
import assert from 'node:assert/strict';
import test from 'node:test';
import { GATEWAY_TASKS } from '../src/features/ai-analysis/responsibility-matrix.js';
import { createMemoryBudget, createModelGateway } from '../src/features/ai-analysis/index.js';
import { createAiSdkRunner } from '../src/features/ai-analysis/ai-sdk-runner.js';
import { CHAT_INTENTS } from '../src/features/ai-analysis/gateway-contract.js';
import { gateText, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { providerOptionsFor } from '../src/features/ai-analysis/prompt-pack.js';

const FLASH_25 = 'gemini-2.5-flash';
const budget = value => ({ google: { thinkingConfig: { thinkingBudget: value } } });
const level = { google: { thinkingConfig: { thinkingLevel: 'low' } } };

test('1a: Gemini 2.5 intent_classify and chat_clarify turn thinking off with thinkingBudget 0', () => {
  assert.deepEqual(providerOptionsFor('gemini', 'intent_classify', { model: FLASH_25 }), budget(0));
  assert.deepEqual(providerOptionsFor('gemini', 'chat_clarify', { model: FLASH_25 }), budget(0));
});

test('1b: Gemini 2.5 chat_answer and policy_digest_build get thinkingBudget 1024; chat default sends nothing', () => {
  assert.deepEqual(providerOptionsFor('gemini', 'chat_answer', { model: FLASH_25 }), budget(1024));
  assert.deepEqual(providerOptionsFor('gemini', 'policy_digest_build', { model: FLASH_25 }), budget(1024));
  assert.deepEqual(providerOptionsFor('gemini', 'chat_answer', { model: FLASH_25, chatThinking: 'default' }), {});
});

test('1c: no gateway task on Gemini 2.5 ever sends thinkingLevel or both keys', () => {
  for (const task of GATEWAY_TASKS) {
    const config = providerOptionsFor('gemini', task, { model: FLASH_25 }).google?.thinkingConfig ?? {};
    assert.equal('thinkingLevel' in config, false, task);
    assert.equal('thinkingLevel' in config && 'thinkingBudget' in config, false, task);
  }
});

test('1d: other Gemini models and a missing model send thinkingLevel low for digest, chat and the router (T3.8g), {} elsewhere; google acts as gemini', () => {
  for (const provider of ['gemini', 'google']) {
    for (const model of ['gemini-3-flash', 'gemini-3.8-flash', null]) {
      for (const task of GATEWAY_TASKS) {
        const expected = ['policy_digest_build', 'chat_answer', 'intent_classify', 'chat_clarify', 'chat_answer_bundle'].includes(task) ? level : {};
        assert.deepEqual(providerOptionsFor(provider, task, model === null ? {} : { model }), expected, `${provider} ${model} ${task}`);
      }
    }
  }
  assert.deepEqual(providerOptionsFor('google', 'intent_classify', { model: FLASH_25 }), budget(0));
});

test('T3.8g: Gemini 3.8 Flash router sends thinkingLevel low, never minimal and never thinkingBudget', () => {
  assert.deepEqual(providerOptionsFor('gemini', 'intent_classify', { model: 'gemini-3.8-flash' }), level);
  assert.deepEqual(providerOptionsFor('gemini', 'chat_answer', { model: 'gemini-3.8-flash', chatThinking: 'default' }), {});
});

test('1e: non-Gemini providers get {} for every task, even with a 2.5 model name', () => {
  for (const provider of ['anthropic', 'openai', 'deepseek', 'kimi']) {
    for (const task of GATEWAY_TASKS) assert.deepEqual(providerOptionsFor(provider, task, { model: FLASH_25 }), {}, `${provider} ${task}`);
  }
});

test('1f: the runner passes its model so a gateway-built intent_classify request carries thinkingBudget 0', async () => {
  let settings;
  const runner = createAiSdkRunner({
    loadModel: async () => ({ test: true }), provider: 'gemini', model: FLASH_25, modelVersion: '2026-12-01',
    inputUsdPerMillion: 0.3, outputUsdPerMillion: 2.5,
    createAgent: value => { settings = value; return { generate: async () => { throw new Error('stub stops after recording settings'); } }; },
  });
  const gateway = createModelGateway({ mode: 'live', budget: createMemoryBudget(1), liveRunner: runner });
  const input = sealModelInput('intent_classify', { payload: { text: gateText('Is room rent capped?', { knownIdentifiers: [] }), intents: [...CHAT_INTENTS] } });
  await assert.rejects(gateway.execute({ task: 'intent_classify', input, reservationUsd: 0.01 }), /stub stops/);
  assert.deepEqual(settings.providerOptions, budget(0));
});
