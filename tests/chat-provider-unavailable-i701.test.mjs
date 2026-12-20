// #701: when the model provider fails (quota, server error, timeout, network) and the turn would show the not-found text,
// the chat shows an honest "can't answer right now" reply instead. A real not-found, a 4xx and a no-model turn keep today's answer.
// Offline harness with stub agents: no network, no database, no provider call, synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { NOT_FOUND_TEXT, PROVIDER_UNAVAILABLE_TEXT } from '../src/features/insurance-rules/chat-answer.js';
import { PROVIDER_DOWN_CLASSES } from '../src/backend/services/chat-v1-service.js';
import { PROVIDER_ERROR_CLASSES } from '../src/features/ai-analysis/provider-error-class.js';

const ROBOTIC = 'Does my policy cover robotic surgery?';

async function failingTurn(error, question = ROBOTIC) {
  const state = { calls: 0 };
  const events = [];
  const agent = () => ({ async generate() { state.calls += 1; throw error; } });
  const chat = createOfflineChat({ mode: 'cite', agent, onEvent: event => events.push(event) });
  const { answer } = await chat.ask(question);
  return { answer, state, events, unavailable: events.filter(event => event.event === 'chat_provider_unavailable') };
}

function assertProviderDown({ answer, unavailable, events }, errorClass) {
  assert.equal(answer.answer, PROVIDER_UNAVAILABLE_TEXT);
  assert.equal(answer.card.answer, PROVIDER_UNAVAILABLE_TEXT);
  assert.equal(answer.status, 'unknown');
  assert.equal(answer.model_status, 'provider_failure');
  assert.equal(answer.model_error_class, errorClass);
  assert.deepEqual(answer.sources, []);
  assert.deepEqual(answer.facts_used, []);
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0].code, errorClass);
  assert.ok(!answer.answer.includes(NOT_FOUND_TEXT));
  assert.ok(events.length >= 1);
}

test('R1: provider 429 shows the can\'t-answer-right-now reply, not the not-found text', async () => {
  assertProviderDown(await failingTurn({ statusCode: 429 }), 'http_429');
});

test('R2: provider 503 shows the can\'t-answer-right-now reply', async () => {
  assertProviderDown(await failingTurn({ statusCode: 503 }), 'http_5xx');
});

test('R3: provider timeout shows the can\'t-answer-right-now reply', async () => {
  assertProviderDown(await failingTurn(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'timeout');
});

test('R4: provider network reset shows the can\'t-answer-right-now reply', async () => {
  assertProviderDown(await failingTurn(Object.assign(new Error('x'), { code: 'ECONNRESET' })), 'network');
});

test('R5: a real not-found makes no model call and keeps the not-found text', async () => {
  const turn = await failingTurn({ statusCode: 429 }, 'Is hair transplant covered?');
  assert.equal(turn.answer.answer, NOT_FOUND_TEXT);
  assert.equal(turn.state.calls, 0);
  assert.equal(turn.unavailable.length, 0);
});

test('R6: a provider 4xx keeps today\'s answer', async () => {
  const turn = await failingTurn({ statusCode: 400 });
  assert.equal(turn.answer.answer, NOT_FOUND_TEXT);
  assert.equal(turn.unavailable.length, 0);
});

test('R7: a turn with no model configured keeps the not-found text', async () => {
  const events = [];
  const chat = createOfflineChat({ mode: 'unknown', onEvent: event => events.push(event) });
  const { answer } = await chat.ask(ROBOTIC);
  assert.equal(answer.answer, NOT_FOUND_TEXT);
  assert.equal(events.filter(event => event.event === 'chat_provider_unavailable').length, 0);
});

test('R8: a provider failure on a question the insurer wording answers keeps the evidence answer', async () => {
  const turn = await failingTurn({ statusCode: 429 }, 'Is dialysis covered?');
  assert.equal(turn.answer.status, 'evidence_found');
  assert.match(turn.answer.answer, /dialysis/i);
  assert.equal(turn.unavailable.length, 0);
});

test('R9: provider error text never reaches an event or an answer field', async () => {
  const secret = 'BODY user secret text';
  const turn = await failingTurn(Object.assign(new Error(secret), { statusCode: 429, responseBody: secret }));
  assertProviderDown(turn, 'http_429');
  assert.ok(!JSON.stringify(turn.events).includes('BODY user secret'));
  assert.ok(!JSON.stringify(turn.answer).includes('BODY user secret'));
});

test('R10: PROVIDER_DOWN_CLASSES is the frozen closed set of provider-down classes', () => {
  assert.ok(Object.isFrozen(PROVIDER_DOWN_CLASSES));
  assert.deepEqual([...PROVIDER_DOWN_CLASSES], ['http_408', 'http_429', 'http_5xx', 'timeout', 'network']);
  for (const errorClass of PROVIDER_DOWN_CLASSES) assert.ok(PROVIDER_ERROR_CLASSES.includes(errorClass));
});
