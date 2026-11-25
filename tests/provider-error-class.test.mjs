import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_ERROR_CLASSES, providerErrorClass } from '../src/features/ai-analysis/provider-error-class.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../src/integrations/index.js';
import { gateTextForHousehold, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { MODEL_ENV } from '../scripts/lib/chat-quality-harness.mjs';

// B4: provider failures become a closed class; never message text. Local stubs only.
const SECRET = 'Bearer sk-live-secret patient Ravi Verma';
const err = props => Object.assign(new Error(SECRET), props);

const CASES = [
  [err({ statusCode: 429 }), 'http_429'],
  [err({ statusCode: 408 }), 'http_408'],
  [err({ statusCode: 500 }), 'http_5xx'],
  [err({ statusCode: 503 }), 'http_5xx'],
  [err({ cause: { statusCode: 502 } }), 'http_5xx'],
  [err({ statusCode: 400 }), 'http_4xx'],
  [err({ name: 'TimeoutError' }), 'timeout'],
  [err({ code: 'ETIMEDOUT' }), 'timeout'],
  [err({ code: 'ECONNRESET' }), 'network'],
  [err({ name: 'AbortError' }), 'aborted'],
  [err({ code: 'aborted' }), 'aborted'],
  [err({ name: 'JSONParseError' }), 'schema'],
  [err({ name: 'NoObjectGeneratedError' }), 'schema'],
  [err({ code: 'usage_unknown' }), 'schema'],
  [err({}), 'unknown'],
  [err({ code: 'content_filter' }), 'unknown'],
  [null, 'unknown'],
];

test('B4: each error maps to its class; output is always in the enum and never holds message text', () => {
  for (const [error, expected] of CASES) {
    const got = providerErrorClass(error);
    assert.equal(got, expected, String(error?.statusCode ?? error?.code ?? error?.name));
    assert.ok(PROVIDER_ERROR_CLASSES.includes(got));
    assert.doesNotMatch(got, /sk-live|Ravi|Bearer|patient/);
  }
  for (const value of PROVIDER_ERROR_CLASSES) assert.match(`provider_${value}`, /^[a-z][a-z0-9_]{1,63}$/);
});

test('B4: gateway records one event per attempt with its class; client code stays provider_failure; no message in events', async () => {
  const failures = [err({ statusCode: 503 }), err({ name: 'TimeoutError' })];
  let calls = 0;
  const events = [];
  const gateway = createChatModelGateway({
    env: MODEL_ENV, router: createModelRouter({ env: MODEL_ENV }), budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    providerCalls: { async record(event) { events.push(event); } }, loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: () => ({ async generate() { throw failures[Math.min(calls++, failures.length - 1)]; } }),
  });
  const gated = (await gateTextForHousehold('Is dialysis covered?', { householdId: 'hh', loadKnownIdentifiers: async () => [] })).gated;
  const input = sealModelInput('chat_answer', { payload: { question: gated, history: [], facts: [] } });
  await assert.rejects(gateway.callRouted({ task: 'chat_answer', input, householdId: 'hh', authorize: async () => ({ grantId: 'g' }), retryTransient: true }),
    e => e.code === 'provider_failure' && ['http_5xx', 'timeout'].includes(e.errorClass));
  assert.ok(events.length >= 2);
  for (const event of events) assert.match(event.outcome, /^provider_(http_5xx|timeout)$/);
  assert.equal(events[0].outcome, 'provider_http_5xx');
  assert.equal(events[1].outcome, 'provider_timeout');
  assert.doesNotMatch(JSON.stringify(events), /sk-live|Ravi|Bearer/);
});
