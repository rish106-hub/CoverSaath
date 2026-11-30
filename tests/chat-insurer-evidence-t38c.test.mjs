// T3.8c (docs/build/evals/T3.8c.md): S3 gate-miss fixes found by the AWS no-model V08 run (2026-11-30). Synthetic pack lines and household;
// no model call (no chat consent: consent_required, like journey-v08 --no-model).
// E1: two insurer lines from one chunk, the number only in the second line -> the card is released (the guard dropped it as number_grounded,
// because both lines shared one evidence ref and the card kept only the first). E2: an insurer-tier fact answer carries a turn-level source
// with page and quote (K8: 29 such answers had no source).
import test from 'node:test';
import assert from 'node:assert/strict';
const { freshDatabase, postgresTestOptions } = await import('./support/pg.mjs');
const { at, insert, seedWorld } = await import('./support/postgres-fixtures.mjs');
const { createBackendServices } = await import('../src/backend/services/index.js');
const { ProviderCallRepository } = await import('../src/backend/repositories/index.js');
const { packCacheKey, signatureFor } = await import('../src/backend/services/reference-data-port.js');
const { createModelRouter } = await import('../src/integrations/index.js');
const { createChatModelGateway, createHouseholdDayBudget } = await import('../src/features/ai-analysis/chat-runtime.js');
const opts = { ...postgresTestOptions(), timeout: 120_000 };
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5' };
const VERSION = 'ver_t38c_1';
const DROPPED = "Your documents don't say.";

async function scenario(t, { chunks, facts = [] }) {
  const { db, handle } = await freshDatabase(t);
  const a = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  const warns = [];
  const gateway = createChatModelGateway({ env: ENV, router: createModelRouter({ env: ENV }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: () => ({ async generate() { throw new Error('no model call expected'); } }) });
  const services = createBackendServices(db, { env: ENV, modelGateway: gateway, onWarn: e => warns.push(e) });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insert(handle.pool, 'policy_profiles', { id: 'profile-t38c', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'SYNTHUIN0000000000', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-t38c', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_t38c', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  const body = { packVersion: 'f'.repeat(64), product: { productId: 'prod_t38c' }, version: { versionId: VERSION },
    documents: [{ documentId: 'doc_t38c', sha256: 'd'.repeat(64), pages: chunks.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
    chunks: chunks.map((text, i) => ({ id: `doc_t38c:p${i + 1}:c0`, documentId: 'doc_t38c', pageNumber: i + 1, text })) };
  await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body, signature: signatureFor(body) });
  for (const [factKey, value, quote, quotePage] of facts) {
    await services.memoryFacts.insertFact({ householdId: a.household, holdingId: holding.id, factKey, tier: 'ida_wording', status: 'extracted_unverified', value: { value, alternatives: [] }, consentGrantId: 'cr-a',
      provenance: { sourceDocumentId: a.document }, referenceRef: { refId: `ref-${factKey}`, cacheKey: 'cache-1', version: '1', quote, quotePage } });
  }
  const turn = async message => {
    const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
    const out = []; warns.length = 0;
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { answer: out.find(([e]) => e === 'answer')?.[1], dropped: warns.filter(w => w.event === 'chat_answer_dropped').map(w => w.checks) };
  };
  return { turn };
}

test('E1: two insurer lines from one chunk, number only in the second line -> card released (number_grounded today)', opts, async t => {
  const s = await scenario(t, { chunks: [
    'The free look period applies to new individual policies and not to renewals.\nThe free look period is 15 days from the date the policy document is received.',
    'Ambulance charges are paid for road ambulance only.',
  ] });
  const { answer, dropped } = await s.turn('What is the free look period?');
  assert.deepEqual(dropped, [], `guard dropped the card: ${JSON.stringify(dropped)}`);
  assert.notEqual(answer.answer, DROPPED);
  assert.equal(answer.status, 'evidence_found');
  assert.match(answer.answer, /15 days/);
});

test('E2: an insurer-tier fact answer carries a turn-level source with page and quote (K8)', opts, async t => {
  const s = await scenario(t, { chunks: ['Ambulance charges are paid for road ambulance only.'], facts: [
    ['waiting_initial', { days: 30 }, 'Expenses for any illness within 30 days from the first policy start date are excluded.', 7]] });
  const { answer } = await s.turn('What is the initial waiting period?');
  assert.equal(answer.status, 'evidence_found');
  assert.match(answer.answer, /^30 days initial waiting period/);
  assert.ok(answer.sources.length > 0, 'released card with no turn-level source');
  const src = answer.sources.find(item => item.fact_key === 'waiting_initial');
  assert.ok(src, JSON.stringify(answer.sources));
  assert.equal(src.page, 7);
  assert.ok(src.quote.length > 0 && src.quote.length <= 160);
});
