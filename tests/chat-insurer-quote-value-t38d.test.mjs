// T3.8d (docs/build/evals/T3.8d.md): two bugs found by the prod-quote replay of the AWS no-model V08 run (2026-11-30). Synthetic pack lines and household;
// no model call (no chat consent: consent_required, like journey-v08 --no-model).
// C1: an unchecked insurer fact whose quote is cut off before its number is served; the answer then has no quote behind the number, the guard drops the
// card as number_grounded and the user reads "Your documents don't say." (14 V08 rows). The prod quotes below are the real cut-off wording.
// L: chat_answer_dropped lines lost their `checks` array because the logger had no `checks` field shape.
import test from 'node:test';
import assert from 'node:assert/strict';
const { freshDatabase, postgresTestOptions } = await import('./support/pg.mjs');
const { at, insert, seedWorld } = await import('./support/postgres-fixtures.mjs');
const { createBackendServices } = await import('../src/backend/services/index.js');
const { ProviderCallRepository } = await import('../src/backend/repositories/index.js');
const { packCacheKey, signatureFor } = await import('../src/backend/services/reference-data-port.js');
const { createModelRouter } = await import('../src/integrations/index.js');
const { createChatModelGateway, createHouseholdDayBudget } = await import('../src/features/ai-analysis/chat-runtime.js');
const { createLogger } = await import('../src/shared/logging/index.js');
const opts = { ...postgresTestOptions(), timeout: 120_000 };
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5' };
const VERSION = 'ver_t38d_1';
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
  await insert(handle.pool, 'policy_profiles', { id: 'profile-t38d', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'SYNTHUIN0000000000', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-t38d', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_t38d', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  const body = { packVersion: 'f'.repeat(64), product: { productId: 'prod_t38d' }, version: { versionId: VERSION },
    documents: [{ documentId: 'doc_t38d', sha256: 'd'.repeat(64), pages: chunks.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
    chunks: chunks.map((text, i) => ({ id: `doc_t38d:p${i + 1}:c0`, documentId: 'doc_t38d', pageNumber: i + 1, text })) };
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


// Real prod quotes (cut off before the number), from the V08 replay override file.
const PRE_QUOTE = '1.5. Pre-Hospitalization Expenses The Company shall indemnify the Pre-Hospitalization Medical Expenses incurred by the InsuredPerson only if the same is related to an admissible Hospitalization under';
const POST_QUOTE = '1.6. Post-Hospitalization Expenses The Company shall indemnify the Post-Hospitalization Medical Expenses incurred by the Insured Person only if the same is related to an admissible Hospitalizationund';
// The question names both topics (chat-intent), so prod holds both facts, each with its cut-off quote; the user's own question picks one number.
const PRE_AND_POST_CUT = [['pre_hospitalisation_days', { days: 60 }, PRE_QUOTE, 5], ['post_hospitalisation_days', { days: 180 }, POST_QUOTE, 5]];
const CHUNKS = ['Pre-hospitalisation expenses are covered for 60 days before the date of admission.\nPost-hospitalisation expenses are covered for 180 days after the date of discharge.'];

test('Q1: pre-hospitalisation fact whose quote lacks the number -> answer still says 60 days, not 180', opts, async t => {
  const s = await scenario(t, { chunks: CHUNKS, facts: PRE_AND_POST_CUT });
  const { answer, dropped } = await s.turn('How many days before admission are covered?');
  assert.notEqual(answer.answer, DROPPED, `dropped checks: ${JSON.stringify(dropped)}`);
  assert.match(answer.answer, /60 days/);
  assert.doesNotMatch(answer.answer, /180/);
});

test('Q2: post-hospitalisation fact whose quote lacks the number -> answer still says 180 days, not 60', opts, async t => {
  const s = await scenario(t, { chunks: CHUNKS, facts: PRE_AND_POST_CUT });
  const { answer, dropped } = await s.turn('How many days after discharge are covered?');
  assert.notEqual(answer.answer, DROPPED, `dropped checks: ${JSON.stringify(dropped)}`);
  assert.match(answer.answer, /180 days/);
  assert.doesNotMatch(answer.answer, /\b60\b/);
});

test('Q3: pre-hospitalisation fact whose quote holds the number -> released with an insurer_wording turn source (green on main)', opts, async t => {
  const s = await scenario(t, { chunks: CHUNKS, facts: [
    ['pre_hospitalisation_days', { days: 60 }, 'Pre-hospitalisation medical expenses are covered for 60 days before the date of admission.', 5],
    ['post_hospitalisation_days', { days: 180 }, 'Post-hospitalisation medical expenses are covered for 180 days after the date of discharge.', 5]] });
  const { answer } = await s.turn('How many days before admission are covered?');
  assert.match(answer.answer, /60 days/);
  const src = answer.sources.find(item => item.kind === 'insurer_wording' && item.fact_key === 'pre_hospitalisation_days');
  assert.ok(src, JSON.stringify(answer.sources));
});

function logSink() {
  const chunks = [];
  return { write: chunk => { chunks.push(String(chunk)); }, lines: () => chunks.join('').split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

test('L1: chat_answer_dropped keeps the guard check codes in `checks`, filters bad codes, nulls a non-array', () => {
  const out = logSink();
  const logger = createLogger({ destination: out, level: 'trace' });
  logger.warn('chat_answer_dropped', { checks: ['number_grounded'] });
  logger.warn('chat_answer_dropped', { checks: ['number_grounded', 'quote_exact'] });
  logger.warn('chat_answer_dropped', { checks: ['number_grounded', 'Bad Code!', 'x'.repeat(41)] });
  logger.warn('chat_answer_dropped', { checks: 'number_grounded' });
  const [one, several, filtered, notArray] = out.lines();
  assert.equal(one.checks, 'number_grounded');
  assert.equal(one.droppedFields, undefined);
  assert.equal(several.checks, 'number_grounded,quote_exact');
  assert.equal(filtered.checks, 'number_grounded');
  assert.equal(notArray.checks, null);
  assert.equal(notArray.droppedFields, undefined);
});

// Phase C: the cut quote is repaired from the insurer pack clause that holds the number; a duration printed in months still matches its days.
const FULL_PRE_CLAUSE = `${PRE_QUOTE} Section B-1.1 (Hospitalization Expenses). Such expenses shall be indemnified if the same were incurred upto 60 days unless otherwise specified in the Policy Schedule, immediately prior to the date of admission.`;
const FULL_POST_CLAUSE = `${POST_QUOTE.slice(0, -3)}ation under Section B-1.1 (Hospitalization Expenses). Such expenses shall be indemnified if the same were incurred upto 180 days from the date of discharge.`;

test('Q4: the pack holds the full clause behind the cut quote -> 60 days, released, turn source quote holds "60 days"', opts, async t => {
  const s = await scenario(t, { chunks: [`${FULL_PRE_CLAUSE} 1.6. Post-Hospitalization Expenses are covered. ${FULL_POST_CLAUSE}`], facts: PRE_AND_POST_CUT });
  const { answer, dropped } = await s.turn('How many days before admission are covered?');
  assert.deepEqual(dropped, [], `guard dropped the card: ${JSON.stringify(dropped)}`);
  assert.notEqual(answer.answer, DROPPED);
  assert.equal(answer.status, 'evidence_found');
  assert.match(answer.answer, /60 days/);
  const src = answer.sources.find(item => item.kind === 'insurer_wording' && item.fact_key === 'pre_hospitalisation_days');
  assert.ok(src, JSON.stringify(answer.sources));
  assert.match(src.quote, /60 days/);
});

test('W1: waiting_ped 1095 days with a quote in months is still served (no regression)', opts, async t => {
  const s = await scenario(t, { chunks: ['Ambulance charges are paid for road ambulance only.'], facts: [
    ['waiting_ped', { days: 1095 }, 'Pre-existing diseases are covered after 36 months of continuous coverage with the Company.', 4]] });
  const { answer } = await s.turn('What is the waiting period for pre-existing diseases?');
  assert.notEqual(answer.answer, DROPPED);
  assert.match(answer.answer, /1095 days|36 months/);
});
