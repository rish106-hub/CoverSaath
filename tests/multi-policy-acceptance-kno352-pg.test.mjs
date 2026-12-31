// KNO-352: the acceptance rows of the multi-policy spec that need stored data (P7 deletion, P8 membership): one household with two ready holdings,
// each with its own document, confirmed names and sum insured. Synthetic data only; the model and embeddings are local stubs.
// Needs PostgreSQL (TEST_DATABASE_URL).
import assert from 'node:assert/strict';
import test from 'node:test';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

const opts = postgresTestOptions();
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', CHAT_MULTI_POLICY_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic,voyage',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  VOYAGE_API_KEY: 'test-voyage-key-not-real', VOYAGE_INPUT_USD_PER_MILLION: '0.06',
};
const A = { name: 'Zentiva Care Shield', insurer: 'HDFC ERGO', sumMinor: 50_000_000, sum: '5,00,000' };
const B = { name: 'Morvane Health Plus', insurer: 'Quorel General', sumMinor: 100_000_000, sum: '10,00,000' };
const SUM_QUESTION = 'What is my sum insured?';
// The sum answer tags policies neutrally when no insurer pack is linked, so the names are asked for directly.
const NAME_QUESTION = 'Which insurer and plan do I have?';

// The names, and the amount as printed, in paise and in rupees.
const tracesOf = policy => [policy.name, policy.insurer, policy.sum, String(policy.sumMinor), String(policy.sumMinor / 100)];
const assertNoneOf = (haystack, parts, label) => { for (const part of parts) assert.ok(!haystack.includes(part), `${label}: "${part}" is there`); };

async function world(t) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'pi-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  // FOR LEGAL REVIEW: the grant that opens the chat and embedding providers (purpose coverage_reconstruction, one scope per recipient).
  const grantProviders = async (grantId) => {
    for (const recipient of ['anthropic', 'voyage']) await insert(handle.pool, 'consent_scopes', { id: `scope-${grantId}-${recipient}`, consent_grant_id: grantId, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient });
  };
  await grantProviders('cr-a');
  const stub = () => ({ async generate() { return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } }; } });
  const embedClient = { model: 'voyage-3.5', async embed({ texts }) { return { vectors: texts.map(() => Array.from({ length: 1024 }, (_, i) => (i % 7) * 0.001 + 0.001)), totalTokens: texts.length * 10, model: 'voyage-3.5' }; } };
  const gateway = createChatModelGateway({
    env: ENV, router: createModelRouter({ env: ENV }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: stub, embedClientFor: () => embedClient,
  });
  const services = createBackendServices(db, { env: ENV, modelGateway: gateway });
  const crypto = services.columnCrypto;

  await insert(handle.pool, 'document_uploads', { id: 'document-a-second', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent });
  const holdingOf = async (policy, documentId, profileId) => {
    await insert(handle.pool, 'policy_profiles', { id: profileId, household_id: a.household, case_id: a.case, document_id: documentId, source_version: '1',
      policy_name_enc: crypto.seal('policy_profiles', 'policy_name_enc', profileId, policy.name), policy_name_state: 'reported',
      insurer_name_enc: crypto.seal('policy_profiles', 'insurer_name_enc', profileId, policy.insurer), insurer_state: 'reported',
      confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
    const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId, kind: 'retail_health', policyProfileId: profileId });
    await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
    // A read household: the holding has one printed member, so the privacy gate does not refuse it (A-F1 #655).
    await new HoldingMemberRepository(db, { households: services.households, columnCrypto: crypto }).replaceRead({ householdId: a.household, holdingId: holding.id, documentId, consentGrantId: a.consent,
      members: [{ rowKey: 'row-0', printedName: 'OWNER PLACEHOLDER', relationPrinted: 'self', listedConditions: null, insuredSince: null, page: 1, blockIndex: 0 }] });
    await services.memoryFacts.insertFact({
      householdId: a.household, adultId: a.adult, holdingId: holding.id, factKey: 'sum_insured', tier: 'user_declaration', status: 'user_confirmed',
      value: { value: { amountMinor: policy.sumMinor }, alternatives: [] }, consentGrantId: 'pi-a', captureMethod: 'typed',
    });
    return holding;
  };
  const holdingA = await holdingOf(A, a.document, 'profile-a-first');
  await holdingOf(B, 'document-a-second', 'profile-a-second');

  await insert(handle.pool, 'adult_users', { id: 'adult-a2' });
  await insert(handle.pool, 'household_roles', { id: 'role-a2', household_id: a.household, adult_user_id: 'adult-a2', role: 'member' });
  await insert(handle.pool, 'household_members', { id: 'member-a2', household_id: a.household, adult_user_id: 'adult-a2' });
  await insert(handle.pool, 'consent_grants', { id: 'cr-a2', household_id: a.household, subject_adult_id: 'adult-a2', purpose: 'coverage_reconstruction' });
  await grantProviders('cr-a2');

  // One question in a new household-wide thread of `adultId`.
  const ask = async (adultId, message) => {
    const { thread } = await services.chatV1.createThread({ principal: { adultId }, body: { household_id: a.household } });
    const events = [];
    const run = await services.chatV1.startTurn({ principal: { adultId }, threadId: thread.id, body: { message } });
    await run.run((event, data) => events.push([event, data]));
    const answer = events.find(([event]) => event === 'answer')?.[1];
    assert.ok(!events.some(([event]) => event === 'error'), JSON.stringify(events));
    assert.ok(answer?.answer?.trim(), JSON.stringify(events));
    return { threadId: thread.id, text: answer.answer, shown: JSON.stringify(answer) };
  };
  const exists = async (table, id) => Boolean(await db.one(`SELECT id FROM ${table} WHERE id = ?`, [id]));
  return { services, a, holdingA, ask, exists };
}

