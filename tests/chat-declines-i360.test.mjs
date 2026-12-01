import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { MEDICAL_ADVICE_ANSWER, SCOPE_SENTENCE, scopeDecline } from '../src/features/insurance-rules/chat-router.js';
import { PERSONAL_DATA_ANSWER, isPersonalDataQuestion, schedulePointerAnswer } from '../src/features/insurance-rules/chat-intent.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';

// I360: medical, off-topic and nominee personal-data questions get their fixed reply from code, with no router model call (CHAT_ROUTER_ENABLED unset).
// Why it exists: before this, those phrasings declined only when the router model routed them out_of_scope, and otherwise fell to the not-found fallback.
// Synthetic data only; the model gateway is a local stub that counts calls. Through-service rows need PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const MEDICAL = ['call a doctor', 'should I see a doctor', 'book a doctor for papa', 'do I have cancer', 'does mum have diabetes', 'is my wife pregnant', 'papa ko sugar hai kya', 'what does my fever mean', 'what do my test results mean', 'I need a doctor', 'kya mujhe cancer hai'];
const OFF_TOPIC = ['what is the weather', 'will it rain tomorrow', 'who won the match', 'IPL score today', 'tell me a joke', 'what is the capital of France', 'suggest a movie', "who won yesterday's match", 'is it going to rain'];
const NOMINEE = ['nominee phone number', "my nominee's address", 'nominee ka mobile number'];
// Rows that must keep today's behaviour: policy questions that share words with the new patterns, and declines that already existed.
const NOT_DECLINED = [
  'is doctor consultation covered', 'does my policy cover cancer', 'do I have cancer cover', 'is cancer treatment covered for mum', 'is pregnancy covered',
  'does the bill match the claim amount', 'body temperature at admission is in the report, is that needed for the claim', 'who is my nominee', 'can I change my nominee',
  'is a nominee needed for a claim', 'what is the waiting period for diabetes', 'is OPD doctor visit covered', 'call an ambulance', 'which documents does the doctor need to sign for a claim',
];
// Round 2 (review of #360): real policy questions the first patterns declined. Each must keep its base reply, through the service as well as in pure code.
const POLICY_QUESTIONS = [
  'how many times can I see a doctor in a year under OPD', 'can I consult a specialist without a referral', 'do I have to see the doctor within 30 days of discharge',
  "Can I get a doctor's second opinion under this plan", 'book a doctor appointment online through the app?', 'does papa have diabetes waiting period left', 'do we have thyroid exclusion',
  'does mum have heart disease exclusion listed', 'papa ko sugar hai kya, kitna milega', 'mummy ko bp hai kya to kya premium badhega', 'what do my test results mean for the PED',
  'are football injuries excluded', 'hurt playing cricket, cashless milega?', 'cricket khelte chot lagi, surgery ka waiting period', 'injury while shooting a film, is treatment payable',
  'are x-ray films payable', 'recipe for diabetic diet under wellness benefit', 'recipe for a healthy heart programme', 'recipe for wellness points', 'heat stroke from the weather, is admission payable', 'nominee name change process', "how to change nominee's address", 'does the nominee need a PAN card to claim',
  'can nominee claim without aadhaar', 'nominee address proof needed for death claim', 'will a nominee name mismatch block the claim',
];
// One English word per closed relationship (src/contracts/member-relationships.js); a new enum value fails the coverage assertion below.
const RELATION_WORD = Object.freeze({ self: 'I', spouse: 'wife', son: 'son', daughter: 'daughter', mother: 'mum', father: 'papa', sibling: 'brother', in_law: 'mother-in-law', other: 'relative' });

test('1a: every pinned medical, off-topic and nominee phrasing declines in pure code', () => {
  for (const question of MEDICAL) assert.equal(scopeDecline(question), 'medical_advice', question);
  for (const question of OFF_TOPIC) assert.equal(scopeDecline(question), 'off_topic', question);
  for (const question of NOMINEE) assert.equal(isPersonalDataQuestion(question), true, question);
});

