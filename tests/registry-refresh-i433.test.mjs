import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, scenario, fixture } from './support/read-back-harness.mjs';
import { REGISTRY_CACHE_KEY, REGISTRY_TTL_MS, referenceImportDedupeKey } from '../src/backend/services/holding-product-service.js';
import { JobQueueRepository } from '../src/backend/repositories/job-queue-repository.js';

// I433: a stale (but validly signed) registry snapshot is still served and queues one deduped refresh, so products FSS imported
// later become detection candidates without a manual cache delete. Real PostgreSQL through the HTTP routes; everything is invented.
const opts = postgresTestOptions();
const registry = {
  insurers: [{ id: 'ins-acme', canonicalName: 'Acme Health Insurance Company Limited', aliases: ['Acme Health'] }],
  products: [{ productId: 'prod-shield', insurerId: 'ins-acme', productName: 'Acme Health Shield Plus', uinRaw: 'ACMHLIP25001V012526' }],
};
const BROCHURE = 'ACME HEALTH INSURANCE COMPANY LIMITED\nShield Plus Policy Schedule\nRoom rent limit applies as per the policy wording.';
const REGISTRY_DEDUPE = referenceImportDedupeKey({ scope: 'registry', identifier: 'snapshot-v1' });

async function world(t, { seed = 'fresh' } = {}) {
  fixture.pages = [BROCHURE.split('\n').map(text => ({ text, tag: 'paragraph' })), [{ text: 'Schedule of benefits', tag: 'paragraph' }]];
  const env = { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', REFERENCE_DATA_BASE_URL: 'http://127.0.0.1:1', REFERENCE_DATA_API_KEY: 'test-key-not-real' };
  const app = await startApp(t, { env });
  const s = await scenario(app, { name: 'Holding' });
  const holdingId = `hold-${randomUUID()}`;
  const at = new Date().toISOString();
  await app.database.run("DELETE FROM job_queue WHERE kind = 'holding.detect_insurer'");
  await app.database.run('DELETE FROM policy_holdings WHERE document_id = ?', [s.documentId]);
  await app.database.run('INSERT INTO policy_holdings (id, household_id, document_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [holdingId, s.householdId, s.documentId, 'retail_health', 'uploaded', at, at]);
  if (seed !== 'none') {
    // Same repository writer the import job uses, so the row carries a valid signature.
    const { signatureFor } = await import('../src/backend/services/reference-data-port.js');
    const { ReferenceCacheRepository } = await import('../src/backend/repositories/reference-cache-repository.js');
    await new ReferenceCacheRepository(app.database).put({ key: REGISTRY_CACHE_KEY, body: registry, signature: seed === 'bad-signature' ? 'not-a-valid-signature' : signatureFor(registry) });
    if (seed === 'stale') await app.database.run("UPDATE reference_cache SET stale_after = now() - interval '1 hour' WHERE key = ?", [REGISTRY_CACHE_KEY]);
  }
  await app.database.run("DELETE FROM job_queue WHERE kind = 'reference.import'");
  return { app, s, holdingId, env };
}
const registryJobs = app => app.database.many("SELECT status, dedupe_key FROM job_queue WHERE kind = 'reference.import' AND dedupe_key = ?", [REGISTRY_DEDUPE]);
const candidatesUrl = holdingId => `/api/v1/holdings/${holdingId}/product-candidates`;

test('E1 stale valid row: detection serves candidates from the stale body and queues one registry refresh', opts, async t => {
  const { app, s, holdingId } = await world(t, { seed: 'stale' });
  const read = await app.call(candidatesUrl(holdingId), { token: s.token });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.data.candidates[0].candidateId, 'prod-shield');
  assert.equal((await registryJobs(app)).length, 1);
});

test('E2 fresh row: candidates returned and no refresh job queued', opts, async t => {
  const { app, s, holdingId } = await world(t, { seed: 'fresh' });
  const read = await app.call(candidatesUrl(holdingId), { token: s.token });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.data.candidates[0].candidateId, 'prod-shield');
  assert.equal((await app.database.many("SELECT 1 FROM job_queue WHERE kind = 'reference.import'")).length, 0);
});

test('E3 missing row: 503 HOLDING_REGISTRY_UNAVAILABLE and a refresh job (unchanged)', opts, async t => {
  const { app, s, holdingId } = await world(t, { seed: 'none' });
  const read = await app.call(candidatesUrl(holdingId), { token: s.token });
  assert.deepEqual([read.status, read.data.error.code], [503, 'HOLDING_REGISTRY_UNAVAILABLE']);
  assert.equal((await registryJobs(app)).length, 1);
});

test('E4 bad signature: treated like a missing row', opts, async t => {
  const { app, s, holdingId } = await world(t, { seed: 'bad-signature' });
  const read = await app.call(candidatesUrl(holdingId), { token: s.token });
  assert.deepEqual([read.status, read.data.error.code], [503, 'HOLDING_REGISTRY_UNAVAILABLE']);
  assert.equal((await registryJobs(app)).length, 1);
});

test('E5 stale row, two detections: still exactly one queued registry job', opts, async t => {
  const { app, s, holdingId } = await world(t, { seed: 'stale' });
  for (let i = 0; i < 2; i += 1) assert.equal((await app.call(candidatesUrl(holdingId), { token: s.token })).status, 200);
  assert.equal((await registryJobs(app)).length, 1);
});

test('E6 enqueue throws on a stale row: detection still returns candidates', opts, async t => {
  const { app, s, holdingId } = await world(t, { seed: 'stale' });
  const failing = t.mock.method(JobQueueRepository.prototype, 'enqueue', async () => { throw new Error('queue down'); });
  const read = await app.call(candidatesUrl(holdingId), { token: s.token });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.data.candidates[0].candidateId, 'prod-shield');
  assert.ok(failing.mock.callCount() >= 1, 'the refresh was attempted');
});

test('E7 registry TTL is 24 hours', () => {
  assert.equal(REGISTRY_TTL_MS, 86_400_000);
});

test('E8 product search on a stale row: results and a refresh job', opts, async t => {
  const { app, s, holdingId } = await world(t, { seed: 'stale' });
  const hit = await app.call(`/api/v1/holdings/${holdingId}/product-search?q=shield`, { token: s.token });
  assert.equal(hit.status, 200, hit.text);
  assert.equal(hit.data.candidates[0].candidateId, 'prod-shield');
  assert.equal((await registryJobs(app)).length, 1);
});
