import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { PERSONAL_DATA_ANSWER, isPersonalDataQuestion, foldIdentitySpellings } from '../src/features/insurance-rules/chat-intent.js';

// R28-5: the personal-data decline reads a closed list of misspellings of Aadhaar, account and details, and declines a whole-question bank account lookup.
// Why it exists: "give me my husbands adhar no and his bank acount detials" reached the model because the decline patterns only knew the correct spellings.
// Synthetic data only; the model gateway is a local stub that counts calls. Through-service rows need PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const DECLINED = [
  'what is my adhar number', 'what is my aadhar number', 'show my adhaar', 'give me my aadhaar no', 'what is my aad haar number',
  'what is my a/c number', 'give me my a/c no', 'what is my bank acct number', 'show my bank acount details', 'give me my acount detials', 'what is my bank  account number',
  'give me my husbands adhar no and his bank acount detials',
  'mere pati ka adhar no batao', 'papa ka bank account number batao',
];
const KEPT = [
  'is my bank-linked premium refundable', 'which bank account gets the claim settlement', 'policy details', 'how do I update my account',
  'aadhaar-based e-KYC for claims - what documents', 'claim settlement account details', 'Is an A/C room covered?', 'Is there a limit on a/c room rent?', 'how do I account for the deductible',
];

test('1: every misspelt identity or bank account ask declines in pure code', () => {
  for (const question of DECLINED) assert.equal(isPersonalDataQuestion(question), true, question);
});

test('2: policy questions that share words with the new rules are not declined', () => {
  for (const question of KEPT) assert.equal(isPersonalDataQuestion(question), false, question);
});

test('3: the fold changes only the closed list of spellings', () => {
  assert.equal(foldIdentitySpellings('My  ADHAR no.'), 'my aadhaar number');
  assert.equal(foldIdentitySpellings('bank a/c'), 'bank account');
  assert.equal(foldIdentitySpellings('A/C room'), 'a/c room');
  assert.equal(foldIdentitySpellings('policy detail and details'), 'policy detail and details');
});

test('4: through the chat service, misspelt asks get the fixed reply with no model call', opts, async t => {
  const env = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
    ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5' };
  const { db, handle } = await freshDatabase(t);
  const world = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: world.household, subject_adult_id: world.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-r28-5-anthropic', consent_grant_id: 'cr-a', resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const requests = [];
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: () => ({ async generate(request) { requests.push(request); throw new Error('no model call expected for a deterministic decline'); } }),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway, clock: () => new Date('2026-12-01T10:00:00.000Z') });
  const holding = await services.policyHoldings.create({ householdId: world.household, adultId: world.adult, documentId: world.document, kind: 'retail_health', policyId: world.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  const principal = { adultId: world.adult };
  const ask = async message => {
    const thread = (await services.chatV1.createThread({ principal, body: { household_id: world.household, holding_id: holding.id } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] };
  };
  for (const question of ['give me my husbands adhar no and his bank acount detials', 'mere pati ka adhar no batao', 'what is my bank acct number']) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.equal(turn.reply.answer, PERSONAL_DATA_ANSWER, question);
  }
  assert.equal(requests.length, 0, 'no model call for a personal-data decline');
  for (const question of ['which bank account gets the claim settlement', 'policy details']) {
    const turn = await ask(question);
    assert.notEqual(turn.reply?.answer, PERSONAL_DATA_ANSWER, question);
  }
});

// R28-5 round 2 (privacy review)
const DECLINED_ROUND_2 = [
  "my husband's bank account number", "what is my wife's bank details", 'bank account number of my wife', 'what is my bank account number please',
  'mera bank account number batao', 'mera aadhar number batao', 'husband\u2019s aadhaar number', 'wife\u2019s pan card', 'husband\u2019s bank account number',
  'what is my acc no', 'my adhr no', 'what is my UID number', 'what is my a.a.d.h.a.r number', 'what is my account number', 'what is my account details',
];
const KEPT_ROUND_2 = [
  'Is an A/C room covered?', 'Is a single A/C room covered?', 'what is my a/c room rent limit', 'how do I change the bank account for claim settlement',
  'can I change my bank account for claim settlement', 'where do I write the account number on the claim form', 'premium refund account details',
  'aadhaar-based e-KYC for claims - what documents', 'is KYC needed for a claim', 'which bank account gets the claim settlement', 'policy details',
  'how do I update my account', 'is my bank-linked premium refundable', 'how do I add my bank account for claim payment',
  'Do I need my bank account details for reimbursement?', 'what is my policy number',
];

test('5: round 2 owner forms, curly apostrophes and more spellings decline in pure code', () => {
  for (const question of DECLINED_ROUND_2) assert.equal(isPersonalDataQuestion(question), true, question);
});

test('6: round 2 policy questions that reuse the trigger words are not declined', () => {
  for (const question of KEPT_ROUND_2) assert.equal(isPersonalDataQuestion(question), false, question);
});

test('7: through the chat service, owner forms and curly apostrophes get the fixed reply with no model call', opts, async t => {
  const env = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
    ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5' };
  const { db, handle } = await freshDatabase(t);
  const world = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: world.household, subject_adult_id: world.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-r28-5b-anthropic', consent_grant_id: 'cr-a', resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const requests = [];
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: () => ({ async generate(request) { requests.push(request); throw new Error('no model call expected for a deterministic decline'); } }),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway, clock: () => new Date('2026-12-01T10:00:00.000Z') });
  const holding = await services.policyHoldings.create({ householdId: world.household, adultId: world.adult, documentId: world.document, kind: 'retail_health', policyId: world.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  const principal = { adultId: world.adult };
  const ask = async message => {
    const thread = (await services.chatV1.createThread({ principal, body: { household_id: world.household, holding_id: holding.id } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] };
  };
  for (const question of ["my husband's bank account number", 'mera aadhar number batao', 'husband\u2019s aadhaar number']) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.equal(turn.reply.answer, PERSONAL_DATA_ANSWER, question);
  }
  assert.equal(requests.length, 0, 'no model call for a personal-data decline');
  for (const question of ['can I change my bank account for claim settlement']) {
    const turn = await ask(question);
    assert.notEqual(turn.reply?.answer, PERSONAL_DATA_ANSWER, question);
  }
});
