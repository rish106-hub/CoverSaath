import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { MODEL_ANSWER_RESERVE_MS, ROUTER_BUDGET_MS } from '../src/backend/services/chat-v1-service.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// T3.8e: a slow router or answer model call never times the whole chat turn out; the code (deterministic) answer is served instead.
// Synthetic data only. Local agent stubs, no provider call, no network. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};
const QUESTION = 'what is the room rent limit?';
const ROUTER_QUESTION = 'room rant ki limit kya hai?';

// One stub for both gateway tasks. A hung task never settles by itself; it rejects only when the call signal aborts, with a plain error that
// carries no `code` (the gateway rethrows such an abort raw, which modelAnswer must still read as its own budget firing).
function stubAgent(calls, { hangRouter = false, hangAnswer = false, answerAfterMs = 0 } = {}) {
  return () => ({
    async generate({ prompt, abortSignal }) {
      const payload = parseRenderedReference(prompt).payload;
      const task = payload.intents ? 'router' : 'answer';
      calls[task] += 1;
      if ((task === 'router' && hangRouter) || (task === 'answer' && hangAnswer)) {
        return new Promise((_, reject) => abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      }
      if (answerAfterMsOf(task, answerAfterMs)) await new Promise(resolve => setTimeout(resolve, answerAfterMs));
      if (task === 'router') return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 40, outputTokens: 20 } };
      const room = (payload.facts ?? []).find(fact => /room rent/i.test(JSON.stringify(fact.label)));
      return { output: room ? { ...V6_FIELDS, status: 'extracted_unverified', answer: 'Your room rent limit is INR 5,000 per day.', factsUsed: [room.fact_id] } : { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
}
const answerAfterMsOf = (task, ms) => task === 'answer' && ms > 0;

async function scenario(t, { env: override = {}, agentOptions = {} } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a'; a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-cr-a-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const env = { ...ENV, ...override };
  const calls = { router: 0, answer: 0 };
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: stubAgent(calls, agentOptions),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway });
  await insert(handle.pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'room_rent_limit', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { amountMinor: 500_000 }, alternatives: [] },
    consentGrantId: a.coverageGrant, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
  });
  const clauseText = 'The room rent for a private room is limited to INR 5,000 per day under this plan.';
  await insert(handle.pool, 'policy_clauses', { id: 'clause-a-1', household_id: a.household, case_id: a.case, document_id: a.document, page: 1, text: services.columnCrypto.seal('policy_clauses', 'text', 'clause-a-1', clauseText), digest: createHash('sha256').update(clauseText).digest('hex') });
  const thread = async () => (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
  const turn = async message => {
    const conversation = await thread();
    const out = [];
    const started = Date.now();
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: conversation.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { out: out.filter(([event]) => event !== 'heartbeat'), ms: Date.now() - started };
  };
  const count = async table => Number((await db.one(`SELECT count(*) AS c FROM ${table} WHERE household_id = ?`, [a.household])).c);
  return { calls, turn, count };
}
const events = (out, name) => out.filter(([event]) => event === name);
const answerOf = out => events(out, 'answer')[0][1];

test('T3.8e budgets are the pinned values and are exported', () => {
  assert.equal(ROUTER_BUDGET_MS, 6000);
  assert.equal(MODEL_ANSWER_RESERVE_MS, 4000);
});

test('T3.8e 1a: a turn deadline inside the answer reserve serves the code answer, not an error', opts, async t => {
  const s = await scenario(t, { env: { CHAT_TURN_DEADLINE_MS: '3000', CHAT_HEARTBEAT_MS: '50' }, agentOptions: { hangAnswer: true } });
  const { out, ms } = await s.turn(QUESTION);
  assert.equal(events(out, 'error').length, 0);
  const answer = answerOf(out);
  assert.equal(answer.answer_source, 'deterministic');
  assert.equal(answerOf(out).model_error_class, 'timeout');
  assert.equal(await s.count('chat_turns'), 2, 'the turn is stored');
  assert.ok(ms < 3000, `wall time ${ms} ms`);
});

test('T3.8e 1a (own budget): a hung answer call is cut by its own budget before the turn deadline and the code answer is served', opts, async t => {
  const s = await scenario(t, { env: { CHAT_TURN_DEADLINE_MS: '6500', CHAT_HEARTBEAT_MS: '50' }, agentOptions: { hangAnswer: true } });
  const { out, ms } = await s.turn(QUESTION);
  assert.equal(s.calls.answer, 1, 'the model was called once and cut');
  assert.equal(events(out, 'error').length, 0);
  assert.equal(answerOf(out).answer_source, 'deterministic');
  assert.equal(answerOf(out).model_error_class, 'timeout');
  assert.equal(await s.count('chat_turns'), 2);
  assert.ok(ms < 6500, `wall time ${ms} ms`);
});

test('T3.8e 1b: a hung router is cut at its own budget and the turn still answers', opts, async t => {
  const s = await scenario(t, { env: { CHAT_ROUTER_ENABLED: 'true', CHAT_TURN_DEADLINE_MS: '12000', CHAT_HEARTBEAT_MS: '50' }, agentOptions: { hangRouter: true, hangAnswer: true } });
  const { out, ms } = await s.turn(ROUTER_QUESTION);
  assert.equal(s.calls.router, 1);
  assert.equal(events(out, 'error').length, 0);
  assert.equal(events(out, 'answer').length, 1);
  assert.ok(ms >= ROUTER_BUDGET_MS - 100 && ms < 12000, `wall time ${ms} ms`);
});

test('T3.8e 1c: a turn deadline below the reserve makes no answer call and still answers', opts, async t => {
  const s = await scenario(t, { env: { CHAT_TURN_DEADLINE_MS: '1000', CHAT_HEARTBEAT_MS: '50' }, agentOptions: { hangAnswer: true } });
  const { out } = await s.turn(QUESTION);
  assert.equal(s.calls.answer, 0);
  assert.equal(events(out, 'error').length, 0);
  assert.equal(events(out, 'answer').length, 1);
});

test('T3.8e 1d: an answer that comes in 50 ms is unchanged (model answer)', opts, async t => {
  const s = await scenario(t, { env: { CHAT_TURN_DEADLINE_MS: '25000', CHAT_HEARTBEAT_MS: '50' }, agentOptions: { answerAfterMs: 50 } });
  const { out } = await s.turn(QUESTION);
  assert.equal(s.calls.answer, 1);
  assert.equal(events(out, 'error').length, 0);
  assert.equal(answerOf(out).answer_source, 'model');
});

test('T3.8e 1e: a turn abort at the deadline is still one CHAT_TURN_TIMEOUT error and nothing is stored', opts, async t => {
  // The answer call cannot reach the turn deadline any more (it stops MODEL_ANSWER_RESERVE_MS earlier), so the router is the slow part: its own
  // budget (6 s) is longer than the 1 s turn deadline, so the turn abort wins.
  const s = await scenario(t, { env: { CHAT_ROUTER_ENABLED: 'true', CHAT_TURN_DEADLINE_MS: '1000', CHAT_HEARTBEAT_MS: '50' }, agentOptions: { hangRouter: true } });
  const { out } = await s.turn(ROUTER_QUESTION);
  assert.deepEqual(events(out, 'error'), [['error', { code: 'CHAT_TURN_TIMEOUT' }]]);
  assert.ok(!out.some(([event]) => event === 'answer' || event === 'done'));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await s.count('chat_turns'), 0);
  assert.equal(out.at(-1)[0], 'error', 'nothing after the error event');
});
