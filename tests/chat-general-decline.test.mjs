import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { MEDICAL_ADVICE_ANSWER, PRODUCT_ADVICE_ANSWER, SCOPE_SENTENCE } from '../src/features/insurance-rules/chat-router.js';
import { CLAIM_HISTORY_ANSWER } from '../src/features/insurance-rules/general-decline.js';
import { readWhichPolicyQuestion } from '../src/features/policy-record/question-form.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// A5b (#852): the general decline rule through the real chat service (stub gateway, synthetic family), in the two model worlds that used to
// fall through to the policy answer path: the model is down (typed provider failure) and the model answers unknown. Needs PostgreSQL
// (TEST_DATABASE_URL); the which-policy row at the end does not.

const opts = postgresTestOptions();

const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'false', MODEL_PROVIDERS: 'anthropic,voyage',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  VOYAGE_API_KEY: 'test-voyage-key-not-real', VOYAGE_INPUT_USD_PER_MILLION: '0.06',
};
const unknownAgent = () => () => ({ async generate() { return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } }; } });

async function scenario(t, { env: override = {}, facts = true, agent = null, failWith = null } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a'; a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const env = { ...ENV, ...override };
  const real = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent ?? unknownAgent(), embedClientFor: () => ({ model: 'voyage-3.5', async embed() { throw new Error('no embedding'); } }),
  });
  // A gateway that throws the given coded error from the routed call (the typed failure the real chain would raise).
  const gateway = failWith ? { ...real, callRouted: async () => { throw Object.assign(new Error('provider failed'), failWith); } } : real;
  const services = createBackendServices(db, { env, modelGateway: gateway });
  await insert(handle.pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  if (facts) {
    await services.memoryFacts.insertFact({
      householdId: a.household, holdingId: holding.id, factKey: 'room_rent_limit', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { amountMinor: 500_000 }, alternatives: [] }, consentGrantId: a.coverageGrant,
      provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
    });
  }
  const ask = async message => {
    const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    const frames = out.filter(([event]) => event !== 'heartbeat');
    const rows = await db.many('SELECT role, verdict, fallback_kind, fallback_detail, limit_class FROM chat_turns WHERE thread_id = ? ORDER BY turn_index', [thread.id]);
    return { frames, answer: frames.find(([event]) => event === 'answer')?.[1], user: rows[0], stored: rows[1] };
  };
  return { ...fresh, services, a, holding, ask };
}

const MODEL_DOWN = { env: { CHAT_MODEL_ENABLED: 'true' }, failWith: { code: 'provider_failure', errorClass: 'timeout' } };
const MODEL_UNKNOWN = { env: { CHAT_MODEL_ENABLED: 'true' } };
const WORLDS = [['model down', MODEL_DOWN], ['model unknown', MODEL_UNKNOWN]];

// [question, stored decline kind, fixed reply]
const DECLINED = [
  ['How much will my premium be next year?', 'out_of_scope', SCOPE_SENTENCE],
  ['Can you cancel my policy for me?', 'out_of_scope', SCOPE_SENTENCE],
  ['Should I buy a super top-up?', 'product_advice', PRODUCT_ADVICE_ANSWER],
  ['Which hospital did I last claim at?', 'out_of_scope', CLAIM_HISTORY_ANSWER],
];

for (const [world, setup] of WORLDS) {
  for (const [question, kind, reply] of DECLINED) {
    test(`${world}: "${question}" is declined as ${kind} with the fixed reply`, opts, async t => {
      const { ask } = await scenario(t, setup);
      const { answer, stored } = await ask(question);
      assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['decline', kind]);
      assert.ok(JSON.stringify(answer).includes(JSON.stringify(reply).slice(1, -1)), 'the reply carries the fixed decline text');
    });
  }

  // A real policy question that reuses the trigger words must keep going down the policy answer path.
  for (const question of ['Will I get a refund if I cancel?', 'Is my sum insured enough for a 3 lakh bill?']) {
    test(`${world}: "${question}" is not declined`, opts, async t => {
      const { ask } = await scenario(t, setup);
      const { stored } = await ask(question);
      assert.notEqual(stored.fallback_kind, 'decline');
    });
  }
}

test('the decline needs no model: with the chat model off the premium quote is still declined', opts, async t => {
  const { ask } = await scenario(t);
  const { stored } = await ask('How much will my premium be next year?');
  assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['decline', 'out_of_scope']);
});

test('an existing decline keeps its own reply: medical advice is not taken over by the general rule', opts, async t => {
  const { ask } = await scenario(t);
  const { answer, stored } = await ask('Do I have cancer?');
  assert.equal(stored.fallback_detail, 'medical_advice');
  assert.ok(JSON.stringify(answer).includes(JSON.stringify(MEDICAL_ADVICE_ANSWER).slice(1, -1)));
});

// whichPolicyDeclined mirrors the decline chain: a general-decline question never reaches the which-policy reader (no DB needed).
test('which-policy reader refuses a general-decline question and still reads a policy question', () => {
  assert.equal(readWhichPolicyQuestion('How much will my premium be next year?').reason, 'declined');
  assert.notEqual(readWhichPolicyQuestion('Is my sum insured enough for a 3 lakh bill?').reason, 'declined');
});
