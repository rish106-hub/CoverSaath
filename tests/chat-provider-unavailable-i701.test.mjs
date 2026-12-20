// #701: when the model provider fails (quota, server error, timeout, network) and the turn would show the not-found text,
// the chat shows an honest "can't answer right now" reply instead. A real not-found, a 4xx and a no-model turn keep today's answer.
// Offline harness with stub agents: no network, no database, no provider call, synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { NOT_FOUND_TEXT, PROVIDER_UNAVAILABLE_TEXT } from '../src/features/insurance-rules/chat-answer.js';
import { PROVIDER_DOWN_CLASSES } from '../src/backend/services/chat-v1-service.js';
import { SCENARIOS, AS_OF } from './fixtures/claims-expert/scenarios.mjs';
import { MODEL_ENV } from '../scripts/lib/chat-quality-harness.mjs';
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

// Fix round 1: a code-built answer (claim-route card, #694 checklist ask) needs no provider, so a provider failure must not replace it.
const PROD_FLAGS = Object.freeze(Object.fromEntries(['CHAT_ADMISSION_FOCUS_ENABLED', 'CHAT_CASE_RETRIEVAL_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_CONTACT_MEMBERS_ENABLED',
  'CHAT_DEPENDS_CONTACT_ENABLED', 'CHAT_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_PED_CONTEXT_ENABLED', 'CHAT_ROUTER_ENABLED', 'CHAT_VERDICT_ENABLED',
  'DOCUMENT_READBACK_ENABLED', 'FSS_HANDOFF_ENABLED', 'HOLDINGS_ENABLED', 'MEMORY_ENABLED', 'REFERENCE_DATA_ENABLED', 'REVIEWED_TERMS_ENABLED', 'POLICY_FACTS_ENABLED'].map(key => [key, 'true'])));

test('R11 keep-old: claim-route card unchanged on a 429', async () => {
  const row = SCENARIOS[0];
  const { expected: _expected, ...scenario } = row;
  const claimRouteInputs = { async load() {
    return { kind: 'scenario', scenario, asOf: AS_OF, labels: new Map(row.covers.map(cover => [cover.id, `your ${cover.kind.replace('_', '-')} cover`])),
      wording: row.covers.flatMap(cover => cover.terms.map(term => ({ ref: term.ref, documentId: 'doc-own-quality', page: 1, text: term.text, tier: 'own_pdf', holdingId: 'hold-quality' }))), exclusionsRead: true };
  } };
  const question = "Which policy should I claim from for mum's surgery, bill 2 lakh?";
  const env = { ...PROD_FLAGS, CHAT_CLAIM_ROUTE_ENABLED: 'true' };
  const baseline = await createOfflineChat({ mode: 'ok', taskAware: true, env, claimRouteInputs }).ask(question);
  const events = [];
  const agent = () => ({ async generate() { throw { statusCode: 429 }; } });
  const failing = await createOfflineChat({ mode: 'ok', taskAware: true, env, claimRouteInputs, agent, onEvent: event => events.push(event) }).ask(question);
  assert.notEqual(failing.answer.answer, PROVIDER_UNAVAILABLE_TEXT);
  assert.equal(failing.answer.answer, baseline.answer.answer);
  assert.equal(events.filter(event => event.event === 'chat_provider_unavailable').length, 0);
});

test('R12: the code-built #694 checklist ask stays when the provider returns 429 (same as a 400)', async () => {
  const env = { ...MODEL_ENV, CHAT_ROUTER_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_CLARIFY_ENABLED: 'true' };
  const question = 'Mum is admitted for knee surgery, will the claim be paid?';
  const turn = async statusCode => {
    const events = [];
    const agent = () => ({ async generate() { throw { statusCode }; } });
    const { answer } = await createOfflineChat({ mode: 'cite', env, family: true, agent, onEvent: event => events.push(event) }).ask(question);
    return { answer, events };
  };
  const runA = await turn(400);
  assert.ok(runA.answer.card.clarifications, 'run A checklist ask expected');
  const runB = await turn(429);
  assert.deepEqual(runB.answer.card.clarifications, runA.answer.card.clarifications);
  assert.notEqual(runB.answer.answer, PROVIDER_UNAVAILABLE_TEXT);
  assert.equal(runB.events.filter(event => event.event === 'chat_provider_unavailable').length, 0);
});
