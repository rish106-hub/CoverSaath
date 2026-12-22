// Provider-routed gateway tasks, the household redaction gate, routing and the provider_calls audit.
// Synthetic data only. No live provider call: the AI SDK agent is a local stub.
import assert from 'node:assert/strict';
import test from 'node:test';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { seedWorld } from './support/postgres-fixtures.mjs';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createMemoryBudget, createModelGateway } from '../src/features/ai-analysis/index.js';
import { gateText, gateTextForHousehold, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { validateTaskOutput } from '../src/features/ai-analysis/schemas.js';
import { unknownOutput } from '../src/features/ai-analysis/gateway-contract.js';
import { redactionReport } from '../src/backend/repositories/provider-call-repository.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

const opts = postgresTestOptions();
const NAMES = [{ kind: 'NAME', value: 'Asha Verma' }, { kind: 'NAME', value: 'Ravi Verma' }];
const loadKnownIdentifiers = async householdId => { assert.equal(typeof householdId, 'string'); return NAMES; };

// Synthetic personal data, every value invented. Each pattern below must find nothing in an outbound payload.
const FIXTURE = [
  'Hi, I am Asha Verma and my husband is Ravi.',
  'Aadhaar 2345 6789 0123, PAN ABCDE1234F, mobile 9876543210, email asha.verma@example.test.',
  'DOB 14/03/1985. Policy no: HDF/2024/0099887. Member ID: MBR-445566. Pincode 560034.',
  'Asha asked whether room rent is capped.',
].join(' ');
const LEAK_PATTERNS = [
  /\b\d{4}\s?\d{4}\s?\d{4}\b/, /\b[A-Z]{5}\d{4}[A-Z]\b/, /\b[6-9]\d{9}\b/, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[a-z]{2,}/i,
  /14\/03\/1985/, /HDF\/2024\/0099887/, /MBR-445566/, /\b560034\b/, /Asha/i, /Ravi/i, /Verma/i,
];

const ENV = {
  CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
  ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};

async function chatInput(householdId, question = FIXTURE) {
  const { gated, rehydrate } = await gateTextForHousehold(question, { householdId, loadKnownIdentifiers });
  const fact = await gateTextForHousehold('Room rent limit', { householdId, loadKnownIdentifiers });
  const value = await gateTextForHousehold('1% of sum insured per day', { householdId, loadKnownIdentifiers });
  const input = sealModelInput('chat_answer', { payload: { question: gated, history: [], facts: [{ fact_id: 'fact_0123456789abcdef01234567', label: fact.gated, value: value.gated }] } });
  return { input, rehydrate };
}

function stubAgent(sent, output) {
  return settings => ({ generate: async ({ prompt }) => { sent.push(`${settings.instructions}\n${prompt}`); return { output, totalUsage: { inputTokens: 100, outputTokens: 20 } }; } });
}

test('the household gate leaves no synthetic PII in the payload and rehydrates only person tokens', async () => {
  const { gated, rehydrate } = await gateTextForHousehold(FIXTURE, { householdId: 'h1', loadKnownIdentifiers });
  for (const pattern of LEAK_PATTERNS) assert.doesNotMatch(gated.text, pattern, String(pattern));
  assert.match(gated.text, /\{\{PERSON_1\}\}/);
  assert.match(gated.text, /560XXX/, 'a pincode keeps its first three digits');
  assert.equal(rehydrate('Hello {{PERSON_1}}, see {{PERSON_2}}.'), 'Hello Asha Verma, see Ravi Verma.');
  assert.equal(rehydrate('Phone {{PHONE_1}}'), 'Phone {{PHONE_1}}');
  assert.equal(gated.placeholderCount > 5, true);
});

test('the household gate refuses ciphertext, raw token syntax and a missing loader', async () => {
  await assert.rejects(gateTextForHousehold('value enc2.k1.AAAAAAAAAAAA.BBBB.CCCC', { householdId: 'h1', loadKnownIdentifiers }), { code: 'RESTRICTED_EVIDENCE' });
  await assert.rejects(gateTextForHousehold('ask {{PERSON_1}} now', { householdId: 'h1', loadKnownIdentifiers }), { code: 'RESTRICTED_EVIDENCE' });
  await assert.rejects(gateTextForHousehold('ask <NAME_1> now', { householdId: 'h1', loadKnownIdentifiers }), { code: 'RESTRICTED_EVIDENCE' });
  await assert.rejects(gateTextForHousehold('hello', { householdId: 'h1' }), { code: 'PRIVACY_GATE_MALFORMED' });
  await assert.rejects(gateTextForHousehold('hello', { householdId: 'h1', loadKnownIdentifiers: async () => { throw new Error('boom'); } }), /boom/);
});

test('names reach the gate only through the loader: a prompt builder never sees them', async () => {
  let loaded = 0;
  const loader = async () => { loaded += 1; return NAMES; };
  await gateTextForHousehold('Asha here', { householdId: 'h1', loadKnownIdentifiers: loader });
  assert.equal(loaded, 1);
  // Document-style gating without seeds leaves a lone first name; the household profile does not.
  assert.match(gateText('Asha said hello', { knownIdentifiers: NAMES }).text, /Asha/);
  assert.doesNotMatch((await gateTextForHousehold('Asha said hello', { householdId: 'h1', loadKnownIdentifiers: loader })).gated.text, /Asha/);
});

test('outbound payload holds no PII and the audit row holds counts and a digest, never text', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'gw');
  const sent = [];
  const gateway = createChatModelGateway({
    env: ENV, router: createModelRouter({ env: ENV }), providerCalls: services.providerCalls,
    budgetFor: createHouseholdDayBudget({ maxUsd: 1 }), loadModel: async () => ({ stub: true }),
    createAgent: stubAgent(sent, { ...V6_FIELDS, status: 'extracted_unverified', answer: 'Room rent is capped at 1% of the sum insured per day.', factsUsed: ['fact_0123456789abcdef01234567'] }),
  });
  const { input } = await chatInput(household);
  const result = await gateway.call({ task: 'chat_answer', input, householdId: household });
  assert.equal(result.output.status, 'extracted_unverified');
  assert.equal(sent.length, 1);
  for (const pattern of LEAK_PATTERNS) assert.doesNotMatch(sent[0], pattern, String(pattern));
  const rows = await services.providerCalls.listForHousehold(household);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual([row.purpose, row.provider, row.model, row.status], ['chat_answer', 'anthropic', 'claude-sonnet-5-5', 'ok']);
  assert.match(row.payload_sha256, /^[0-9a-f]{64}$/);
  assert.equal(row.input_tokens, 100);
  assert.ok(row.cost_paise > 0);
  const report = JSON.parse(row.redaction_report_json);
  assert.ok(report.placeholders >= 6 && report.gatedSlots === 3 && report.gateVersion);
  assert.deepEqual(Object.keys(report).sort(), ['gateVersion', 'gatedBytes', 'gatedSlots', 'placeholders', 'promptVersion', 'reasonCodes']);
  // The prompt version is a code label (grounded prompt pack), never prompt text.
  assert.match(report.promptVersion, /^grounded-pack-v\d+\/chat_answer@grounded-v\d+$/);
  assert.doesNotMatch(JSON.stringify(row), /room rent|Asha|HDF|sum insured/i, 'no payload text in the row');
});

