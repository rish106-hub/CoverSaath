import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { CARD_SHADOW_CODES, beginCardShadow } from '../src/backend/services/chat-card-shadow.js';
import { fillQuestionForm } from '../src/features/policy-record/question-form.js';

// CARD-D1: the comparison card shadow hook behind CHAT_CARD_SHADOW_ENABLED, through the real chat service and the offline harness.
// Why it exists: proves the flag changes nothing a user sees (stream events, stored exchange, provider calls) and that a turn emits exactly one
// `chat_card_shadow` event whose card code is closed. Synthetic data only; the harness has no database, so card inputs arrive through the injected port.

const PROD_FLAGS = Object.freeze(Object.fromEntries(['CHAT_ADMISSION_FOCUS_ENABLED', 'CHAT_CASE_RETRIEVAL_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_CONTACT_MEMBERS_ENABLED',
  'CHAT_DEPENDS_CONTACT_ENABLED', 'CHAT_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_PED_CONTEXT_ENABLED', 'CHAT_ROUTER_ENABLED', 'CHAT_VERDICT_ENABLED',
  'DOCUMENT_READBACK_ENABLED', 'FSS_HANDOFF_ENABLED', 'HOLDINGS_ENABLED', 'MEMORY_ENABLED', 'REFERENCE_DATA_ENABLED', 'REVIEWED_TERMS_ENABLED', 'POLICY_FACTS_ENABLED'].map(key => [key, 'true'])));
const CLOCK = '2026-12-22T06:00:00.000Z';

const Q = Object.freeze([
  { id: 'cover-maternity', message: 'Is maternity covered?' },
  { id: 'cover-day-care-both', message: 'Is day care covered in both policies?', options: { holdingIds: ['holding-a', 'holding-b'] } },
  { id: 'decline-personal', message: 'What is my policy number?' },
]);

const workingPort = () => {
  const calls = [];
  return {
    calls,
    async load(input) { calls.push(input); return input.holdingIds.map(id => ({ holding: { id }, memoryFacts: [], members: [], productTerms: null })); },
  };
};

async function turn(question, { flag, port = null } = {}) {
  const serviceEvents = [];
  const sent = [];
  const exchanges = [];
  const env = { ...PROD_FLAGS, ...(flag === undefined ? {} : { CHAT_CARD_SHADOW_ENABLED: flag }) };
  const chat = createOfflineChat({
    mode: 'ok', taskAware: true, sent, exchanges, clock: CLOCK, env, ...(port ? { cardInputs: port } : {}), ...(question.options ?? {}),
    onEvent: event => serviceEvents.push(event),
  });
  const result = await chat.ask(question.message);
  return { ...result, sent, exchanges, shadowEvents: serviceEvents.filter(event => event.event === 'chat_card_shadow') };
}

// The stored exchange carries a wall-clock latency, the only field that differs between two runs of the same turn.
const withoutLatency = value => JSON.parse(JSON.stringify(value, (key, item) => (key === 'latencyMs' ? undefined : item)));
const visible = run => ({ stream: JSON.stringify(run.events), exchanges: withoutLatency(run.exchanges), providerCalls: run.sent.length });

test('C01: flag unset and flag false emit nothing and never touch the port', async () => {
  for (const question of Q) {
    const port = workingPort();
    const unset = await turn(question, { flag: undefined, port });
    const off = await turn(question, { flag: 'false', port });
    assert.equal(unset.shadowEvents.length + off.shadowEvents.length, 0, question.id);
    assert.equal(port.calls.length, 0, question.id);
    assert.equal(JSON.stringify(unset.events), JSON.stringify(off.events), question.id);
  }
});

test('C02: flag on leaves the stream, the stored exchange and the provider calls identical', async () => {
  for (const question of Q) {
    const on = await turn(question, { flag: 'true', port: workingPort() });
    const off = await turn(question, { flag: undefined });
    assert.deepEqual(visible(on), visible(off), question.id);
  }
});

test('C03: flag on emits exactly one event per turn with a closed card code', async () => {
  for (const question of Q) {
    const run = await turn(question, { flag: 'true', port: workingPort() });
    assert.equal(run.shadowEvents.length, 1, question.id);
    const { cardCode } = run.shadowEvents[0];
    assert.ok(cardCode === null || CARD_SHADOW_CODES.includes(cardCode), `${question.id}: ${cardCode}`);
  }
});

test('C04: a down port is swallowed and the turn is unchanged', async () => {
  const port = { async load() { throw new Error('card port down'); } };
  const question = Q[0];
  const on = await turn(question, { flag: 'true', port });
  const off = await turn(question, { flag: undefined });
  assert.deepEqual(visible(on), visible(off));
  assert.equal(on.shadowEvents.length, 1);
  assert.ok(['inputs_failed', 'no_read_grant', 'no_holdings'].includes(on.shadowEvents[0].cardCode));
});

test('C05: card inputs read no product terms through an FSS link owned by another household', async () => {
  const { createCardInputs } = await import('../src/backend/services/card-inputs.js');
  const reads = [];
  const scoped = [];
  const links = { 'holding-a': { householdId: 'household-other', versionId: 'version-a' }, 'holding-b': { householdId: 'household-own', versionId: 'version-b' } };
  const inputs = createCardInputs({
    memoryFacts: { async listCurrent(args) { scoped.push(args.householdId); return { facts: [] }; } },
    holdingMemberRepository: { async list(args) { scoped.push(args.householdId); return { members: [] }; } },
    fssHandoffs: { async linkFor(holdingId) { return links[holdingId] ?? null; } },
    referenceCache: { async get(key) { reads.push(key); return null; } },
    productTerms: { async productTermsFor() { reads.push('terms'); return null; } },
  });
  const loaded = await inputs.load({ householdId: 'household-own', adultId: 'adult-1', holdingIds: ['holding-a', 'holding-b'] });
  assert.deepEqual(loaded.map(row => row.productTerms), [null, null]);
  assert.deepEqual(scoped, ['household-own', 'household-own', 'household-own', 'household-own']);
  assert.equal(reads.length, 1, 'only the own-household link reaches the reference cache');
  assert.ok(!reads.some(key => String(key).includes('version-a')), 'the foreign link version is never read');
});

test('WC9 the coverage flag reaches the card shadow form and changes nothing when off', () => {
  const message = 'Are tests before admission covered?';
  const on = beginCardShadow({ env: { CHAT_CARD_SHADOW_ENABLED: 'true', QUESTION_FORM_WORD_COVERAGE_ENABLED: 'true' }, message });
  assert.equal(on.filled.reason, null);
  const off = beginCardShadow({ env: { CHAT_CARD_SHADOW_ENABLED: 'true' }, message });
  assert.equal(JSON.stringify(off.filled), JSON.stringify(fillQuestionForm(message)));
  assert.notEqual(off.filled.reason, null);
});
