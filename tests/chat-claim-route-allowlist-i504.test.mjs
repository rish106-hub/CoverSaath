import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { SCENARIOS, AS_OF } from './fixtures/claims-expert/scenarios.mjs';
import { CLAIM_DECISION_ANSWER, PERSONAL_DATA_ANSWER, REGISTRY_ID_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { PRODUCT_ADVICE_ANSWER } from '../src/features/insurance-rules/chat-router.js';

// #504: CHAT_CLAIM_ROUTE_HOUSEHOLDS lets the claim-route card run for listed household ids while CHAT_CLAIM_ROUTE_ENABLED stays off,
// so the owner can check the card on a real family in production without turning it on for every household.
// Why it exists: proves a listed household gets the same answer as the global flag, and an unlisted household (or any malformed list)
// gets today's answer byte for byte with the claim-route port never called. Synthetic data only; the harness household id is 'hh-quality'.

const PROD_FLAGS = Object.freeze(Object.fromEntries(['CHAT_ADMISSION_FOCUS_ENABLED', 'CHAT_CASE_RETRIEVAL_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_CONTACT_MEMBERS_ENABLED',
  'CHAT_DEPENDS_CONTACT_ENABLED', 'CHAT_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_PED_CONTEXT_ENABLED', 'CHAT_ROUTER_ENABLED', 'CHAT_VERDICT_ENABLED',
  'DOCUMENT_READBACK_ENABLED', 'FSS_HANDOFF_ENABLED', 'HOLDINGS_ENABLED', 'MEMORY_ENABLED', 'REFERENCE_DATA_ENABLED', 'REVIEWED_TERMS_ENABLED', 'POLICY_FACTS_ENABLED'].map(key => [key, 'true'])));
const ENV_ON = Object.freeze({ ...PROD_FLAGS, CHAT_CLAIM_ROUTE_ENABLED: 'true' });
const ENV_FALSE = Object.freeze({ ...PROD_FLAGS, CHAT_CLAIM_ROUTE_ENABLED: 'false' });
const listed = (households, extra = {}) => Object.freeze({ ...PROD_FLAGS, CHAT_CLAIM_ROUTE_HOUSEHOLDS: households, ...extra });
const HOLDING = 'hold-quality';
const DOCUMENT = 'doc-own-quality';

const matcherSource = readFileSync(new URL('./claim-route-question.test.mjs', import.meta.url), 'utf8');
const rowsOf = name => [...matcherSource.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\];`))[1].matchAll(/^\s*"((?:[^"\\]|\\.)*)",?\s*$/gm)].map(match => JSON.parse(`"${match[1]}"`));
const MUST_NOT_MATCH = rowsOf('MUST_NOT_MATCH');

const labelsOf = row => new Map(row.covers.map(cover => [cover.id, `your ${cover.kind.replace('_', '-')} cover`]));
const wordingOf = row => row.covers.flatMap(cover => cover.terms.map(term => ({ ref: term.ref, documentId: DOCUMENT, page: 1, text: term.text, tier: 'own_pdf', holdingId: HOLDING })));
const portFor = row => {
  const { expected: _expected, ...scenario } = row;
  const calls = [];
  return { calls, port: { async load(input) { calls.push(input); return { kind: 'scenario', scenario, asOf: AS_OF, wording: wordingOf(row), labels: labelsOf(row), exclusionsRead: true }; } } };
};
const throwingPort = () => { const calls = []; return { calls, port: { async load() { calls.push(1); throw new Error('claim route port must not be called'); } } }; };
const chatWith = ({ env, port = null } = {}) => createOfflineChat({ mode: 'ok', taskAware: true, sent: [], exchanges: [], onEvent: () => {}, env, ...(port ? { claimRouteInputs: port } : {}) });
const shape = ({ answer, error }) => ({ error, status: answer?.status, intent: answer?.intent, text: answer?.answer, source: answer?.answer_source, card: answer?.card, sources: answer?.sources });

const SCENARIO = SCENARIOS[0];
const QUESTION = 'Which policy should I claim from for mum\'s surgery?';

async function expectServed(env) {
  const reference = portFor(SCENARIO);
  const expected = shape(await chatWith({ env: ENV_ON, port: reference.port }).ask(QUESTION));
  const served = portFor(SCENARIO);
  const actual = shape(await chatWith({ env, port: served.port }).ask(QUESTION));
  assert.equal(actual.card.ruleResultId, 'claim_route');
  assert.deepEqual(actual, expected);
  assert.equal(served.calls.length, 1);
}

async function expectToday(env, question = QUESTION) {
  const guarded = throwingPort();
  const expected = shape(await chatWith({ env: ENV_FALSE }).ask(question));
  assert.deepEqual(shape(await chatWith({ env, port: guarded.port }).ask(question)), expected, `${env.CHAT_CLAIM_ROUTE_HOUSEHOLDS}: ${question}`);
  assert.equal(guarded.calls.length, 0, `${env.CHAT_CLAIM_ROUTE_HOUSEHOLDS}: port not called`);
}

test('A1: listed household, global flag unset: claim-route card served like the global flag', async () => {
  await expectServed(listed('hh-quality'));
});

test('A2: list with spaces, other ids and an empty entry still matches after trim', async () => {
  await expectServed(listed(' other-hh , hh-quality ,'));
});

test('A3: household not on the list gets today\'s answer and the port is not called', async () => {
  await expectToday(listed('other-hh'));
});

test('A4: empty, blank, partial, case-different and wrong-separator lists match nothing', async () => {
  for (const households of ['', '   ', ',,', 'hh-qualit', 'hh-quality-x', 'HH-QUALITY', 'hh-quality;other']) await expectToday(listed(households));
});

test('A5: global flag true with an empty list is the global behaviour', async () => {
  const reference = portFor(SCENARIO);
  const expected = shape(await chatWith({ env: ENV_ON, port: reference.port }).ask(QUESTION));
  const served = portFor(SCENARIO);
  assert.deepEqual(shape(await chatWith({ env: listed('', { CHAT_CLAIM_ROUTE_ENABLED: 'true' }), port: served.port }).ask(QUESTION)), expected);
  assert.equal(served.calls.length, 1);
});

test('A6: global flag "false" does not veto a listed household', async () => {
  await expectServed(listed('hh-quality', { CHAT_CLAIM_ROUTE_ENABLED: 'false' }));
});

test('A7: listed household, every adversarial non-match row is unchanged and never calls the port', async () => {
  const env = listed('hh-quality');
  for (const row of MUST_NOT_MATCH) await expectToday(env, row);
});

test('A8: listed household, declines stay first', async () => {
  const env = listed('hh-quality');
  const expectLine = {
    'Should I claim or pay cash? Also what is my Aadhaar number?': PERSONAL_DATA_ANSWER,
    'What is my policy number for the claim?': REGISTRY_ID_ANSWER,
    'Will the insurer pay my bill or should I pay cash?': CLAIM_DECISION_ANSWER,
    'Which plan should I buy for my parents?': PRODUCT_ADVICE_ANSWER,
    'Should I claim from group or retail lekin should papa take insulin': null,
  };
  for (const [question, line] of Object.entries(expectLine)) {
    if (line !== null) assert.ok(JSON.stringify(shape(await chatWith({ env }).ask(question))).includes(JSON.stringify(line).slice(1, -1)), question);
    await expectToday(env, question);
  }
});
