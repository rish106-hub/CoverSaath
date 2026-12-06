import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { createHoldingsService } from '../src/backend/services/holdings-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';

// Insurer-wording state of a holding whose FSS link has a readable cached pack but no insurer fact rows yet (#445): the app shows `fss`
// exactly when chat can read the pack (current link of this household, verified pack with at least one chunk, readable holding document).
// Synthetic data only; no network, no model. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const VERSION = 'ver_state_1';
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', FSS_HANDOFF_ENABLED: 'true', FSS_NOTICE_SECRET: 'synthetic-notice-secret-0123456789', REFERENCE_DATA_BASE_URL: 'https://fss.example.invalid', REFERENCE_DATA_API_KEY: 'stub-key-not-real' };

const pack = (chunks = [{ id: 'doc_state_1:p7:c0', documentId: 'doc_state_1', pageNumber: 7, text: 'Cataract surgery is covered up to the sum insured after a waiting period of 24 months.' }]) => ({
  packVersion: 'f'.repeat(64), product: { productId: 'prod_state' }, version: { versionId: VERSION },
  documents: [{ documentId: 'doc_state_1', sha256: 'd'.repeat(64), pages: [{ pageNumber: 7, pageSha256: 'a'.repeat(64) }] }],
  chunks,
});

async function world(t) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const services = createBackendServices(db, { env: ENV });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const link = (householdId = a.household) => services.fssHandoffs.link({ householdId, holdingId: holding.id, productId: 'prod_state', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  const putPack = (body = pack(), signature = signatureFor(body)) => services.referenceCache.put({ key: packCacheKey('pages', VERSION), body, signature });
  const view = async (holdingsService = services.holdings) => {
    const holdings = await services.policyHoldings.list({ householdId: a.household, adultId: a.adult });
    return (await holdingsService.summaries({ householdId: a.household, holdings })).get(holding.id);
  };
  const state = async holdingsService => { const v = await view(holdingsService); return [v.wordingState, v.wordingReason]; };
  return { ...fresh, a, services, holding, link, putPack, state, view };
}

test('R1 a linked, readable pack with no insurer rows reads fss ', opts, async t => {
  const w = await world(t);
  await w.link(); await w.putPack();
  assert.deepEqual(await w.state(), ['fss', null]);
  // A holding list with one entry is the only read path (summaries); the dashboard route has no second one.
  const listed = await w.services.policyHoldings.list({ householdId: w.a.household, adultId: w.a.adult });
  const read = (await w.services.holdings.summaries({ householdId: w.a.household, holdings: listed })).get(w.holding.id);
  assert.deepEqual([read.wordingState, read.wordingReason], ['fss', null]);
});

test('R2 the document grant is revoked: missing', opts, async t => {
  const w = await world(t);
  await w.link(); await w.putPack();
  await w.handle.pool.query('UPDATE consent_grants SET revoked_at = $1 WHERE id = $2', [at, w.a.consent]);
  assert.deepEqual(await w.state(), ['missing', 'not_checked']);
});

test('R3 the link belongs to another household: missing', opts, async t => {
  const w = await world(t);
  await w.link(); await w.putPack();
  await seedWorld(w.handle.pool, 'b');
  await w.handle.pool.query('UPDATE holding_fss_links SET household_id = $1 WHERE holding_id = $2', ['household-b', w.holding.id]);
  assert.deepEqual(await w.state(), ['missing', 'not_checked']);
});

test('R4 the pack signature is broken: missing', opts, async t => {
  const w = await world(t);
  await w.link(); await w.putPack(pack(), 'not-the-signature');
  assert.deepEqual(await w.state(), ['missing', 'not_checked']);
});

test('R5 the pack has no chunks: missing', opts, async t => {
  const w = await world(t);
  await w.link(); await w.putPack(pack([]));
  assert.deepEqual(await w.state(), ['missing', 'not_checked']);
});

test('R6 no link: missing/not_checked, even with a cached pack', opts, async t => {
  const w = await world(t);
  await w.putPack();
  assert.deepEqual(await w.state(), ['missing', 'not_checked']);
});

test('R7 without an insurerWording dependency the old result stands', opts, async t => {
  const w = await world(t);
  await w.link(); await w.putPack();
  const old = createHoldingsService({ repository: w.services.holdingPipelineRepository, jobQueue: null, env: ENV });
  assert.deepEqual(await w.state(old), ['missing', 'not_checked']);
});

test('R8 insurer rows present: fss without any pack read', opts, async t => {
  const w = await world(t);
  const repository = Object.create(w.services.holdingPipelineRepository);
  repository.wordingInputs = async args => new Map([...(await w.services.holdingPipelineRepository.wordingInputs(args))].map(([id, inputs]) => [id, { ...inputs, hasInsurerRows: true }]));
  let packReads = 0;
  const insurerWording = { packReadableFor: async () => { packReads += 1; return false; } };
  const service = createHoldingsService({ repository, jobQueue: null, insurerWording, env: ENV });
  assert.deepEqual(await w.state(service), ['fss', null]);
  assert.equal(packReads, 0);
});
