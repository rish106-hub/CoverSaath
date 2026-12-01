import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatModelGateway, createHouseholdDayBudget, isTransientProviderError } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../src/integrations/index.js';
import { sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { gateTextForHousehold } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { MODEL_ENV, createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// G10: one retry of a chat answer after a transient provider failure, and only then. Local stub agents; no network, no database, no provider call.

const OK = { output: { ...V6_FIELDS, status: 'unknown', answer: 'The documents do not say.', factsUsed: [] }, totalUsage: { inputTokens: 10, outputTokens: 5 } };
const transient = (status = 503) => Object.assign(new Error('provider unavailable'), { statusCode: status });

// An agent that fails with the given errors in order, then answers; `calls` counts every generate().
function scripted(failures) {
  const state = { calls: 0 };
  const createAgent = () => ({ async generate() { state.calls += 1; const failure = failures[state.calls - 1]; if (failure) throw failure; return OK; } });
  return { state, createAgent };
}

async function routed({ failures, retryTransient = true, deadlineAt = null, authorize = null }) {
  const { state, createAgent } = scripted(failures);
  const rows = [];
  const gateway = createChatModelGateway({
    env: MODEL_ENV, router: createModelRouter({ env: MODEL_ENV }), budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }), providerCalls: { async record(event) { rows.push(event); } },
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent,
  });
  const gated = (await gateTextForHousehold('Is dialysis covered?', { householdId: 'hh', loadKnownIdentifiers: async () => [] })).gated;
  const input = sealModelInput('chat_answer', { payload: { question: gated, history: [], facts: [] } });
  const authorizations = [];
  const authorizeDefault = async provider => { authorizations.push(provider); return { grantId: 'grant' }; };
  const call = () => gateway.callRouted({ task: 'chat_answer', input, householdId: 'hh', signal: new AbortController().signal, authorize: authorize ?? authorizeDefault, retryTransient, deadlineAt });
  return { call, state, rows, authorizations };
}

test('G10: the transient classifier retries a network error, a timeout, 408, 429 and 5xx, never a 4xx or a schema or refusal failure', () => {
  for (const error of [transient(503), transient(500), transient(429), transient(408), Object.assign(new Error('x'), { code: 'ECONNRESET' }), Object.assign(new Error('x'), { name: 'TimeoutError' }), Object.assign(new Error('x'), { cause: { statusCode: 502 } })]) assert.equal(isTransientProviderError(error), true, String(error.statusCode ?? error.code ?? error.name));
  for (const error of [transient(400), transient(401), transient(403), transient(404), transient(422), new Error('No object generated'), Object.assign(new Error('refusal'), { code: 'content_filter' })]) assert.equal(isTransientProviderError(error), false, String(error.statusCode ?? error.message));
});

test('G10: a transient failure then success gives the model answer; both calls are counted', async () => {
  const run = await routed({ failures: [transient(503)] });
  const result = await run.call();
  assert.equal(result.metadata.calls, 1);
  assert.equal(result.output.answer, 'The documents do not say.');
  assert.equal(run.state.calls, 2);
  assert.equal(run.rows.filter(row => row.dispatched).length, 2, 'two provider_calls rows, both dispatched');
  assert.deepEqual(run.rows.map(row => row.outcome).sort(), ['provider_http_5xx', 'ok'].sort());
  assert.equal(run.authorizations.length, 2, 'consent was resolved again before the retry');
});

test('B4: every provider failing with 503 keeps code provider_failure and adds errorClass http_5xx (no message text)', async () => {
  const run = await routed({ failures: [transient(503), transient(503), transient(503), transient(503)] });
  await assert.rejects(run.call(), error => error.code === 'provider_failure' && error.errorClass === 'http_5xx' && !JSON.stringify(error).includes('provider unavailable'));
});

test('G10: a 400 is never retried', async () => {
  const run = await routed({ failures: [transient(400)] });
  await assert.rejects(run.call(), error => error.code === 'provider_failure');
  assert.equal(run.state.calls, 1);
});