test('no key: the call returns a typed unknown, dispatches nothing and is audited', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'nk');
  const env = { ...ENV, ANTHROPIC_API_KEY: '' };
  let loaded = 0;
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: services.providerCalls, budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async () => { loaded += 1; return {}; }, createAgent: () => { throw new Error('must not run'); },
  });
  const { input } = await chatInput(household);
  const result = await gateway.call({ task: 'chat_answer', input, householdId: household });
  assert.equal(result.output.status, 'unknown');
  assert.equal(result.metadata.calls, 0);
  assert.equal(result.metadata.unavailableReason, 'key_missing');
  assert.equal(loaded, 0);
  const [row] = await services.providerCalls.listForHousehold(household);
  assert.equal(row.status, 'provider_unavailable');
  assert.equal(row.input_tokens + row.output_tokens + row.cost_paise, 0);
});

test('flag off: typed unknown, no provider, no audit row', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'fo');
  for (const flag of [undefined, 'TRUE', '1', 'yes']) {
    const env = { ...ENV, CHAT_MODEL_ENABLED: flag };
    const gateway = createChatModelGateway({ env, router: createModelRouter({ env }), providerCalls: services.providerCalls, createAgent: () => { throw new Error('must not run'); } });
    assert.equal(gateway.enabled, false);
    const result = await gateway.call({ task: 'intent_classify', input: {}, householdId: household });
    assert.deepEqual(result.output, unknownOutput('intent_classify'));
    assert.equal(result.metadata.unavailableReason, 'flag_off');
  }
  assert.equal((await services.providerCalls.listForHousehold(household)).length, 0);
});

