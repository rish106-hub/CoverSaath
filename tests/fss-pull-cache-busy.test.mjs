import test from 'node:test';
import assert from 'node:assert/strict';
import { createFssHandoffService } from '../src/backend/services/fss-handoff-service.js';
import { createJobWorker } from '../src/backend/services/job-worker.js';
import { createInsuranceDataClient } from '../src/integrations/index.js';
import { SERVICE_ENDPOINTS, DEFAULT_MAX_RESPONSE_BYTES } from '../src/integrations/insurance-data/client.js';
import { parsePack } from '../src/integrations/insurance-data/schemas.js';
import { startFssPollScheduler } from '../src/server/worker.js';

// Issue #209: the pull links from a fresh per-version cache without a pack fetch, a busy lease is rescheduled (never counted toward dead),
// and the pack read has its own size headroom. No database: in-memory fakes. Synthetic data only.

const ENV = { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', FSS_HANDOFF_ENABLED: 'true', REFERENCE_DATA_BASE_URL: 'https://fss.example.invalid', REFERENCE_DATA_API_KEY: 'stub-key-not-real' };
const VERSION = 'ver_cb_1';
const HOUSEHOLD = 'household-cb';
const TEXT = 'Waiting period: 30 days from the policy start date for any illness except accident.';
const rawPack = (pageText = TEXT) => ({
  pack_version: 'f'.repeat(64),
  product: { product_id: 'prod_cb_1', product_name: 'Synthetic Plan', insurer_id: 'ins_cb_1', insurer_name: 'Synthetic Insurer', line_of_business: 'health' },
  version: { version_id: VERSION, wording_version: 'W1', effective_from: '2026-01-01', effective_to: null },
  documents: [{ document_id: 'doc_cb_1', sha256: 'd'.repeat(64), pages: [{ page_number: 1, text: pageText, page_sha256: 'e'.repeat(64) }] }],
  facts: [],
  limitations: [],
});

function fakeCache() {
  const rows = new Map();
  let leaseOwner = null;
  return {
    rows,
    get: async key => (rows.has(key) ? { key, body: rows.get(key), fresh: true } : null),
    put: async ({ key, body }) => { rows.set(key, body); },
    remove: async key => rows.delete(key),
    acquireLease: async ({ owner }) => { if (leaseOwner) return false; leaseOwner = owner; return true; },
    releaseLease: async ({ owner }) => { if (leaseOwner === owner) leaseOwner = null; },
  };
}

function build({ count = 10, packDelayMs = 0, onGet = null } = {}) {
  const cache = fakeCache();
  const links = new Map();
  const outcomes = [];
  const collated = [];
  const events = [];
  const handoffs = new Map();
  for (let i = 0; i < count; i += 1) handoffs.set(`req-${i}`, { requestId: `req-${i}`, state: 'matched', versionId: VERSION, householdId: HOUSEHOLD, holdingId: `holding-${i}`, fssHandoffId: `h-${i}` });
  const calls = { pack: 0 };
  let revoked = false;
  const repository = {
    byRequestId: async id => handoffs.get(id) ?? null,
    withHousehold: async (_household, fn) => fn(),
    link: async ({ holdingId, productId, versionId }) => { links.set(holdingId, { productId, versionId }); },
    recordOutcome: async ({ requestId, outcome }) => { outcomes.push([requestId, outcome]); },
    unlink: async () => false,
  };
  const holdingRepository = {
    getHolding: async ({ householdId, holdingId }) => ({ id: holdingId, householdId, documentId: 'doc-1' }),
    readableDocuments: async ({ documentIds }) => (revoked ? new Set() : new Set(documentIds)),
  };
  const reader = { read: async () => { calls.pack += 1; await new Promise(resolve => setTimeout(resolve, packDelayMs)); return { data: parsePack(rawPack()) }; } };
  if (onGet) { const get = cache.get; cache.get = async key => { await onGet(() => { revoked = true; }); return get(key); }; }
  const service = createFssHandoffService({
    repository, holdingRepository, jobQueue: {}, referenceCache: cache, onPulled: async ({ holding }) => { collated.push(holding.id); }, env: ENV, client: {}, reader, onEvent: e => events.push(e),
  });
  const args = i => ({ householdId: HOUSEHOLD, holdingId: `holding-${i}`, requestId: `req-${i}` });
  return { service, args, links, outcomes, collated, events, calls, cache };
}

test('10 holdings on one version: one pack fetch, the rest are busy (rescheduled, not failed) then link from the cache in the next round', async () => {
  const s = build({ packDelayMs: 40 });
  const first = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => s.service.pull(s.args(i))));
  const busy = first.filter(r => r.status === 'rejected');
  assert.equal(first.filter(r => r.value === 'pulled').length, 1, 'the lease holder pulls');
  assert.equal(busy.length, 9);
  for (const r of busy) {
    assert.equal(r.reason.code, 'FSS_PULL_BUSY');
    assert.equal(r.reason.retryable, true);
    assert.ok(r.reason.reschedule.delayMs >= 5_000 && r.reason.reschedule.delayMs < 10_000, 'a rescheduled wait, not a failed attempt');
  }
  // Next poll cycle: every busy job runs again; the cache is fresh, so no pack read at all.
  const second = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => s.service.pull(s.args(i))));
  assert.ok(second.every(r => r.value === 'pulled'));
  assert.equal(s.calls.pack, 1, 'one pack read for ten holdings');
  assert.equal(s.links.size, 10);
  assert.deepEqual([...s.links.values()].map(l => l.versionId), Array(10).fill(VERSION));
});