test('G10: at most one retry', async () => {
  const run = await routed({ failures: [transient(503), transient(503), transient(503)] });
  await assert.rejects(run.call(), error => error.code === 'provider_failure');
  assert.equal(run.state.calls, 2);
});

test('G10: no retry without the opt-in, or with 3 seconds or less left', async () => {
  const off = await routed({ failures: [transient(503)], retryTransient: false });
  await assert.rejects(off.call(), error => error.code === 'provider_failure');
  assert.equal(off.state.calls, 1);
  const late = await routed({ failures: [transient(503)], deadlineAt: Date.now() + 2500 });
  await assert.rejects(late.call(), error => error.code === 'provider_failure');
  assert.equal(late.state.calls, 1);
  const roomy = await routed({ failures: [transient(503)], deadlineAt: Date.now() + 20_000 });
  assert.equal((await roomy.call()).metadata.calls, 1);
  assert.equal(roomy.state.calls, 2);
});

test('G10: consent withdrawn between the attempts: no retry (a refused or failing re-check ends it)', async () => {
  let grants = 0;
  const refused = await routed({ failures: [transient(503)], authorize: async () => (grants++ === 0 ? { grantId: 'grant' } : null) });
  await assert.rejects(refused.call(), error => error.code === 'provider_failure');
  assert.equal(refused.state.calls, 1);
  let checks = 0;
  const revoked = await routed({ failures: [transient(503)], authorize: async () => { if (checks++ > 0) throw Object.assign(new Error('consent'), { code: 'CONSENT_REQUIRED' }); return { grantId: 'grant' }; } });
  await assert.rejects(revoked.call(), error => error.code === 'CONSENT_REQUIRED');
  assert.equal(revoked.state.calls, 1);
});

test('G10 in a chat turn: transient then success is a model answer; a 400 or a late deadline or a revoked grant falls back to the deterministic answer', async () => {
  const agentFor = (failures, state) => () => ({
    async generate({ prompt }) {
      state.calls += 1;
      if (failures[state.calls - 1]) throw failures[state.calls - 1];
      const insurer = (await import('../src/features/ai-analysis/prompt-pack.js')).parseRenderedReference(prompt).payload.facts.find(fact => /^Insurer wording/.test(fact.label));
      return { output: { ...V6_FIELDS, status: 'extracted_unverified', answer: `It says: "${insurer.value}"`, factsUsed: [insurer.fact_id] }, totalUsage: { inputTokens: 10, outputTokens: 5 } };
    },
  });
  const turn = async (failures, { env = {}, providerConsent = null } = {}) => {
    const state = { calls: 0 };
    const chat = createOfflineChat({ mode: 'cite', agent: agentFor(failures, state), env, providerConsent });
    const { answer } = await chat.ask('Is dialysis covered?');
    return { answer, state };
  };
  const retried = await turn([transient(503)]);
  assert.equal(retried.answer.answer_source, 'model');
  assert.equal(retried.state.calls, 2);
  const hard = await turn([transient(400)]);
  assert.equal(hard.answer.answer_source, 'deterministic');
  assert.equal(hard.answer.model_status, 'provider_failure');
  assert.equal(hard.state.calls, 1);
  assert.match(hard.answer.answer, /dialysis/i, 'the deterministic insurer answer stands');
  // T3.8e: the answer call stops 4 s before the turn deadline, so 6.5 s leaves under 3 s for the call: one attempt, no retry.
  const late = await turn([transient(503)], { env: { CHAT_TURN_DEADLINE_MS: '6500' } });
  assert.equal(late.state.calls, 1);
  assert.equal(late.answer.answer_source, 'deterministic');
  let checks = 0;
  const revoked = await turn([transient(503)], { providerConsent: { async resolve() { return 'g'; }, async require() { if (checks++ > 0) throw Object.assign(new Error('consent'), { code: 'CONSENT_REQUIRED' }); } } });
  assert.equal(revoked.state.calls, 1);
  assert.equal(revoked.answer.answer_source, 'deterministic');
  assert.match(revoked.answer.answer, /dialysis/i);
});