test('only gate-minted input passes: a hand-made payload is refused before any provider', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'ug');
  const gateway = createChatModelGateway({
    env: ENV, router: createModelRouter({ env: ENV }), providerCalls: services.providerCalls, budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    createAgent: () => { throw new Error('must not run'); },
  });
  const forged = { payload: { question: 'Asha 9876543210', history: [], facts: [] } };
  await assert.rejects(gateway.call({ task: 'chat_answer', input: forged, householdId: household }), { code: 'ungated_model_input' });
  const [row] = await services.providerCalls.listForHousehold(household);
  assert.equal(row.status, 'ungated_model_input');
  assert.equal(row.payload_sha256, null);
});

test('B4: a provider error without a code is stored as provider_http_429, with the pinned provider and no message text', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'gw429');
  const gateway = createChatModelGateway({
    env: ENV, router: createModelRouter({ env: ENV }), providerCalls: services.providerCalls,
    budgetFor: createHouseholdDayBudget({ maxUsd: 1 }), loadModel: async () => ({ stub: true }),
    createAgent: () => ({ generate: async () => { throw Object.assign(new Error('rate limited for Ravi Bearer sk-secret'), { statusCode: 429 }); } }),
  });
  const { input } = await chatInput(household);
  await assert.rejects(gateway.callRouted({ task: 'chat_answer', input, householdId: household, authorize: async () => ({ grantId: 'g' }) }), { code: 'provider_failure', errorClass: 'http_429' });
  const rows = await services.providerCalls.listForHousehold(household);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].status, rows[0].provider], ['provider_http_429', 'anthropic']);
  assert.doesNotMatch(JSON.stringify(rows[0]), /Ravi|sk-secret|rate limited/);
});

test('review: provider error codes map to closed classes; unknown codes never leak into status', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'gwcode');
  const statusFor = async code => {
    const gateway = createChatModelGateway({
      env: ENV, router: createModelRouter({ env: ENV }), providerCalls: services.providerCalls,
      budgetFor: createHouseholdDayBudget({ maxUsd: 1 }), loadModel: async () => ({ stub: true }),
      createAgent: () => ({ generate: async () => { throw Object.assign(new Error('x'), { code }); } }),
    });
    const { input } = await chatInput(household);
    await assert.rejects(gateway.callRouted({ task: 'chat_answer', input, householdId: household, authorize: async () => ({ grantId: 'g' }) }));
    const rows = await services.providerCalls.listForHousehold(household);
    return rows.map(r => r.status);
  };
  const seen = new Set();
  for (const [code, want] of [['ECONNRESET', 'provider_network'], ['ETIMEDOUT', 'provider_timeout'], ['Some-Code', 'provider_unknown']]) {
    const all = await statusFor(code);
    assert.ok(all.includes(want), `${code} -> ${want}, got ${all}`);
    for (const s of all) seen.add(s);
  }
  for (const s of seen) assert.match(s, /^[a-z][a-z0-9_]{1,63}$/);
});

test('review: repository stores an invalid outcome as error and keeps the row', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'gwbad');
  await services.providerCalls.record({ task: 'chat_answer', outcome: 'foo-bar', provider: 'anthropic', model: 'm', householdId: household });
  const rows = await services.providerCalls.listForHousehold(household);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'error');
});

