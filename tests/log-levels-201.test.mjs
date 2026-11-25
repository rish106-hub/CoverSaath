import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApiServer } from '../src/server/server.js';
import { GUARD_CHECK_IDS } from '../src/features/chat-answer-guard/index.js';
import { RETRYABLE_GUARD_CHECKS } from '../src/shared/logging/logger.js';
import { createLogger, providerCallLevel, serviceEventLevel, structuringFailureLevel } from '../src/shared/logging/index.js';

// Issue #201 review fixes: each level decision is pinned in both directions so `warn` keeps meaning "look at this".

function sink() {
  const chunks = [];
  return { write: chunk => { chunks.push(String(chunk)); }, lines: () => chunks.join('').split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

test('the logger copy of the guard RETRYABLE set equals the guard own set', () => {
  // The guard does not export its set and shared code cannot import features, so read the declaration itself.
  const source = readFileSync(new URL('../src/features/chat-answer-guard/index.js', import.meta.url), 'utf8');
  const declaration = /const RETRYABLE = new Set\(\[([^\]]+)\]\)/.exec(source);
  assert.ok(declaration, 'RETRYABLE declaration found in the guard');
  const ids = [...declaration[1].matchAll(/GUARD_CHECK_IDS\.(\w+)/g)].map(match => GUARD_CHECK_IDS[match[1]]);
  assert.equal(ids.length, 3);
  assert.deepEqual([...RETRYABLE_GUARD_CHECKS].sort(), [...ids].sort());
});

test('chat_answer_dropped: retryable-only checks info, any other check warn, mixed warn, missing checks warn', () => {
  assert.equal(serviceEventLevel('chat_answer_dropped', { checks: ['citation_present', 'quote_exact', 'number_grounded'] }), 'info');
  assert.equal(serviceEventLevel('chat_answer_dropped', { checks: ['quote_exact'] }), 'info');
  assert.equal(serviceEventLevel('chat_answer_dropped', { checks: ['no_identifier_echo'] }), 'warn');
  assert.equal(serviceEventLevel('chat_answer_dropped', { checks: ['no_advice'] }), 'warn');
  assert.equal(serviceEventLevel('chat_answer_dropped', { checks: ['quote_exact', 'no_outcome_promise'] }), 'warn');
  assert.equal(serviceEventLevel('chat_answer_dropped', { checks: [] }), 'warn');
  assert.equal(serviceEventLevel('chat_answer_dropped', {}), 'warn');
});

test('structuring failure level follows the raw gateway code: only budget_refused is info', () => {
  assert.equal(structuringFailureLevel('budget_refused'), 'info');
  for (const code of ['reservation_exceeded', 'reservation_limit', 'input_limit', 'ungated_model_input', undefined]) assert.equal(structuringFailureLevel(code), 'warn', String(code));
});

test('failure(): 401 and 403 warn; 400, 404, 409, 422, 429 info; 5xx and no status error', () => {
  const out = sink();
  const logger = createLogger({ destination: out, level: 'trace' });
  for (const status of [401, 403, 400, 404, 409, 422, 429, 500, undefined]) logger.failure(Object.assign(new Error('x'), { code: 'SOME_CODE' }), { requestId: 'req_a', status });
  assert.deepEqual(out.lines().map(line => line.level), ['warn', 'warn', 'info', 'info', 'info', 'info', 'info', 'error', 'error']);
});

test('failure(): an explicit level wins over the status', () => {
  const out = sink();
  createLogger({ destination: out, level: 'trace' }).failure(new Error('x'), { requestId: 'req_a', status: 400, level: 'warn' });
  assert.equal(out.lines()[0].level, 'warn');
});

test('an internal error answered with a 4xx is logged at warn by the server', async t => {
  const out = sink();
  const server = createApiServer({
    database: {}, backendServices: { access: { requireBootstrap() { throw new Error('internal fault'); }, bootstrapConfigured: true } },
    env: { KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-l201', RATE_LIMIT_BACKEND: 'memory' }, logger: createLogger({ destination: out }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/households`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.ok(response.status >= 400 && response.status < 500, `answered ${response.status}`);
  const failure = out.lines().find(line => line.event === 'request_failed');
  assert.equal(failure.level, 'warn');
});

test('provider_unavailable: key_missing and rates_missing warn, other reasons info; provider_aborted and gateway_busy stay info', () => {
  const out = sink();
  const logger = createLogger({ destination: out, level: 'trace' });
  const call = (outcome, reason) => logger.provider({ provider: 'google', task: 't', outcome, code: outcome, reason, latencyMs: 0 });
  call('provider_unavailable', 'key_missing');
  call('provider_unavailable', 'rates_missing');
  call('provider_unavailable', 'disabled');
  call('provider_unavailable');
  call('provider_aborted');
  call('gateway_busy');
  assert.deepEqual(out.lines().map(line => line.level), ['warn', 'warn', 'info', 'info', 'info', 'info']);
  assert.ok(out.lines().every(line => !('reason' in line)), 'reason decides the level and is never written');
  assert.equal(providerCallLevel('reservation_exceeded'), 'warn');
});
