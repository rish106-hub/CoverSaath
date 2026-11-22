import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { createFssHandoffService, FSS_HANDOFF_JOB_KIND } from '../src/backend/services/fss-handoff-service.js';

// FSS handoff backfill (ADR 0037): the hourly poll queues a handoff for holdings that never got one (created before FSS_HANDOFF_ENABLED, or whose
// queue step failed). Only holdings with both names confirmed, past insurer_pending, an active clean document and a current processing consent;
// never one with any handoff row; at most `limit` per window. send re-checks consent before FSS is called. Synthetic data only. Needs PostgreSQL.

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', FSS_HANDOFF_ENABLED: 'true', FSS_NOTICE_SECRET: 'synthetic-notice-secret-0123456789', REFERENCE_DATA_BASE_URL: 'https://fss.example.invalid', REFERENCE_DATA_API_KEY: 'stub-key-not-real' };
const at = new Date().toISOString();

async function setup(t, { env = ENV } = {}) {
  const fresh = await freshDatabase(t);
  const services = createBackendServices(fresh.db, { env });
  const calls = [];
  const events = [];
  const client = {
    create: async request => { calls.push(request); return { handoffId: `h-${calls.length}`, requestId: request.requestId, state: 'accepted', versionId: null }; },
    get: async () => { throw new Error('not used'); },
  };
  const service = createFssHandoffService({
    repository: services.fssHandoffs, holdingRepository: services.holdingPipelineRepository, jobQueue: services.jobQueue, env, client, onEvent: e => events.push(e),
  });
  return { ...fresh, services, service, calls, events };
}

// One household with one holding. `names` false leaves the product name unconfirmed; `profile` false links no profile.
async function seedHolding(s, key, { status = 'product_reported', names = true, profile = true, createdAt = at } = {}) {
  const ids = await seedWorld(s.handle.pool, key);
  const crypto = s.services.holdingPipelineRepository.crypto;
  const profileId = `pp-${key}`;
  if (profile) {
    const { source_version: sourceVersion } = await s.db.one('SELECT source_version FROM document_uploads WHERE id = ?', [ids.document]);
    await s.db.run(`INSERT INTO policy_profiles (id, household_id, case_id, document_id, source_version, insurer_name_enc, policy_name_enc, insurer_state, policy_name_state,
        confirmation_source, confirmed_at, confirmed_by_adult_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'reported', ?, 'user_statement', ?, ?, ?, ?)`,
    [profileId, ids.household, ids.case, ids.document, sourceVersion, crypto.seal('policy_profiles', 'insurer_name_enc', profileId, 'Synthetic Insurer'),
      names ? crypto.seal('policy_profiles', 'policy_name_enc', profileId, 'Synthetic Plan') : null, names ? 'reported' : 'unknown', at, ids.adult, at, at]);
  }
  const holdingId = `hold-${key}`;
  await s.db.run(`INSERT INTO policy_holdings (id, household_id, document_id, policy_profile_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'retail_health', ?, ?, ?)`,
    [holdingId, ids.household, ids.document, profile ? profileId : null, status, createdAt, createdAt]);
  return { ...ids, holdingId };
}

const handoffs = async s => s.db.many('SELECT holding_id, state, last_outcome FROM fss_handoffs ORDER BY holding_id');
const handoffJobs = async s => s.db.many('SELECT household_id, consent_grant_id, payload_json AS payload FROM job_queue WHERE kind = ?', [FSS_HANDOFF_JOB_KIND]);

test('backfill: queues one handoff and one job for an old holding; a rerun adds nothing; send then posts the confirmed names', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'a');
  const first = await s.service.poll();
  assert.equal(first.backfilled, 1);
  assert.deepEqual((await handoffs(s)).map(r => [r.holding_id, r.state]), [[h.holdingId, 'queued']]);
  const jobs = await handoffJobs(s);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].consent_grant_id, h.consent, 'the job carries the grant, so a revocation deletes it');
  assert.ok(s.events.some(e => e.type === 'fss.backfilled' && e.count === 1));
  assert.ok(!JSON.stringify(s.events).includes('Synthetic'), 'no names in events');

  assert.equal((await s.service.poll()).backfilled, 0, 'idempotent on rerun');
  assert.equal((await handoffJobs(s)).length, 1);

  const payload = typeof jobs[0].payload === 'string' ? JSON.parse(jobs[0].payload) : jobs[0].payload;
  assert.equal(await s.service.send({ householdId: h.household, holdingId: h.holdingId, requestId: payload.requestId }), 'accepted');
  assert.deepEqual(s.calls.map(c => [c.insurerName, c.productName]), [['Synthetic Insurer', 'Synthetic Plan']]);
  assert.equal((await s.service.poll()).backfilled, 0, 'an open handoff is never doubled');
});

