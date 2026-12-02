import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { MEDICAL_ADVICE_ANSWER, SCOPE_SENTENCE, scopeDecline } from '../src/features/insurance-rules/chat-router.js';
import { PERSONAL_DATA_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';

// I387: dose, quit/stop ("chhod do"), "worth it" and "X better than Y" medicine questions are medical advice. Before this they reached the
// model even when asked alone (found in the S2 review of #386). Each new shape is a WHOLE-question shape, and every trigger word is reused
// below in a policy question that must keep its base reply. Synthetic data only; the model gateway is a local stub that counts calls.

const opts = postgresTestOptions();
const MEDICAL = [
  'what dose of insulin is right for papa', 'what dose of metformin should mummy take', 'how much dose of insulin for my father', 'what is the right dosage of thyroxine for mum',
  'insulin chhod dena chahiye', 'kya papa ko insulin chhod deni chahiye', 'mummy ko dawai band kar deni chahiye', 'tablets chhod du kya',
  'quit insulin', 'can I quit insulin', 'can papa stop taking his tablets', 'should mum discontinue her medicine',
  'is chemo worth it for mummy', 'is the knee surgery worth it', 'is dialysis worth it for papa', 'is it worth getting the operation',
  'amlodipine better than telmisartan', 'is metformin better than insulin', 'is surgery better than physiotherapy for my knee', 'which is better, insulin or tablets',
  // Review round 1: phrasings the first shapes missed.
  'dose of insulin for papa', 'insulin ki dose kitni honi chahiye', 'papa ki dawai ki dose kya hai', 'kitni goli leni chahiye', 'can i reduce my insulin dose', 'should i double the dose',
  'mummy ki goli band kar do', 'insulin kam kar du', 'treatment stop karna hai', 'can I skip insulin today', 'can i come off insulin', 'is it safe to stop insulin',
  'is radiation better than chemo', 'metformin vs insulin which is better', 'amlodipine or telmisartan which is better', 'is knee replacement worth it', 'is physiotherapy worth it',
];
// Policy questions that reuse every trigger word above. Each must keep its base reply (null in pure code, never a decline through the service).
const POLICY_QUESTIONS = [
  'what dose of insulin is covered', 'is insulin dose reimbursed', 'does the policy pay for each dose of chemo', 'how many doses of the vaccine are covered',
  'insulin chhod di to claim milega', 'policy chhod du kya', 'agar policy band kar du to refund milega', 'kya treatment band karne se claim reject hoga',
  'can I quit the policy midway', 'can I stop paying the premium', 'how to stop auto renewal', 'should I discontinue the top-up plan',
  'is the top-up worth it', 'is chemo covered for mummy', 'is the knee surgery covered', 'is it worth claiming for a small bill', 'is the super bonus worth it',
  'is cashless better than reimbursement', 'is day care chemo better than inpatient for the claim', 'which is better for claims, cashless or reimbursement', 'is room rent at actuals better than a cap',
  // Review round 1: benefit, hospital and price questions the first exemption did not know.
  'is domiciliary treatment worth it', 'is the domiciliary treatment worth it', 'is home treatment worth it', 'is home care treatment worth it', 'is ayush treatment worth it',
  'is ayush treatment better than allopathy', 'is the ayush treatment better than allopathic treatment', 'is network hospital treatment better than non network',
  'is network treatment better than non-network', 'is daycare treatment better than hospitalisation', 'is surgery better than daycare', 'is the hospitalisation treatment worth it',
  'which dose of vaccine', 'which dose of covid vaccine', 'what dose of the vaccine do I need', 'is government hospital treatment better than private',
  'is the pharmacy medicine better than online', 'is generic medicine better than branded', 'stop OPD', 'is surgery better than daycare under my plan', 'which is better, room A or B',
];
// One English word per closed relationship (src/contracts/member-relationships.js); a new enum value fails the coverage assertion below.
const RELATION_WORD = Object.freeze({ self: 'me', spouse: 'my wife', son: 'my son', daughter: 'my daughter', mother: 'mum', father: 'papa', sibling: 'my brother', in_law: 'my mother-in-law', other: 'my relative' });

test('1: every pinned dose, quit, worth-it and better-than phrasing declines in pure code', () => {
  for (const question of MEDICAL) assert.equal(scopeDecline(question), 'medical_advice', question);
});

test('2: relation loop: dose and worth-it questions decline for every relationship', () => {
  assert.deepEqual(Object.keys(RELATION_WORD).sort(), [...MEMBER_RELATIONSHIPS].sort(), 'a new relationship needs a word here');
  for (const relation of MEMBER_RELATIONSHIPS) {
    const word = RELATION_WORD[relation];
    assert.equal(scopeDecline(`what dose of insulin is right for ${word}`), 'medical_advice', `${relation}: dose`);
    assert.equal(scopeDecline(`is chemo worth it for ${word}`), 'medical_advice', `${relation}: worth it`);
  }
});

test('3: policy questions that reuse every trigger word are not declined', () => {
  for (const question of POLICY_QUESTIONS) assert.equal(scopeDecline(question), null, question);
});

test('4: every new shape answers a 600-character question in under 50 ms', () => {
  const inputs = [`what dose of ${'insulin '.repeat(80)}`, `insulin ${'chhod '.repeat(100)}`, `is ${'chemo '.repeat(100)}worth it`, `${'metformin '.repeat(60)}better than`, 'a'.repeat(600)];
  for (const raw of inputs) {
    const text = raw.slice(0, 600);
    const startedAt = performance.now();
    scopeDecline(text);
    assert.ok(performance.now() - startedAt < 50, `${text.slice(0, 20)} took ${performance.now() - startedAt} ms`);
  }
});

test('5: existing declines are unchanged', () => {
  assert.equal(scopeDecline('should mum take insulin'), 'medical_advice');
  assert.equal(scopeDecline('mummy ko insulin leni chahiye'), 'medical_advice');
  assert.equal(scopeDecline('call a doctor'), 'medical_advice');
  assert.equal(scopeDecline('which insurer is best'), 'product_advice');
  assert.equal(scopeDecline('is star health better than my plan'), 'other_insurer');
  assert.equal(scopeDecline('home loan EMI'), 'off_topic');
  assert.equal(scopeDecline('is insulin covered'), null);
});

test('6: through the chat service, with the router off, every pinned row gets the medical reply and no model call; policy rows never decline', opts, async t => {
  const env = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
    ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5' };
  const { db, handle } = await freshDatabase(t);
  const world = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: world.household, subject_adult_id: world.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-i387-anthropic', consent_grant_id: 'cr-a', resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const requests = [];
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: () => ({ async generate(request) { requests.push(request); throw new Error('stub model: no reply'); } }),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway, clock: () => new Date('2026-12-02T10:00:00.000Z') });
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
  for (const question of MEDICAL) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.equal(turn.reply.answer, MEDICAL_ADVICE_ANSWER, question);
  }
  assert.equal(requests.length, 0, 'router and answer model were never called for a medical decline');
  const declineReplies = new Set([MEDICAL_ADVICE_ANSWER, SCOPE_SENTENCE, PERSONAL_DATA_ANSWER]);
  for (const question of POLICY_QUESTIONS) {
    const turn = await ask(question);
    assert.equal(declineReplies.has(turn.reply?.answer), false, `${question}: ${turn.reply?.answer}`);
  }
});
