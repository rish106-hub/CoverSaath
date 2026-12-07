import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { seedWorld } from './support/postgres-fixtures.mjs';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { gateTextForHousehold, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { PROVIDER_ERROR_CODES, providerErrorCode } from '../src/features/ai-analysis/provider-error-class.js';
import { ROUTER_BUDGET_MS } from '../src/backend/services/chat-v1-service.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';

// T3.9: a rejected model answer is logged with the closed failure code (never a message or body), and the router has an 8 s budget.
// Synthetic data only. Local stubs, no provider call. The gateway test needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const SCHEMA_CODES = ['usage_unknown', 'invalid_schema', 'missing_citation', 'unsupported_claim', 'quote_not_found', 'field_not_requested'];
const SCHEMA_ERROR_NAMES = { NoObjectGeneratedError: 'no_object', JSONParseError: 'json_parse', TypeValidationError: 'type_validation', InvalidResponseDataError: 'invalid_response' };

test('T3.9 1a: providerErrorCode maps every schema code, schema error name, finish reason; anything else is null', () => {
  for (const code of SCHEMA_CODES) assert.equal(providerErrorCode(Object.assign(new Error('x'), { code })), code);
  for (const code of SCHEMA_CODES) assert.equal(providerErrorCode({ cause: { code } }), code);
  for (const [name, code] of Object.entries(SCHEMA_ERROR_NAMES)) {
    assert.equal(providerErrorCode(Object.assign(new Error('x'), { name })), code, name);
    assert.equal(providerErrorCode(Object.assign(new Error('x'), { name: `AI_${name}` })), code, `AI_${name}`);
    assert.equal(providerErrorCode({ cause: { name } }), code, `cause ${name}`);
  }
  assert.equal(providerErrorCode(Object.assign(new Error('x'), { name: 'NoObjectGeneratedError', finishReason: 'length' })), 'no_object_length');
  assert.equal(providerErrorCode({ name: 'AI_NoObjectGeneratedError', cause: { finishReason: 'length' } }), 'no_object_length');
  assert.equal(providerErrorCode(Object.assign(new Error('x'), { name: 'NoObjectGeneratedError', finishReason: 'content-filter' })), 'no_object_filter');
  assert.equal(providerErrorCode(Object.assign(new Error('x'), { name: 'NoObjectGeneratedError', finishReason: 'stop' })), 'no_object');
  assert.equal(providerErrorCode(Object.assign(new Error('rate limited'), { statusCode: 429 })), null);
  assert.equal(providerErrorCode(null), null);
  assert.equal(providerErrorCode(undefined), null);
  assert.equal(providerErrorCode(new Error('missing_citation invalid_schema NoObjectGeneratedError')), null, 'a message is never read');
  assert.equal(providerErrorCode({ message: 'quote_not_found', body: 'JSONParseError' }), null);
});

test('T3.9 1b: every returned code is in the closed list and is log-safe', () => {
  const returned = [
    ...SCHEMA_CODES.map(code => ({ code })),
    ...Object.keys(SCHEMA_ERROR_NAMES).flatMap(name => [{ name }, { name: `AI_${name}` }]),
    { name: 'NoObjectGeneratedError', finishReason: 'length' }, { name: 'NoObjectGeneratedError', finishReason: 'content-filter' },
  ].map(providerErrorCode);
  for (const code of returned) {
    assert.ok(PROVIDER_ERROR_CODES.includes(code), code);
    assert.match(code, /^[a-z][a-z0-9_]{2,40}$/);
  }
  for (const code of PROVIDER_ERROR_CODES) assert.match(code, /^[a-z][a-z0-9_]{2,40}$/);
  assert.ok(Object.isFrozen(PROVIDER_ERROR_CODES));
});

test('T3.9 1c: callRouted carries the closed failure code beside the class and never the provider message', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'gwcode');
  const env = {
    CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
    ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
    ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  };
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: services.providerCalls, budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async () => ({ stub: true }),
    createAgent: () => ({ generate: async () => { throw Object.assign(new Error('bad output for Ravi Bearer sk-secret'), { code: 'invalid_schema' }); } }),
  });
  const gated = (await gateTextForHousehold('Room rent limit', { householdId: household, loadKnownIdentifiers: async () => [] })).gated;
  const input = sealModelInput('chat_answer', { payload: { question: gated, history: [], facts: [{ fact_id: 'fact_0123456789abcdef01234567', label: gated, value: gated }] } });
  const failure = await gateway.callRouted({ task: 'chat_answer', input, householdId: household, authorize: async () => ({ grantId: 'g' }) }).then(() => null, error => error);
  assert.ok(failure, 'the call rejected');
  assert.equal(failure.code, 'provider_failure');
  assert.equal(failure.errorClass, 'schema');
  assert.equal(failure.errorCode, 'invalid_schema');
  assert.doesNotMatch(JSON.stringify({ ...failure, message: failure.message }), /Ravi|sk-secret/);
});

test('T3.9 1d: a rejected model answer logs chat_model_failed with the closed code per attempt and the code answer is still served', async () => {
  const events = [];
  const agent = () => ({ generate: async () => { throw Object.assign(new Error('provider text with Ravi Bearer sk-secret'), { code: 'missing_citation' }); } });
  const chat = createOfflineChat({ mode: 'cite', agent, onEvent: event => events.push(event) });
  const { answer, error } = await chat.ask('When will my diabetes be covered if I had it before buying?');
  assert.equal(error, null, JSON.stringify(error));
  assert.ok(answer, 'a turn answered');
  assert.equal(answer.answer_source, 'deterministic');
  const failed = events.filter(event => event.event === 'chat_model_failed');
  assert.equal(failed.length, 2);
  assert.equal(failed[0].code, 'missing_citation');
  assert.equal(failed[0].attempt, 1);
  assert.equal(failed[0].retried, true);
  assert.ok(Number.isInteger(failed[0].latencyMs) && failed[0].latencyMs >= 0);
  assert.equal(failed[1].code, 'missing_citation');
  assert.equal(failed[1].attempt, 2);
  assert.equal('retried' in failed[1], false);
  assert.ok(Number.isInteger(failed[1].latencyMs) && failed[1].latencyMs >= 0);
  assert.doesNotMatch(JSON.stringify(events), /Ravi|sk-secret|provider text/);
});

test('T3.9 1d: a throwing event sink never breaks the turn', async () => {
  const agent = () => ({ generate: async () => { throw Object.assign(new Error('x'), { code: 'missing_citation' }); } });
  const chat = createOfflineChat({ mode: 'cite', agent, onEvent: () => { throw new Error('sink down'); } });
  const { answer, error } = await chat.ask('When will my diabetes be covered if I had it before buying?');
  assert.equal(error, null, JSON.stringify(error));
  assert.ok(answer);
});

test('T3.9 1e: the router budget is 8 s', () => {
  assert.equal(ROUTER_BUDGET_MS, 8000);
});