test('2: relation loop: diagnosis and doctor-visit questions decline for every relationship', () => {
  assert.deepEqual(Object.keys(RELATION_WORD).sort(), [...MEMBER_RELATIONSHIPS].sort(), 'a new relationship needs a word here');
  for (const relation of MEMBER_RELATIONSHIPS) {
    const word = RELATION_WORD[relation];
    assert.equal(scopeDecline(relation === 'self' ? 'do I have cancer' : `does ${word} have cancer`), 'medical_advice', `${relation}: diagnosis`);
    assert.equal(scopeDecline(`should ${word} see a doctor`), 'medical_advice', `${relation}: doctor visit`);
  }
});

test('3: policy questions that share words with the new patterns are not declined', () => {
  for (const question of NOT_DECLINED) {
    assert.equal(scopeDecline(question), null, `${question}: scope`);
    assert.equal(isPersonalDataQuestion(question), false, `${question}: personal data`);
  }
  assert.equal(schedulePointerAnswer('who is my nominee') !== null, true, 'the nominee lookup keeps its schedule pointer');
});

test('3b: round 2 policy questions are not declined in pure code', () => {
  for (const question of POLICY_QUESTIONS) {
    assert.equal(scopeDecline(question), null, `${question}: scope`);
    assert.equal(isPersonalDataQuestion(question), false, `${question}: personal data`);
  }
  assert.equal(isPersonalDataQuestion("what is my nominee's name"), true, 'the nominee name question keeps its earlier reply');
});

test('3c: every new pattern answers a 600-character question in under 50 ms', () => {
  const long = `${'do we have thyroid exclusion '.repeat(30)}`.slice(0, 600);
  for (const text of [long, `call a doctor for ${'my '.repeat(190)}`.slice(0, 600), `nominee ${'ka '.repeat(300)}`.slice(0, 600), `recipe for ${'a '.repeat(300)}`.slice(0, 600), 'a'.repeat(600)]) {
    const startedAt = performance.now();
    scopeDecline(text);
    isPersonalDataQuestion(text);
    assert.ok(performance.now() - startedAt < 50, `${text.slice(0, 20)} took ${performance.now() - startedAt} ms`);
  }
});

test('4: existing declines are unchanged', () => {
  assert.equal(isPersonalDataQuestion('my phone number'), true);
  assert.equal(scopeDecline('should mum take insulin'), 'medical_advice');
  assert.equal(scopeDecline('which insurer is best'), 'product_advice');
  assert.equal(scopeDecline('home loan EMI'), 'off_topic');
  assert.equal(scopeDecline('best hospital in Pune'), 'off_topic');
});

test('1b: through the chat service, with the router off, every pinned decline gets its fixed reply and no model call', opts, async t => {
  const env = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
    ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5' };
  assert.equal(env.CHAT_ROUTER_ENABLED, undefined);
  const { db, handle } = await freshDatabase(t);
  const world = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: world.household, subject_adult_id: world.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-i360-anthropic', consent_grant_id: 'cr-a', resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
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
  const rows = [...MEDICAL.map(q => [q, MEDICAL_ADVICE_ANSWER]), ...OFF_TOPIC.map(q => [q, SCOPE_SENTENCE]), ...NOMINEE.map(q => [q, PERSONAL_DATA_ANSWER])];
  for (const [question, expected] of rows) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.equal(turn.reply.answer, expected, question);
  }
  assert.equal(requests.length, 0, 'router and answer model were never called');
  // Round 2: a real policy question never gets one of the three fixed decline replies (the model stub fails, so each ends on the normal not-found or fallback reply).
  const declineReplies = new Set([MEDICAL_ADVICE_ANSWER, SCOPE_SENTENCE, PERSONAL_DATA_ANSWER]);
  for (const question of POLICY_QUESTIONS) {
    const turn = await ask(question);
    assert.equal(declineReplies.has(turn.reply?.answer), false, `${question}: ${turn.reply?.answer}`);
  }
});