test('routing: deepseek, kimi and openai have SDK adapters but stay unavailable without a key and rates; routes follow purpose and tier', () => {
  for (const [provider, keyEnv] of [['deepseek', 'DEEPSEEK_API_KEY'], ['kimi', 'MOONSHOT_API_KEY'], ['openai', 'OPENAI_API_KEY']]) {
    const env = { MODEL_PROVIDERS: provider, [keyEnv]: 'k' };
    const route = createModelRouter({ env, routes: { chat_answer: [{ provider, tier: 'default' }] } }).resolve('chat_answer');
    assert.deepEqual([route.status, route.reason, route.provider], ['unavailable', 'rates_missing', provider]);
  }
  const router = createModelRouter({ env: ENV });
  assert.equal(router.resolve('chat_answer').model, 'claude-sonnet-5-5');
  assert.equal(router.resolve('fact_extract').model, 'claude-sonnet-5-5');
  assert.equal(router.resolve('intent_classify').model, 'claude-haiku-5-5');
  assert.equal(router.resolve('embed').reason, 'provider_not_enabled');
  assert.equal(createModelRouter({ env: { ...ENV, MODEL_PROVIDERS: 'openai' } }).resolve('chat_answer').reason, 'key_missing');
  assert.equal(createModelRouter({ env: { ...ENV, MODEL_PROVIDERS: 'voyage' } }).resolve('chat_answer').reason, 'provider_not_enabled');
  assert.equal(createModelRouter({ env: { ...ENV, ANTHROPIC_OUTPUT_USD_PER_MILLION: '' } }).resolve('chat_answer').reason, 'rates_missing');
  assert.equal(JSON.stringify(createModelRouter({ env: { ...ENV, ANTHROPIC_API_KEY: '' } }).resolve('chat_answer')).includes('test-key'), false);
});

test('model output status is only extracted_unverified, conflicting or unknown; grounding is checked by code', () => {
  const facts = [{ fact_id: 'fact_0123456789abcdef01234567', label: 'Room rent', value: '1% of sum insured' }];
  const input = { payload: { question: 'What is the limit?', history: [], facts } };
  const ok = { ...V6_FIELDS, status: 'extracted_unverified', answer: 'The limit is 1% of the sum insured.', factsUsed: [facts[0].fact_id] };
  assert.deepEqual(validateTaskOutput('chat_answer', ok, input), ok);
  assert.throws(() => validateTaskOutput('chat_answer', { ...ok, status: 'confirmed' }, input), { code: 'invalid_schema' });
  assert.throws(() => validateTaskOutput('chat_answer', { ...ok, status: 'proven' }, input), { code: 'invalid_schema' });
  assert.throws(() => validateTaskOutput('chat_answer', { ...ok, factsUsed: ['fact_ffffffffffffffffffffffff'] }, input), { code: 'missing_citation' });
  assert.throws(() => validateTaskOutput('chat_answer', { ...ok, answer: 'Your claim is guaranteed to be paid.' }, input), { code: 'unsupported_claim' });
  const extract = { payload: { text: 'Waiting period is 24 months.', keys: ['waiting_period'] } };
  assert.doesNotThrow(() => validateTaskOutput('fact_extract', { status: 'extracted_unverified', facts: [{ key: 'waiting_period', value: '24 months', quote: 'Waiting period is 24 months.', status: 'extracted_unverified' }] }, extract));
  assert.throws(() => validateTaskOutput('fact_extract', { status: 'extracted_unverified', facts: [{ key: 'waiting_period', value: '12 months', quote: 'Waiting period is 12 months.', status: 'extracted_unverified' }] }, extract), { code: 'quote_not_found' });
  assert.throws(() => validateTaskOutput('fact_extract', { status: 'unknown', facts: [{ key: 'other', value: null, quote: '', status: 'unknown' }] }, extract), { code: 'field_not_requested' });
  assert.doesNotThrow(() => validateTaskOutput('intent_classify', { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, { payload: { text: 'hi', intents: ['general'] } }));
  assert.doesNotThrow(() => validateTaskOutput('embed', unknownOutput('embed'), { payload: { texts: [{ text: 'a' }] } }));
});

test('redactionReport keeps counts only', () => {
  const report = redactionReport({ gateVersion: 'knowvia-privacy-evidence-v11', gatedSlots: 2, placeholders: 5, reasonCodes: 1, gatedBytes: 40, text: 'Asha', kinds: ['NAME'] });
  assert.deepEqual(report, { gateVersion: 'knowvia-privacy-evidence-v11', gatedSlots: 2, placeholders: 5, reasonCodes: 1, gatedBytes: 40 });
});

test('provider_calls: ownership scope and erasure', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const a = await seedWorld(handle.pool, 'pa');
  const b = await seedWorld(handle.pool, 'pb');
  const event = { task: 'chat_answer', outcome: 'ok', provider: 'anthropic', model: 'claude-sonnet-5-5', inputTokens: 1, outputTokens: 1, costUsd: 0.001, gatedSlots: 1, placeholders: 1, reasonCodes: 1, gatedBytes: 4 };
  await services.providerCalls.record({ ...event, householdId: a.household });
  await services.providerCalls.record({ ...event, householdId: b.household });
  await services.providerCalls.record({ ...event, householdId: null });
  assert.equal((await services.providerCalls.listForHousehold(a.household)).length, 1, 'household A reads only its own rows');
  await assert.rejects(services.providerCalls.record({ ...event, householdId: 'no-such-household' }), /household/);
  await assert.rejects(handle.pool.query("UPDATE provider_calls SET status = 'x'"), /append-only/);
  assert.equal(await services.providerCalls.eraseForHousehold(a.household), 1);
  assert.equal((await services.providerCalls.listForHousehold(a.household)).length, 0);
  assert.equal((await services.providerCalls.listForHousehold(b.household)).length, 1, 'household B untouched');
});

