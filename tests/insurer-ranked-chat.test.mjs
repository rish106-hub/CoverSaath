import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { BOTH_SIDES_SENTENCE } from '../src/backend/services/chat-v1-service.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// Ranked insurer retrieval in a chat turn: a weak match reaches no model prompt (CHAT_INSURER_MIN_SCORE), and a G9 benefit/exclusion pair
// reaches the model and the code answer together. Synthetic pack and data only; the model is a local stub that records every prompt.
// Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const VERSION = 'ver_rchat_1';
const COVER = 'Cataract surgery is covered up to the sum insured after a waiting period of 24 months.';
const EXCL = 'Cataract surgery performed for cosmetic purposes is excluded from cover under this policy wording.';
const WEAK = [
  'Hospitals must hold a valid registration under the local winter clinical establishments rules of the state.',
  'Ayurvedic treatment is covered only at government recognised hospitals within the stated limits.',
  'Domiciliary hospitalisation is not payable unless the treating doctor certifies that transfer was impossible.',
  'The company shall not be liable for any claim arising from war or nuclear risks.',
];
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};
const packOf = lines => ({
  packVersion: 'f'.repeat(64), product: { productId: 'prod_rchat' }, version: { versionId: VERSION },
  documents: [{ documentId: 'doc_rchat', sha256: 'd'.repeat(64), pages: lines.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: lines.map((text, i) => ({ id: `doc_rchat:p${i + 1}:c0`, documentId: 'doc_rchat', pageNumber: i + 1, text })),
});

async function scenario(t, { lines, env: override = {} }) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const env = { ...ENV, ...override };
  const sent = [];
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: settings => ({ async generate({ prompt }) { sent.push(`${settings.instructions}\n${prompt}`); return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } }; } }),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insert(handle.pool, 'policy_profiles', { id: 'profile-rchat', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-rchat', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_rchat', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  const body = packOf(lines);
  await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body, signature: signatureFor(body) });
  const wording = createInsurerWording({ fssHandoffs: services.fssHandoffs, referenceCache: services.referenceCache, holdingRepository: services.holdingPipelineRepository });
  const linesFor = (question, extra = {}) => wording.linesFor({ householdId: a.household, holdingIds: [holding.id], question, ...extra });
  const turn = async message => {
    const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return out;
  };
  return { ...fresh, a, sent, linesFor, turn };
}
const answerOf = out => out.find(([event]) => event === 'answer')[1];

test('C1: a weak ranked match reaches no model prompt when CHAT_INSURER_MIN_SCORE is raised; the default minimum lets it through', opts, async t => {
  const question = 'Does my policy cover a helicopter rescue in winter?';
  const s = await scenario(t, { lines: [COVER, ...WEAK], env: { CHAT_INSURER_MIN_SCORE: '4' } });
  const ranked = await s.linesFor(question, { mode: 'ranked', limit: 8 });
  assert.ok(ranked.length > 0, 'the question must overlap the pack weakly, or the test proves nothing');
  assert.ok(ranked.every(item => item.score < 4 && item.floor === false), JSON.stringify(ranked.map(x => [x.score, x.floor])));
  await s.turn(question);
  const all = [COVER, ...WEAK];
  assert.ok(!s.sent.some(prompt => all.some(line => prompt.includes(line))), 'no pack line in any model prompt');
  // Control: with the default minimum (above 0, any shared term) the same weak line is sent, so the override above is what kept it out.
  const open = await scenario(t, { lines: [COVER, ...WEAK] });
  await open.turn(question);
  assert.ok(open.sent.some(prompt => ranked.some(item => prompt.includes(item.line))), 'control: weak line reaches the model at min score 0');
});

test('C2: a G9 benefit and exclusion pair both reach the model prompt and the code answer words the conflict', opts, async t => {
  const question = 'Is cataract surgery covered?';
  const s = await scenario(t, { lines: [COVER, EXCL, ...WEAK] });
  const floor = await s.linesFor(question, { limit: 3 });
  assert.deepEqual([floor.some(item => item.line === COVER && !item.excluded), floor.some(item => item.line === EXCL && item.excluded)], [true, true], JSON.stringify(floor));
  await s.turn(question);
  assert.ok(s.sent.some(prompt => prompt.includes(COVER) && prompt.includes(EXCL)), 'both sides in one model prompt');
});

test('C2b (no model): the deterministic answer carries both sides and the conflict sentence', opts, async t => {
  const question = 'Is cataract surgery covered?';
  const s = await scenario(t, { lines: [COVER, EXCL, ...WEAK], env: { ANTHROPIC_API_KEY: '' } });
  const answer = answerOf(await s.turn(question));
  assert.equal(answer.answer_source, 'deterministic');
  assert.ok(answer.answer.includes(BOTH_SIDES_SENTENCE), answer.answer);
  assert.ok(answer.answer.includes('Cataract surgery is covered') || /covered up to the sum insured/.test(answer.answer), answer.answer);
  assert.ok(/excluded from cover/.test(answer.answer), answer.answer);
});
