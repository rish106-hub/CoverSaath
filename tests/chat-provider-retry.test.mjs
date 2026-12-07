import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatModelGateway, createHouseholdDayBudget, isTransientProviderError } from '../src/features/ai-analysis/chat-runtime.js';
import { CHAT_INTENTS, POLICY_DIGEST_BUILD_TASK } from '../src/features/ai-analysis/gateway-contract.js';
import { createModelRouter } from '../src/integrations/index.js';
import { gateText, gateTextForHousehold, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { createLogger } from '../src/shared/logging/logger.js';
import { MODEL_ENV, createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// G10 & R11: one retry of a chat answer after a transient or schema provider failure, and only then. Local stub agents; no network, no database, no provider call.

const OK = { output: { ...V6_FIELDS, status: 'unknown', answer: 'The documents do not say.', factsUsed: [] }, totalUsage: { inputTokens: 10, outputTokens: 5 } };
const transient = (status = 503) => Object.assign(new Error('provider unavailable'), { statusCode: status });
const schemaErr = (code = 'invalid_schema', schemaField = 'answer_sentences') => Object.assign(new Error('bad schema Ravi sk-secret'), { code, ...(schemaField ? { schemaField } : {}) });

// An agent that fails with the given errors in order, then answers; `calls` counts every generate().
function scripted(failures) {
  const state = { calls: 0 };
  const createAgent = () => ({ async generate() { state.calls += 1; const failure = failures[state.calls - 1]; if (failure) throw failure; return OK; } });
  return { state, createAgent };
}

function oneReservationBudget() {
  let reservations = 0;
  return () => ({
    canReserve() { return reservations < 1; },
    reserve(amount, metadata) {
      if (reservations >= 1) return null;
      reservations += 1;
      return { id: `budget-${reservations}`, amountUsd: amount, metadata: structuredClone(metadata) };
    },
    settle() { return true; },
    snapshot() { return { maxUsd: 1, reservedUsd: 0, spentUsd: 0, availableUsd: reservations < 1 ? 1 : 0 }; },
  });
}

async function routed({ failures, retryTransient = true, retrySchema = false, deadlineAt = null, authorize = null, onAttemptError = undefined, budgetFor = null, task = 'chat_answer', input = null }) {
  const { state, createAgent } = scripted(failures);
  const rows = [];
  const gateway = createChatModelGateway({
    env: MODEL_ENV, router: createModelRouter({ env: MODEL_ENV }), budgetFor: budgetFor ?? createHouseholdDayBudget({ maxUsd: 1000 }), providerCalls: { async record(event) { rows.push(event); } },
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent,
  });
  const gated = (await gateTextForHousehold('Is dialysis covered?', { householdId: 'hh', loadKnownIdentifiers: async () => [] })).gated;
  const sealed = input ?? sealModelInput('chat_answer', { payload: { question: gated, history: [], facts: [] } });
  const authorizations = [];
  const authorizeDefault = async provider => { authorizations.push(provider); return { grantId: 'grant' }; };
  const call = () => gateway.callRouted({ task, input: sealed, householdId: 'hh', signal: new AbortController().signal, authorize: authorize ?? authorizeDefault, retryTransient, retrySchema, deadlineAt, onAttemptError });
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

const chatTurnWith = async (failures, { env = {}, providerConsent = null } = {}) => {
  const state = { calls: 0 };
  const serviceEvents = [];
  const providerRows = [];
  const agent = () => ({
    async generate({ prompt }) {
      state.calls += 1;
      if (failures[state.calls - 1]) throw failures[state.calls - 1];
      const insurer = (await import('../src/features/ai-analysis/prompt-pack.js')).parseRenderedReference(prompt).payload.facts.find(fact => /^Insurer wording/.test(fact.label));
      return { output: { ...V6_FIELDS, status: 'extracted_unverified', answer: `It says: "${insurer.value}"`, factsUsed: [insurer.fact_id] }, totalUsage: { inputTokens: 10, outputTokens: 5 } };
    },
  });
  const chat = createOfflineChat({ mode: 'cite', agent, env, providerConsent, providerCalls: { async record(event) { providerRows.push(event); } }, onEvent: event => serviceEvents.push(event) });
  const { answer } = await chat.ask('Is dialysis covered?');
  const failed = serviceEvents.filter(event => event.event === 'chat_model_failed');
  return { answer, state, failed, providerRows, serviceEvents };
};

test('R11 (a): schema failure then valid reply retries once, serves answer, reports onAttemptError and one retried chat_model_failed', async () => {
  const attemptErrors = [];
  const run = await routed({ failures: [schemaErr()], retrySchema: true, onAttemptError: event => attemptErrors.push(event) });
  const result = await run.call();
  assert.equal(result.output.answer, 'The documents do not say.');
  assert.equal(run.state.calls, 2);
  assert.equal(run.rows.filter(row => row.dispatched).length, 2);
  assert.equal(run.authorizations.length, 2);
  assert.deepEqual(attemptErrors, [{ attempt: 1, errorClass: 'schema', errorCode: 'invalid_schema', schemaField: 'answer_sentences', willRetry: true }]);
  assert.doesNotMatch(JSON.stringify(attemptErrors), /bad schema|Ravi|sk-secret/);

  const turn = await chatTurnWith([schemaErr()]);
  assert.equal(turn.state.calls, 2);
  assert.equal(turn.providerRows.filter(row => row.dispatched).length, 2);
  assert.equal(turn.answer.answer_source, 'model');
  assert.equal(turn.failed.length, 1);
  assert.equal(turn.failed[0].code, 'invalid_schema');
  assert.equal(turn.failed[0].schemaField, 'answer_sentences');
  assert.equal(turn.failed[0].attempt, 1);
  assert.equal(turn.failed[0].retried, true);
  assert.ok(Number.isInteger(turn.failed[0].latencyMs) && turn.failed[0].latencyMs >= 0);
  assert.doesNotMatch(JSON.stringify(turn.failed), /bad schema|Ravi|sk-secret/);
});

test('R11 (b): schema failure twice runs two dispatches, fails provider_failure, serves fallback and logs attempts 1 and 2', async () => {
  const attemptErrors = [];
  const run = await routed({ failures: [schemaErr(), schemaErr()], retrySchema: true, onAttemptError: event => attemptErrors.push(event) });
  await assert.rejects(run.call(), error => error.code === 'provider_failure' && error.errorClass === 'schema' && error.errorCode === 'invalid_schema' && error.schemaField === 'answer_sentences');
  assert.equal(run.state.calls, 2);
  assert.deepEqual(attemptErrors, [
    { attempt: 1, errorClass: 'schema', errorCode: 'invalid_schema', schemaField: 'answer_sentences', willRetry: true },
    { attempt: 2, errorClass: 'schema', errorCode: 'invalid_schema', schemaField: 'answer_sentences', willRetry: false },
  ]);

  const turn = await chatTurnWith([schemaErr(), schemaErr()]);
  assert.equal(turn.state.calls, 2);
  assert.equal(turn.providerRows.filter(row => row.dispatched).length, 2);
  assert.equal(turn.answer.answer_source, 'deterministic');
  assert.equal(turn.answer.model_status, 'provider_failure');
  assert.equal(turn.answer.model_error_class, 'schema');
  assert.equal(turn.failed.length, 2);
  assert.equal(turn.failed[0].code, 'invalid_schema');
  assert.equal(turn.failed[0].schemaField, 'answer_sentences');
  assert.equal(turn.failed[0].attempt, 1);
  assert.equal(turn.failed[0].retried, true);
  assert.equal(turn.failed[1].code, 'invalid_schema');
  assert.equal(turn.failed[1].schemaField, 'answer_sentences');
  assert.equal(turn.failed[1].attempt, 2);
  assert.equal('retried' in turn.failed[1], false);
  assert.doesNotMatch(JSON.stringify(turn.failed), /bad schema|Ravi|sk-secret/);
});

test('R11 (c): HTTP 400 is never retried even with retrySchema true', async () => {
  const attemptErrors = [];
  const run = await routed({ failures: [transient(400)], retryTransient: true, retrySchema: true, onAttemptError: event => attemptErrors.push(event) });
  await assert.rejects(run.call(), error => error.code === 'provider_failure' && error.errorClass === 'http_4xx');
  assert.equal(run.state.calls, 1);
  assert.deepEqual(attemptErrors, [{ attempt: 1, errorClass: 'http_4xx', willRetry: false }]);

  const turn = await chatTurnWith([transient(400)]);
  assert.equal(turn.state.calls, 1);
  assert.equal(turn.providerRows.filter(row => row.dispatched).length, 1);
  assert.equal(turn.answer.answer_source, 'deterministic');
  assert.equal(turn.failed.length, 1);
  assert.equal(turn.failed[0].attempt, 1);
  assert.equal('retried' in turn.failed[0], false);
});

test('R11 (d): second budget reservation refused stops schema retry without a second dispatch', async () => {
  const run = await routed({ failures: [schemaErr()], retrySchema: true, budgetFor: oneReservationBudget() });
  await assert.rejects(run.call(), error => error.code === 'budget_refused');
  assert.equal(run.state.calls, 1);
  assert.equal(run.rows.filter(row => row.dispatched).length, 1);
  assert.equal(run.rows.some(row => row.outcome === 'budget_refused' && !row.dispatched), true);
});

test('R11 (e): retrySchema false keeps base single-dispatch behaviour for router and digest tasks', async () => {
  const gatedText = text => gateText(text, { knownIdentifiers: [] });
  const routerInput = sealModelInput('intent_classify', { payload: { text: gatedText('Is dialysis covered?'), intents: [...CHAT_INTENTS] } });
  const routerErrors = [];
  const routerRun = await routed({ task: 'intent_classify', input: routerInput, failures: [schemaErr()], retryTransient: false, retrySchema: false, onAttemptError: event => routerErrors.push(event) });
  await assert.rejects(routerRun.call(), error => error.code === 'provider_failure' && error.errorClass === 'schema');
  assert.equal(routerRun.state.calls, 1);
  assert.deepEqual(routerErrors, [{ attempt: 1, errorClass: 'schema', errorCode: 'invalid_schema', schemaField: 'answer_sentences', willRetry: false }]);

  const digestInput = sealModelInput(POLICY_DIGEST_BUILD_TASK, { payload: {
    group: 'G2', sections: [{ key: 'room_icu', heading: 'Room rent and ICU', topics: ['room_rent_limit'] }],
    pages: [{ ref: 'ip:doc1:4', source: 'insurer_wording', page: 4, text: gatedText('Room rent is limited to 1% of sum insured per day.') }], own_facts: [],
  } });
  const digestErrors = [];
  const digestRun = await routed({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput, failures: [schemaErr()], retryTransient: false, retrySchema: false, onAttemptError: event => digestErrors.push(event) });
  await assert.rejects(digestRun.call(), error => error.code === 'provider_failure' && error.errorClass === 'schema');
  assert.equal(digestRun.state.calls, 1);
  assert.deepEqual(digestErrors, [{ attempt: 1, errorClass: 'schema', errorCode: 'invalid_schema', schemaField: 'answer_sentences', willRetry: false }]);
});

test('R11 (f): shared retry counter allows at most one retry across transient and schema failures, and a throwing onAttemptError is ignored', async () => {
  const firstErrors = [];
  const transientThenSchema = await routed({ failures: [transient(503), schemaErr()], retryTransient: true, retrySchema: true, onAttemptError: event => firstErrors.push(event) });
  await assert.rejects(transientThenSchema.call(), error => error.code === 'provider_failure' && error.errorClass === 'schema');
  assert.equal(transientThenSchema.state.calls, 2);
  assert.deepEqual(firstErrors.map(event => [event.attempt, event.errorClass, event.willRetry]), [[1, 'http_5xx', true], [2, 'schema', false]]);

  const schemaThenTransient = await routed({ failures: [schemaErr(), transient(503)], retryTransient: true, retrySchema: true });
  await assert.rejects(schemaThenTransient.call(), error => error.code === 'provider_failure' && error.errorClass === 'http_5xx');
  assert.equal(schemaThenTransient.state.calls, 2);

  const throwingSink = await routed({ failures: [schemaErr()], retrySchema: true, onAttemptError: () => { throw new Error('telemetry broke'); } });
  const ok = await throwingSink.call();
  assert.equal(ok.output.answer, 'The documents do not say.');
  assert.equal(throwingSink.state.calls, 2);
});

test('R11 (g): logger keeps attempt (1..10) and retried (boolean) and sanitizes invalid values to null', () => {
  const chunks = [];
  const logger = createLogger({ destination: { write: chunk => { chunks.push(String(chunk)); } }, level: 'trace' });
  logger.info('chat_model_failed', { attempt: 2, retried: true, code: 'invalid_schema' });
  logger.info('chat_model_failed', { attempt: 0, retried: 'true', code: 'invalid_schema' });
  logger.info('chat_model_failed', { attempt: 11, retried: 1, code: 'invalid_schema' });
  logger.info('chat_model_failed', { attempt: '2', retried: false, code: 'invalid_schema' });
  const lines = chunks.join('').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(lines[0].attempt, 2);
  assert.equal(lines[0].retried, true);
  assert.equal(lines[0].code, 'invalid_schema');
  assert.equal(lines[0].droppedFields, undefined);
  assert.equal(lines[1].attempt, null);
  assert.equal(lines[1].retried, null);
  assert.equal(lines[2].attempt, null);
  assert.equal(lines[2].retried, null);
  assert.equal(lines[3].attempt, null);
  assert.equal(lines[3].retried, false);
});