test('embedding calls pass the same gate and audit: gated text, typed unknown without a route, forged input refused', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'em');
  const gateway = createChatModelGateway({
    env: ENV, router: createModelRouter({ env: ENV }), providerCalls: services.providerCalls, budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    createAgent: () => { throw new Error('must not run'); },
  });
  const { gated } = await gateTextForHousehold(FIXTURE, { householdId: household, loadKnownIdentifiers }); const gatedText = gated.text ?? gated;
  for (const pattern of LEAK_PATTERNS) assert.doesNotMatch(gatedText, pattern);
  const input = sealModelInput('embed', { payload: { texts: [{ text: gated }] } });
  const result = await gateway.call({ task: 'embed', input, householdId: household });
  assert.equal(result.output.status, 'unknown');
  assert.equal(result.metadata.calls, 0);
  await assert.rejects(gateway.call({ task: 'embed', input: { payload: { texts: [{ text: 'Asha 9876543210' }] } }, householdId: household }), { code: 'ungated_model_input' });
  const rows = await services.providerCalls.listForHousehold(household);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.purpose === 'embed'));
  assert.ok(rows.some(row => row.status === 'ungated_model_input' && row.payload_sha256 === null));
  assert.doesNotMatch(JSON.stringify(rows), /Asha|9876543210/);
});

test('the per-household daily budget over the database ledger accepts a real household id (scope fits the column check)', opts, async t => {
  const { services } = await freshDatabase(t);
  const budgetFor = createHouseholdDayBudget({ ledger: services.runtimeLimits, maxUsd: 1, clock: () => new Date('2026-11-17T10:00:00Z') });
  const scope = budgetFor('household-dafa6b79-0d60-4128-9303-054a43530909');
  const reservation = await scope.reserve(0.01, { task: 'chat_answer' });
  assert.ok(reservation, 'a reservation under a real household id must succeed');
  await scope.settle(reservation, 0.005);
  const other = budgetFor('household-11111111-2222-3333-4444-555555555555');
  assert.ok(await other.reserve(0.01, { task: 'chat_answer' }), 'each household has its own scope');
});

// Turn id on the audit row (migration 095). A live stub gateway whose runner cannot call out: no paid call, one event per execute.
const TURN_TASK = 'chat_answer';
const unavailableRunner = async () => ({ unavailable: true, provider: 'stub', model: 'stub-m', reason: 'flag_off' });
const turnGateway = onEvent => createModelGateway({ mode: 'live', budget: createMemoryBudget(1), liveRunner: unavailableRunner, onEvent });
const turnInput = async householdId => (await chatInput(householdId)).input;