// The owner's answers name both policies and give both amounts: without this control the absence checks prove nothing.
async function ownerSeesBoth(s) {
  const sums = await s.ask(s.a.adult, SUM_QUESTION);
  for (const policy of [A, B]) assert.ok(sums.text.includes(policy.sum), sums.text);
  const names = await s.ask(s.a.adult, NAME_QUESTION);
  for (const policy of [A, B]) assert.ok(names.text.includes(policy.name) && names.text.includes(policy.insurer), names.text);
  return [sums.threadId, names.threadId];
}

test('P7: after a policy document is deleted, its holding and old threads are gone and new answers show nothing of it', opts, async t => {
  const s = await world(t);
  const oldThreads = await ownerSeesBoth(s);
  for (const threadId of oldThreads) assert.ok(await s.exists('chat_threads', threadId));

  await s.services.documents.requestDeletion(s.a.document, { actorAdultId: s.a.adult });

  assert.equal(await s.exists('policy_holdings', s.holdingA.id), false);
  for (const threadId of oldThreads) assert.equal(await s.exists('chat_threads', threadId), false);
  const sums = await s.ask(s.a.adult, SUM_QUESTION);
  const names = await s.ask(s.a.adult, NAME_QUESTION);
  for (const { shown } of [sums, names]) assertNoneOf(shown, tracesOf(A), 'answer');
  assert.ok(sums.text.includes(B.sum), sums.text);
  assert.ok(names.text.includes(B.name) && names.text.includes(B.insurer), names.text);
});

test('P8: a member who is not the owner is shown no name or amount of either policy', opts, async t => {
  const s = await world(t);
  assert.equal(await s.services.chatRepository.mayReadHoldingFacts({ householdId: s.a.household, adultId: 'adult-a2' }), false);
  await ownerSeesBoth(s);
  for (const question of [SUM_QUESTION, NAME_QUESTION]) assertNoneOf((await s.ask('adult-a2', question)).shown, [A, B].flatMap(tracesOf), question);
});