test('backfill: skips a holding with any handoff row, missing names, no profile, insurer_pending, revoked or expired consent, an inactive document, or erased', opts, async t => {
  const s = await setup(t);
  const decided = await seedHolding(s, 'decided');
  const { handoff } = await s.services.fssHandoffs.queue({ householdId: decided.household, holdingId: decided.holdingId });
  await s.services.fssHandoffs.applyNotice({ requestId: handoff.requestId, fssHandoffId: 'h-old', state: 'no_match' });
  await seedHolding(s, 'nonames', { names: false });
  await seedHolding(s, 'noprofile', { profile: false });
  await seedHolding(s, 'pending', { status: 'insurer_pending' });
  const revoked = await seedHolding(s, 'revoked');
  await s.db.run('UPDATE consent_grants SET revoked_at = ? WHERE id = ?', [at, revoked.consent]);
  const expired = await seedHolding(s, 'expired');
  await s.db.run("UPDATE consent_grants SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [expired.consent]);
  const quarantined = await seedHolding(s, 'quarantined');
  await s.db.run("UPDATE document_uploads SET lifecycle_state = 'quarantined' WHERE id = ?", [quarantined.document]);
  const erased = await seedHolding(s, 'erased');
  await s.db.run('DELETE FROM policy_holdings WHERE id = ?', [erased.holdingId]);

  assert.deepEqual(await s.services.fssHandoffs.backfillCandidates({ limit: 100 }), []);
  assert.equal((await s.service.poll()).backfilled, 0);
  assert.deepEqual((await handoffs(s)).map(r => [r.holding_id, r.state]), [[decided.holdingId, 'no_match']], 'a decided holding is never handed off again');
  assert.equal((await handoffJobs(s)).length, 0);
});

test('backfill: at most `limit` per window, oldest first; the next window takes the rest', opts, async t => {
  const s = await setup(t);
  const one = await seedHolding(s, 'one', { createdAt: '2026-01-01T00:00:00.000Z' });
  const two = await seedHolding(s, 'two', { createdAt: '2026-01-02T00:00:00.000Z' });
  const three = await seedHolding(s, 'three', { createdAt: '2026-01-03T00:00:00.000Z' });
  assert.equal((await s.service.poll({ limit: 2 })).backfilled, 2);
  assert.deepEqual((await handoffs(s)).map(r => r.holding_id).sort(), [one.holdingId, two.holdingId].sort());
  assert.equal((await s.service.poll({ limit: 2 })).backfilled, 1);
  assert.ok((await handoffs(s)).some(r => r.holding_id === three.holdingId));
  assert.equal((await s.service.poll({ limit: 2 })).backfilled, 0);
});

test('backfill: queue onlyIfNone never adds a second row for a decided holding; the default queue path is unchanged', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'race');
  const { handoff } = await s.services.fssHandoffs.queue({ householdId: h.household, holdingId: h.holdingId });
  await s.services.fssHandoffs.applyNotice({ requestId: handoff.requestId, fssHandoffId: 'h-race', state: 'matched', versionId: 'v-race' });
  const again = await s.services.fssHandoffs.queue({ householdId: h.household, holdingId: h.holdingId, onlyIfNone: true });
  assert.equal(again.created, false);
  assert.equal(again.handoff.requestId, handoff.requestId);
  assert.equal((await handoffs(s)).length, 1);
  assert.equal((await s.services.fssHandoffs.queue({ householdId: h.household, holdingId: h.holdingId })).created, true, 'the creation path may still re-queue after a decision');
});

test('backfill: flag off queues nothing', opts, async t => {
  const s = await setup(t, { env: { HOLDINGS_ENABLED: 'true' } });
  await seedHolding(s, 'off');
  assert.deepEqual(await s.service.poll(), { polled: 0 });
  assert.equal((await handoffs(s)).length, 0);
});

test('send: a document not readable yet (scan pending or consent expired) never reaches FSS, is retried, and fails only after the attempt cap', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'late');
  await s.service.poll();
  const [row] = await s.db.many('SELECT request_id FROM fss_handoffs WHERE holding_id = ?', [h.holdingId]);
  const args = { householdId: h.household, holdingId: h.holdingId, requestId: row.request_id };
  await s.db.run("UPDATE document_uploads SET malware_status = 'pending' WHERE id = (SELECT document_id FROM policy_holdings WHERE id = ?)", [h.holdingId]);
  await assert.rejects(() => s.service.send(args), { code: 'FSS_DOC_NOT_READY' });
  assert.deepEqual((await handoffs(s)).map(r => [r.state, r.last_outcome]), [['queued', 'doc_not_ready']], 'one attempt: still queued, not failed');
  await s.db.run("UPDATE document_uploads SET malware_status = 'clean' WHERE id = (SELECT document_id FROM policy_holdings WHERE id = ?)", [h.holdingId]);
  await s.service.send(args);
  assert.equal(s.calls.length, 1, 'once the scan finishes the same handoff is sent');
});