test('N1: execute passes an optional turnId to the event', async () => {
  const events = [];
  await turnGateway(event => events.push(event)).execute({ task: TURN_TASK, input: await turnInput('h1'), reservationUsd: 0.001, turnId: 'turn-0001' });
  assert.equal(events.length, 1);
  assert.equal(events[0].turnId, 'turn-0001');
});

test('N2: without a turnId the event has no turnId key', async () => {
  const events = [];
  await turnGateway(event => events.push(event)).execute({ task: TURN_TASK, input: await turnInput('h1'), reservationUsd: 0.001 });
  assert.equal(events.length, 1);
  assert.equal('turnId' in events[0], false);
});

test('N11: a turnId that is not an opaque id is dropped from the event', async () => {
  const events = [];
  await turnGateway(event => events.push(event)).execute({ task: TURN_TASK, input: await turnInput('h1'), reservationUsd: 0.001, turnId: 'Asha Verma 9876543210' });
  assert.equal(events.length, 1);
  assert.equal('turnId' in events[0], false);
});

test('N3-N8: turn_id is stored on the audit row, is NULL without one, and a bad id never loses the row', opts, async t => {
  const { services, handle } = await freshDatabase(t);
  const { household } = await seedWorld(handle.pool, 'tn1');
  const other = await seedWorld(handle.pool, 'tn2');
  const pending = [];
  const gateway = turnGateway(event => pending.push(services.providerCalls.record(event)));
  const settle = async () => { await Promise.all(pending.splice(0)); };
  const rowsFor = async householdId => services.providerCalls.listForHousehold(householdId);

  // N3: a call with a turnId stores it.
  await gateway.execute({ task: TURN_TASK, input: await turnInput(household), reservationUsd: 0.001, householdId: household, turnId: 'turn-0001' });
  await settle();
  let rows = await rowsFor(household);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].turn_id, 'turn-0001');

  // N4: a call without one stores NULL.
  await gateway.execute({ task: TURN_TASK, input: await turnInput(household), reservationUsd: 0.001, householdId: household });
  await settle();
  rows = await rowsFor(household);
  assert.equal(rows.length, 2);
  assert.equal(rows.filter(row => row.turn_id === null).length, 1);

  // N5: an ungated input still carries the turn id on its audit row.
  const forged = { payload: { question: 'x', history: [], facts: [] } };
  await assert.rejects(gateway.execute({ task: TURN_TASK, input: forged, reservationUsd: 0.001, householdId: household, turnId: 'turn-ungated' }), { code: 'ungated_model_input' });
  await settle();
  rows = await rowsFor(household);
  const ungated = rows.find(row => row.status === 'ungated_model_input');
  assert.equal(ungated.turn_id, 'turn-ungated');

  // N6: a malformed turn id is written as NULL and the row still exists.
  const base = { task: TURN_TASK, outcome: 'ok', provider: 'stub', model: 'stub-m', householdId: household };
  const before = (await rowsFor(household)).length;
  await services.providerCalls.record({ ...base, turnId: 'bad id' });
  await services.providerCalls.record({ ...base, turnId: 'x'.repeat(101) });
  await services.providerCalls.record({ ...base, turnId: 42 });
  await services.providerCalls.record({ ...base, turnId: { a: 1 } });
  rows = await rowsFor(household);
  assert.equal(rows.length, before + 4);
  assert.equal(rows.filter(row => row.turn_id === null).length, 5);

  // N7: the row stays append-only.
  await assert.rejects(handle.pool.query("UPDATE provider_calls SET turn_id = 'x'"), /append-only/);

  // N8: household erasure removes the turn-id row and leaves another household's row.
  await gateway.execute({ task: TURN_TASK, input: await turnInput(other.household), reservationUsd: 0.001, householdId: other.household, turnId: 'turn-other' });
  await settle();
  assert.equal(await services.providerCalls.eraseForHousehold(household), rows.length);
  assert.equal((await rowsFor(household)).length, 0);
  const surviving = await rowsFor(other.household);
  assert.equal(surviving.length, 1);
  assert.equal(surviving[0].turn_id, 'turn-other');
});
