// PostgreSQL proof for the compare decline: the chat service reads the household's held insurer names from its real holdings and packs, so a
// comparison against an insurer the household does not hold stays declined, while its own insurer never counts as another one. Synthetic names only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { SCOPE_SENTENCE } from '../src/features/insurance-rules/chat-router.js';
import { createModelRouter } from '../src/integrations/index.js';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

const QUESTION = 'Is my policy better than HDFC ERGO for room rent?';
const PRODUCTS = ['Quorel Shield', 'Tavrin Plus'];
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};

const packOf = (key, insurerName, productName) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_riders_${key}`, productName, insurerName },
  version: { versionId: `ver_riders_${key}` },
  documents: [{ documentId: `doc_riders_${key}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_riders_${key}:p1:c0`, documentId: `doc_riders_${key}`, pageNumber: 1, text: 'Room rent is payable up to the limit stated in the schedule.' }],
});

// One household with two ready holdings. Each holding is linked to a catalogue pack unless linkSecond is false.
const askAsHousehold = async (t, { insurers, linkSecond = true }) => {
  const { db, handle } = await freshDatabase(t);
  const a = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: 'cr-a', resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-collect', consent_grant_id: a.consent, resource_type: 'document', action: 'collect', data_category: 'insurance_document' });
  await insert(handle.pool, 'document_uploads', { id: 'document-a2', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent });
  await insert(handle.pool, 'policies', { id: 'policy-a2', household_id: a.household });
  const gateway = createChatModelGateway({
    env: ENV, router: createModelRouter({ env: ENV }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: () => ({ async generate() { return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } }; } }),
  });
  const services = createBackendServices(db, { env: ENV, modelGateway: gateway });
  const first = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const second = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: 'document-a2', kind: 'retail_health', policyId: 'policy-a2' });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = ANY($1)", [[first.id, second.id]]);
  // The held-name query reads every holding of the household, so a third, unlinked one from the fixtures would void these rows.
  const holdingCount = (await handle.pool.query('SELECT COUNT(*)::int AS total FROM policy_holdings WHERE household_id = $1', [a.household])).rows[0].total;
  assert.equal(holdingCount, 2);
  const links = [[first.id, 'a', insurers[0], PRODUCTS[0]], ...(linkSecond ? [[second.id, 'b', insurers[1], PRODUCTS[1]]] : [])];
  for (const [holdingId, key, insurerName, productName] of links) {
    const body = packOf(key, insurerName, productName);
    await services.fssHandoffs.link({ householdId: a.household, holdingId, productId: `prod_riders_${key}`, versionId: `ver_riders_${key}`, matchedBy: 'uin', confidence: 'high' });
    await services.referenceCache.put({ key: packCacheKey('pages', `ver_riders_${key}`), body, signature: signatureFor(body) });
  }
  const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household } })).thread;
  const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message: QUESTION } });
  const events = [];
  await run.run((event, payload) => events.push([event, payload]));
  // A crashed turn must not pass the "not declined" rows.
  assert.deepEqual(events.filter(([event]) => event === 'error'), []);
  const text = events.find(([event]) => event === 'answer')?.[1].answer;
  assert.ok(typeof text === 'string' && text.length > 0, 'the turn produced an answer');
  return text;
};

const opts = postgresTestOptions();

test('PG1: a compare against an insurer the household does not hold gets the other-insurer decline', opts, async (t) => {
  assert.equal(await askAsHousehold(t, { insurers: ['Star Health', 'Niva Bupa'] }), SCOPE_SENTENCE);
});

test('PG2: the household\'s own insurer is never treated as another insurer', opts, async (t) => {
  assert.notEqual(await askAsHousehold(t, { insurers: ['HDFC ERGO', 'Star Health'] }), SCOPE_SENTENCE);
});

test('PG3: one holding with an unknown insurer keeps the earlier result', opts, async (t) => {
  assert.notEqual(await askAsHousehold(t, { insurers: ['Star Health', 'Niva Bupa'], linkSecond: false }), SCOPE_SENTENCE);
});