test('a second holding of the same version links from the cache without a pack fetch', async () => {
  const s = build({ count: 2 });
  assert.equal(await s.service.pull(s.args(0)), 'pulled');
  assert.equal(await s.service.pull(s.args(1)), 'pulled');
  assert.equal(s.calls.pack, 1);
  assert.ok(s.events.some(e => e.type === 'fss.pull_stored' && e.cached === true));
});

test('cache hit never skips the consent re-check: revoked between the cache read and the link write means no link, no outcome, no collate', async () => {
  let reads = 0;
  let armed = false;
  const s = build({ count: 2, onGet: async revoke => { reads += 1; if (armed && reads >= 2) revoke(); } });
  assert.equal(await s.service.pull(s.args(0)), 'pulled');
  armed = true;
  reads = 0;
  s.collated.length = 0;
  s.outcomes.length = 0;
  assert.equal(await s.service.pull(s.args(1)), 'dropped');
  assert.equal(s.links.has('holding-1'), false);
  assert.deepEqual(s.outcomes, []);
  assert.deepEqual(s.collated, []);
  assert.equal(s.calls.pack, 1, 'and no pack fetch happened');
});

test('a cache row of another version is never used: a normal fetch happens', async () => {
  const s = build({ count: 1 });
  s.cache.rows.set('handoff.pack.facts.other', { versionId: 'other', facts: [] });
  assert.equal(await s.service.pull(s.args(0)), 'pulled');
  assert.equal(s.calls.pack, 1);
});

test('job worker: a rescheduled error puts the job back without failing the attempt', async () => {
  const calls = [];
  const queue = {
    claim: async () => ({ id: 'j1', kind: 'holding.fss_pull', attempt: 3 }),
    heartbeat: async () => true,
    complete: async () => { calls.push('complete'); return true; },
    fail: async () => { calls.push('fail'); return { state: 'dead' }; },
    reschedule: async args => { calls.push(['reschedule', args.delayMs, args.attempt]); return { state: 'rescheduled' }; },
  };
  const error = Object.assign(new Error('busy'), { code: 'FSS_PULL_BUSY', retryable: true, reschedule: { delayMs: 6_000 } });
  const events = [];
  const worker = createJobWorker({ queue, handlers: { 'holding.fss_pull': async () => { throw error; } }, workerId: 'w1', onEvent: e => events.push(e.type) });
  assert.equal((await worker.runOnce()).outcome, 'rescheduled');
  assert.deepEqual(calls, [['reschedule', 6_000, 3]]);
  assert.ok(events.includes('job.rescheduled'));
});

test('handoff.pack has its own response cap above the 256 KB default; the default stays', async () => {
  assert.ok(SERVICE_ENDPOINTS['handoff.pack'].maxBytes > DEFAULT_MAX_RESPONSE_BYTES);
  const big = rawPack();
  big.documents[0].pages = Array.from({ length: 10 }, (_, i) => ({ page_number: i + 1, text: `${'word '.repeat(7_000)}${i}`, page_sha256: 'e'.repeat(64) }));
  const body = JSON.stringify(big);
  assert.ok(Buffer.byteLength(body) > DEFAULT_MAX_RESPONSE_BYTES, 'the pack is bigger than the default cap');
  const client = createInsuranceDataClient({ env: ENV, fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }) });
  const { data } = await client.read('handoff.pack', { handoffId: 'h-1' });
  assert.equal(data.version.versionId, VERSION);
});

test('scheduler: one tick shortly after boot, then every interval; stop cancels the boot tick', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const service = { calls: 0, poll: async () => { service.calls += 1; return { polled: 0 }; } };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const scheduler = startFssPollScheduler({ service, env: ENV, intervalMs: 3_600_000, startDelayMs: 60_000 });
  t.mock.timers.tick(59_999); await flush();
  assert.equal(service.calls, 0);
  t.mock.timers.tick(1); await flush();
  assert.equal(service.calls, 1, 'first poll about a minute after boot');
  t.mock.timers.tick(3_600_000); await flush();
  assert.equal(service.calls, 2);
  await scheduler.stop();
  const other = { calls: 0, poll: async () => { other.calls += 1; return {}; } };
  const stopped = startFssPollScheduler({ service: other, env: ENV, intervalMs: 3_600_000, startDelayMs: 60_000 });
  await stopped.stop();
  t.mock.timers.tick(60_000); await flush();
  assert.equal(other.calls, 0);
});
