import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { createFssHandoffService, FSS_HANDOFF_JOB_KIND } from '../src/backend/services/fss-handoff-service.js';
import { FSS_REDRIVE_MAX_ROWS } from '../src/backend/repositories/fss-handoff-repository.js';
import { ReferenceCacheRepository } from '../src/backend/repositories/reference-cache-repository.js';
import { eraseMemoryForDocuments, eraseMemoryForHousehold } from '../src/backend/repositories/memory-erasure.js';
import { ReferenceDataError } from '../src/integrations/insurance-data/index.js';
import { parsePack } from '../src/integrations/insurance-data/schemas.js';
import { createServiceEventLogger } from '../src/server/worker.js';
import { createLogger } from '../src/shared/logging/logger.js';

// FSS handoff redrive (ADR 0037): a non-matched final state is retried after a backoff with a NEW handoff; the send job is enqueued in the same
// transaction as the row; a send no job will retry is decided at once (never a jobless queued row); counts by state are emitted. Synthetic data only.
// Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', FSS_HANDOFF_ENABLED: 'true', FSS_NOTICE_SECRET: 'synthetic-notice-secret-0123456789', REFERENCE_DATA_BASE_URL: 'https://fss.example.invalid', REFERENCE_DATA_API_KEY: 'stub-key-not-real' };
const at = new Date().toISOString();
const DAY = 86_400_000;
const ago = days => new Date(Date.now() - days * DAY).toISOString();

async function setup(t, { holdingRepository = null, jobQueue = null, reader = null } = {}) {
  const fresh = await freshDatabase(t);
  const services = createBackendServices(fresh.db, { env: ENV });
  const calls = [];
  const events = [];
  const client = {
    create: async request => { calls.push(request); return { handoffId: `h-${calls.length}`, requestId: request.requestId, state: 'accepted', versionId: null }; },
    get: async () => { throw new Error('not used'); },
  };
  const make = overrides => createFssHandoffService({
    repository: services.fssHandoffs, holdingRepository: holdingRepository?.(services) ?? services.holdingPipelineRepository, jobQueue: jobQueue ?? services.jobQueue,
    env: ENV, client, reader, onEvent: e => events.push(e), ...overrides,
  });
  return { ...fresh, services, service: make(), make, calls, events };
}

async function seedHolding(s, key, { names = true } = {}) {
  const ids = await seedWorld(s.handle.pool, key);
  const crypto = s.services.holdingPipelineRepository.crypto;
  const profileId = `pp-${key}`;
  const { source_version: sourceVersion } = await s.db.one('SELECT source_version FROM document_uploads WHERE id = ?', [ids.document]);
  await s.db.run(`INSERT INTO policy_profiles (id, household_id, case_id, document_id, source_version, insurer_name_enc, policy_name_enc, insurer_state, policy_name_state,
      confirmation_source, confirmed_at, confirmed_by_adult_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'reported', ?, 'user_statement', ?, ?, ?, ?)`,
  [profileId, ids.household, ids.case, ids.document, sourceVersion, crypto.seal('policy_profiles', 'insurer_name_enc', profileId, 'Synthetic Insurer'),
    names ? crypto.seal('policy_profiles', 'policy_name_enc', profileId, 'Synthetic Plan') : null, names ? 'reported' : 'unknown', at, ids.adult, at, at]);
  const holdingId = `hold-${key}`;
  await s.db.run(`INSERT INTO policy_holdings (id, household_id, document_id, policy_profile_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'retail_health', 'product_reported', ?, ?)`,
    [holdingId, ids.household, ids.document, profileId, at, at]);
  return { ...ids, holdingId };
}

// Inserts one handoff row for a holding, `days` old (created and decided then). Rows must be created oldest first for the latest-row order.
let rowCounter = 0;
async function addRow(s, h, { state, days, outcome = null, fssVersion = null }) {
  rowCounter += 1;
  const when = ago(days);
  const decided = ['queued', 'accepted', 'working'].includes(state) ? null : when;
  await s.db.run(`INSERT INTO fss_handoffs (id, household_id, holding_id, request_id, state, fss_version_id, last_outcome, created_at, updated_at, decided_at, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [`fssh-test-${rowCounter}`, h.household, h.holdingId, `req-test-${rowCounter}`, state, fssVersion, outcome, when, when, decided]);
}
const rows = async (s, holdingId) => s.db.many('SELECT request_id, state, last_outcome FROM fss_handoffs WHERE holding_id = ? ORDER BY created_at, id', [holdingId]);
const sendJobs = async s => s.db.many('SELECT household_id, consent_grant_id, payload_json AS payload FROM job_queue WHERE kind = ?', [FSS_HANDOFF_JOB_KIND]);

test('redrive: a no_match decided past the backoff gets a NEW handoff and send job; the old row stays as history; counts are emitted without names', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'a');
  await addRow(s, h, { state: 'no_match', days: 2, outcome: 'product_unknown' });
  const result = await s.service.poll();
  assert.equal(result.redriven, 1);
  const history = await rows(s, h.holdingId);
  assert.deepEqual(history.map(r => r.state), ['no_match', 'queued']);
  assert.notEqual(history[0].request_id, history[1].request_id, 'a new request id');
  const jobs = await sendJobs(s);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].consent_grant_id, h.consent);
  assert.ok(s.events.some(e => e.type === 'fss.redriven' && e.count === 1));
  const states = s.events.find(e => e.type === 'fss.handoff_states');
  assert.ok(states.states.some(r => r.state === 'no_match' && r.outcome === 'product_unknown' && r.count === 1));
  assert.ok(states.states.some(r => r.state === 'queued' && r.count === 1));
  assert.ok(!JSON.stringify(s.events).includes('Synthetic') && !JSON.stringify(s.events).includes(h.holdingId), 'no names or ids in events');
  assert.equal((await s.service.poll()).redriven, 0, 'the open handoff is never doubled');
  assert.equal((await s.services.fssHandoffs.forHolding(h.holdingId)).state, 'queued', 'forHolding takes the latest row');
});

test('redrive: every non-matched final state is retried', opts, async t => {
  const s = await setup(t);
  const states = ['no_match', 'needs_review', 'unavailable', 'rights_blocked', 'failed'];
  const hs = [];
  for (const [i, state] of states.entries()) {
    const h = await seedHolding(s, `s${i}`);
    await addRow(s, h, { state, days: 2 });
    hs.push(h);
  }
  assert.equal((await s.service.poll({ limit: 10 })).redriven, 5);
  for (const h of hs) assert.equal((await rows(s, h.holdingId)).length, 2);
});

test('redrive: backoff is 1, 3, 7 then 14 days by the count of non-matched rows; too soon queues nothing', opts, async t => {
  const s = await setup(t);
  const soon = await seedHolding(s, 'soon');
  await addRow(s, soon, { state: 'failed', days: 0.5 });
  assert.equal((await s.service.poll()).redriven, 0, 'half a day is inside the first 1-day backoff');

  const two = await seedHolding(s, 'two');
  await addRow(s, two, { state: 'no_match', days: 30 });
  await addRow(s, two, { state: 'no_match', days: 2 });
  const four = await seedHolding(s, 'four');
  for (const days of [60, 50, 40]) await addRow(s, four, { state: 'unavailable', days });
  await addRow(s, four, { state: 'unavailable', days: 10 });
  assert.equal((await s.service.poll()).redriven, 0, '2 rows need 3 days (2 given), 4 rows need 14 days (10 given)');

  await s.db.run("UPDATE fss_handoffs SET decided_at = ? WHERE id = (SELECT id FROM fss_handoffs WHERE holding_id = ? ORDER BY created_at DESC LIMIT 1)", [ago(4), two.holdingId]);
  await s.db.run("UPDATE fss_handoffs SET decided_at = ? WHERE id = (SELECT id FROM fss_handoffs WHERE holding_id = ? ORDER BY created_at DESC LIMIT 1)", [ago(15), four.holdingId]);
  assert.equal((await s.service.poll()).redriven, 2);
  const none = await seedHolding(s, 'seven');
  for (const days of [60, 50]) await addRow(s, none, { state: 'no_match', days });
  await addRow(s, none, { state: 'no_match', days: 6 });
  assert.equal((await s.service.poll()).redriven, 0, '3 rows need 7 days (6 given)');
});

test('redrive: the row cap stops it and is counted; one row below the cap still runs', opts, async t => {
  const s = await setup(t);
  const capped = await seedHolding(s, 'capped');
  for (let i = 0; i < FSS_REDRIVE_MAX_ROWS; i += 1) await addRow(s, capped, { state: 'no_match', days: 100 - i });
  const below = await seedHolding(s, 'below');
  for (let i = 0; i < FSS_REDRIVE_MAX_ROWS - 1; i += 1) await addRow(s, below, { state: 'no_match', days: 100 - i * 5 - 20 });
  const result = await s.service.poll();
  assert.equal(result.redriven, 1);
  assert.equal(result.redriveExhausted, 1);
  assert.equal((await rows(s, capped.holdingId)).length, FSS_REDRIVE_MAX_ROWS);
  assert.equal((await rows(s, below.holdingId)).length, FSS_REDRIVE_MAX_ROWS);
  assert.equal(s.events.find(e => e.type === 'fss.handoff_states').exhausted, 1);
});

test('redrive: a matched latest row, an open row, or any matched row in the history is never re-driven', opts, async t => {
  const s = await setup(t);
  const matched = await seedHolding(s, 'matched');
  await addRow(s, matched, { state: 'matched', days: 20, fssVersion: 'v-1', outcome: 'pulled' });
  const open = await seedHolding(s, 'open');
  await addRow(s, open, { state: 'no_match', days: 20 });
  await addRow(s, open, { state: 'accepted', days: 10 });
  const working = await seedHolding(s, 'working');
  await addRow(s, working, { state: 'working', days: 20 });
  const lateMatch = await seedHolding(s, 'late');
  await addRow(s, lateMatch, { state: 'matched', days: 30, fssVersion: 'v-2' });
  await addRow(s, lateMatch, { state: 'failed', days: 20 });
  const result = await s.service.poll();
  assert.equal(result.redriven, 0);
  assert.equal((await sendJobs(s)).length, 0);
});

test('redrive: not eligible means not re-driven (revoked or expired consent, quarantined document, names no longer confirmed)', opts, async t => {
  const s = await setup(t);
  const revoked = await seedHolding(s, 'revoked');
  await addRow(s, revoked, { state: 'no_match', days: 5 });
  await s.db.run('UPDATE consent_grants SET revoked_at = ? WHERE id = ?', [at, revoked.consent]);
  const expired = await seedHolding(s, 'expired');
  await addRow(s, expired, { state: 'no_match', days: 5 });
  await s.db.run("UPDATE consent_grants SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [expired.consent]);
  const quarantined = await seedHolding(s, 'quarantined');
  await addRow(s, quarantined, { state: 'no_match', days: 5 });
  await s.db.run("UPDATE document_uploads SET lifecycle_state = 'quarantined' WHERE id = ?", [quarantined.document]);
  const unnamed = await seedHolding(s, 'unnamed', { names: false });
  await addRow(s, unnamed, { state: 'no_match', days: 5 });
  assert.equal((await s.service.poll()).redriven, 0);
  assert.deepEqual(await s.services.fssHandoffs.redriveCandidates({ limit: 100 }), []);
});

test('redrive: two concurrent pollers queue exactly one new row and one job', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'race');
  await addRow(s, h, { state: 'no_match', days: 5 });
  const [a, b] = await Promise.all([s.service.poll(), s.service.poll()]);
  assert.equal(a.redriven + b.redriven, 1);
  assert.equal((await rows(s, h.holdingId)).length, 2);
  assert.equal((await sendJobs(s)).length, 1);
  // The same decision list used twice (a stale list): the second claim sees a newer latest row.
  const decided = (await s.db.one("SELECT id FROM fss_handoffs WHERE holding_id = ? AND state = 'no_match'", [h.holdingId])).id;
  const again = await s.services.fssHandoffs.queue({ householdId: h.household, holdingId: h.holdingId, supersede: decided });
  assert.equal(again.created, false);
});

test('redrive: a late notice that matched the decided row wins over a stale redrive claim', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'late');
  await addRow(s, h, { state: 'failed', days: 5 });
  const decided = (await s.db.one('SELECT id, request_id FROM fss_handoffs WHERE holding_id = ?', [h.holdingId]));
  await s.services.fssHandoffs.applyNotice({ requestId: decided.request_id, fssHandoffId: 'h-late', state: 'matched', versionId: 'v-late' });
  const result = await s.services.fssHandoffs.queue({ householdId: h.household, holdingId: h.holdingId, supersede: decided.id });
  assert.equal(result.created, false);
  assert.equal((await rows(s, h.holdingId)).length, 1);
});

test('queue: the handoff row and its send job commit together; a failed enqueue rolls the row back', opts, async t => {
  const failing = { enqueue: async () => { throw Object.assign(new Error('queue down'), { code: 'QUEUE_DOWN' }); } };
  const s = await setup(t, { jobQueue: failing });
  const h = await seedHolding(s, 'outbox');
  await assert.rejects(() => s.service.queueForHolding({ holding: { id: h.holdingId, householdId: h.household, documentId: h.document }, consentGrantId: h.consent }), { code: 'QUEUE_DOWN' });
  assert.equal((await rows(s, h.holdingId)).length, 0, 'no handoff row without its job');
  // The backfill and the redrive paths roll back the same way, and the next window retries.
  const result = await s.service.poll();
  assert.equal(result.backfilled, 0);
  assert.ok(s.events.some(e => e.type === 'fss.poll_row_failed' && e.stage === 'backfill' && e.code === 'QUEUE_DOWN'));
  assert.equal((await rows(s, h.holdingId)).length, 0);
  const healthy = s.make({ jobQueue: s.services.jobQueue });
  assert.equal((await healthy.poll()).backfilled, 1);
  assert.equal((await sendJobs(s)).length, 1);
});

test('send: missing names decide the handoff at once (no jobless queued row); the redrive asks again once names are confirmed', opts, async t => {
  let names = new Map();
  const s = await setup(t, { holdingRepository: services => Object.assign(Object.create(services.holdingPipelineRepository), { confirmedNames: async () => names }) });
  const h = await seedHolding(s, 'names');
  assert.equal((await s.service.poll()).backfilled, 1);
  const [first] = await rows(s, h.holdingId);
  assert.equal(await s.service.send({ householdId: h.household, holdingId: h.holdingId, requestId: first.request_id }), 'names_missing');
  assert.deepEqual((await rows(s, h.holdingId)).map(r => [r.state, r.last_outcome]), [['failed', 'names_missing']]);
  assert.equal(s.calls.length, 0, 'FSS is never called');
  assert.equal((await s.db.one("SELECT count(*) AS n FROM fss_handoffs WHERE state = 'queued'")).n, 0, 'no queued row without a job');
  assert.equal((await s.service.poll()).redriven, 0, 'inside the backoff');
  await s.db.run("UPDATE fss_handoffs SET decided_at = ? WHERE holding_id = ?", [ago(2), h.holdingId]);
  names = new Map([[h.holdingId, { insurerName: 'Synthetic Insurer', productName: 'Synthetic Plan' }]]);
  assert.equal((await s.service.poll()).redriven, 1);
  const [, second] = await rows(s, h.holdingId);
  assert.equal(await s.service.send({ householdId: h.household, holdingId: h.holdingId, requestId: second.request_id }), 'accepted');
});

test('send: a permanent FSS error decides the handoff at once; a retryable one still waits for the job retries', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'perm');
  await s.service.poll();
  const [row] = await rows(s, h.holdingId);
  const args = { householdId: h.household, holdingId: h.holdingId, requestId: row.request_id };
  const permanent = s.make({ client: { create: async () => { throw new ReferenceDataError('REFERENCE_DATA_REQUEST_INVALID', 'x', { retryable: false }); } } });
  assert.equal(await permanent.send(args), 'failed_send');
  assert.deepEqual((await rows(s, h.holdingId)).map(r => [r.state, r.last_outcome]), [['failed', 'request_invalid']]);

  const k = await seedHolding(s, 'retry');
  await s.service.poll();
  const [retry] = await rows(s, k.holdingId);
  const flaky = s.make({ client: { create: async () => { throw new ReferenceDataError('REFERENCE_DATA_UNAVAILABLE', 'x', { retryable: true }); } } });
  await assert.rejects(flaky.send({ householdId: k.household, holdingId: k.holdingId, requestId: retry.request_id }), { retryable: true });
  assert.deepEqual((await rows(s, k.holdingId)).map(r => r.state), ['queued'], 'a retryable failure keeps its job, so it stays queued');
});

test('poll: a queued row that lost its job gets the send job again; a live job is never doubled', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'orphan');
  await addRow(s, h, { state: 'queued', days: 0.01 });
  assert.equal((await s.service.poll()).resumed, 0, 'inside the first hour');
  await s.db.run('UPDATE fss_handoffs SET updated_at = ? WHERE holding_id = ?', [ago(1), h.holdingId]);
  const result = await s.service.poll();
  assert.equal(result.resumed, 1);
  assert.equal((await sendJobs(s)).length, 1);
  assert.equal((await sendJobs(s))[0].consent_grant_id, h.consent);
  await s.db.run('UPDATE fss_handoffs SET updated_at = ? WHERE holding_id = ?', [ago(1), h.holdingId]);
  assert.equal((await s.service.poll()).resumed, 0, 'the live job is found by its dedupe key');
  assert.equal((await sendJobs(s)).length, 1);
});

test('erasure: erasing the holding (its document, or the household) removes every handoff row, superseded ones included, and the link', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'erase');
  const k = await seedHolding(s, 'erase2');
  for (const x of [h, k]) {
    await addRow(s, x, { state: 'no_match', days: 30 });
    await addRow(s, x, { state: 'failed', days: 10 });
  }
  assert.equal((await s.service.poll({ limit: 10 })).redriven, 2);
  assert.equal((await rows(s, h.holdingId)).length, 3);
  await s.services.fssHandoffs.link({ householdId: h.household, holdingId: h.holdingId, productId: 'p-1', matchedBy: 'alias', confidence: 'low' });
  await s.db.transaction(() => eraseMemoryForDocuments(s.db, { householdId: h.household, documentIds: [h.document] }));
  assert.equal((await rows(s, h.holdingId)).length, 0);
  assert.equal(await s.services.fssHandoffs.linkFor(h.holdingId), null);
  assert.equal((await rows(s, k.holdingId)).length, 3, 'another household is untouched');
  await s.db.transaction(() => eraseMemoryForHousehold(s.db, { householdId: k.household }));
  assert.equal((await rows(s, k.holdingId)).length, 0);
});

test('revocation: the real consent revoke removes every handoff row (superseded included) and the link; nothing is left to re-drive', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'revoke');
  await addRow(s, h, { state: 'no_match', days: 30 });
  await addRow(s, h, { state: 'failed', days: 5 });
  assert.equal((await s.service.poll()).redriven, 1);
  assert.equal((await sendJobs(s))[0].consent_grant_id, h.consent, 'the job carries the grant');
  await s.services.fssHandoffs.link({ householdId: h.household, holdingId: h.holdingId, productId: 'p-1', matchedBy: 'alias', confidence: 'low' });
  assert.equal((await rows(s, h.holdingId)).length, 3);
  await s.services.consents.revoke({ grantId: h.consent, revokedByAdultId: h.adult, reason: 'user_request' });
  assert.equal((await rows(s, h.holdingId)).length, 0, 'every row goes with the holding');
  assert.equal(await s.services.fssHandoffs.linkFor(h.holdingId), null);
  assert.equal((await sendJobs(s)).length, 0, 'the consent-bound send job is gone');
  assert.equal((await s.service.poll()).redriven, 0);
});

test('history: a superseded row does not break the pull or the link of the matched handoff after it', opts, async t => {
  const pack = parsePack({
    pack_version: 'f'.repeat(64),
    product: { product_id: 'prod_h_1', product_name: 'Synthetic Plan', insurer_id: 'ins_h_1', insurer_name: 'Synthetic Insurer', line_of_business: 'health' },
    version: { version_id: 'ver_h_1', wording_version: 'W1', effective_from: '2026-01-01', effective_to: null },
    documents: [{ document_id: 'doc_h_1', sha256: 'd'.repeat(64), pages: [{ page_number: 1, text: 'Waiting period: 30 days from the policy start date.', page_sha256: 'e'.repeat(64) }] }],
    facts: [], limitations: [],
  });
  const s = await setup(t, { reader: { read: async () => ({ data: pack }) } });
  const cache = new ReferenceCacheRepository(s.db);
  const service = s.make({ referenceCache: cache, reader: { read: async () => ({ data: pack }) } });
  const h = await seedHolding(s, 'hist');
  await addRow(s, h, { state: 'no_match', days: 5 });
  assert.equal((await service.poll()).redriven, 1);
  const [oldRow, newRow] = await rows(s, h.holdingId);
  assert.equal((await s.services.fssHandoffs.byRequestId(oldRow.request_id)).state, 'no_match', 'the old row is still readable by its request id');
  await s.services.fssHandoffs.applyNotice({ requestId: newRow.request_id, fssHandoffId: 'h-new', state: 'matched', versionId: 'ver_h_1' });
  assert.equal(await service.pull({ householdId: h.household, holdingId: h.holdingId, requestId: newRow.request_id }), 'pulled');
  assert.equal((await s.services.fssHandoffs.linkFor(h.holdingId)).versionId, 'ver_h_1');
  assert.equal(await service.pull({ householdId: h.household, holdingId: h.holdingId, requestId: oldRow.request_id }), 'skipped', 'a superseded row never pulls');
  assert.equal((await s.services.fssHandoffs.forHolding(h.holdingId)).state, 'matched');
  assert.equal((await service.poll()).redriven, 0, 'matched now: never re-driven');
});

test('redrive: flag off does nothing', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'off');
  await addRow(s, h, { state: 'no_match', days: 5 });
  const off = createFssHandoffService({ repository: s.services.fssHandoffs, holdingRepository: s.services.holdingPipelineRepository, jobQueue: s.services.jobQueue, env: {} });
  assert.deepEqual(await off.poll(), { polled: 0 });
  assert.equal((await rows(s, h.holdingId)).length, 1);
});

test('counts: an outcome outside the closed list is counted as other, never echoed', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'other');
  await addRow(s, h, { state: 'needs_review', days: 0.1, outcome: 'free_text_reason_from_fss' });
  const k = await seedHolding(s, 'known');
  await addRow(s, k, { state: 'no_match', days: 0.1, outcome: 'product_unknown' });
  await s.service.poll();
  const { states } = s.events.find(e => e.type === 'fss.handoff_states');
  assert.deepEqual(states.map(r => [r.state, r.outcome, r.count]).sort(), [['needs_review', 'other', 1], ['no_match', 'product_unknown', 1]]);
  assert.ok(!JSON.stringify(s.events).includes('free_text_reason'));
});

test('poll: a queued row whose document is not readable (consent revoked) gets no new send job', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'unreadable');
  await addRow(s, h, { state: 'queued', days: 1 });
  await s.db.run('UPDATE consent_grants SET revoked_at = ? WHERE id = ?', [at, h.consent]);
  assert.equal((await s.service.poll()).resumed, 0);
  assert.equal((await sendJobs(s)).length, 0);
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pending = promise => { const state = { done: false }; promise.then(() => { state.done = true; }, () => { state.done = true; }); return state; };

test('race: a late matched notice waits for an in-flight redrive claim, then is ignored (never matched + queued side by side)', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'raceA');
  await addRow(s, h, { state: 'failed', days: 5 });
  const old = await s.db.one('SELECT id, request_id FROM fss_handoffs WHERE holding_id = ?', [h.holdingId]);
  let release; const gate = new Promise(resolve => { release = resolve; });
  let entered; const inside = new Promise(resolve => { entered = resolve; });
  // The claim has read the latest row and inserted the new one; its transaction is held open here.
  const claim = s.services.fssHandoffs.queue({ householdId: h.household, holdingId: h.holdingId, supersede: old.id, afterInsert: async () => { entered(); await gate; } });
  await inside;
  const notice = s.services.fssHandoffs.applyNotice({ requestId: old.request_id, fssHandoffId: 'h-late', state: 'matched', versionId: 'v-late' });
  const state = pending(notice);
  await sleep(300);
  assert.equal(state.done, false, 'the notice waits for the household lock the claim holds');
  release();
  const [claimed, applied] = await Promise.all([claim, notice]);
  assert.equal(claimed.created, true);
  assert.equal(applied.result, 'ignored');
  assert.deepEqual((await rows(s, h.holdingId)).map(r => r.state), ['failed', 'queued'], 'one outcome: the superseded row stays failed');
});

test('race: an in-flight matched notice wins over a redrive claim that starts meanwhile (the claim sees matched and queues nothing)', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'raceB');
  await addRow(s, h, { state: 'failed', days: 5 });
  const old = await s.db.one('SELECT id, request_id FROM fss_handoffs WHERE holding_id = ?', [h.holdingId]);
  let release; const gate = new Promise(resolve => { release = resolve; });
  let entered; const inside = new Promise(resolve => { entered = resolve; });
  const notice = s.services.fssHandoffs.applyNotice({ requestId: old.request_id, fssHandoffId: 'h-late', state: 'matched', versionId: 'v-late', afterApply: async () => { entered(); await gate; } });
  await inside;
  const claim = s.services.fssHandoffs.queue({ householdId: h.household, holdingId: h.holdingId, supersede: old.id });
  const state = pending(claim);
  await sleep(300);
  assert.equal(state.done, false, 'the claim waits for the household lock the notice holds');
  release();
  const [applied, claimed] = await Promise.all([notice, claim]);
  assert.equal(applied.result, 'applied');
  assert.equal(claimed.created, false);
  assert.deepEqual((await rows(s, h.holdingId)).map(r => r.state), ['matched']);
});

test('notice: accepted or working for a failed row that a newer open row superseded is a clean no-op (no unique violation)', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'superseded');
  await addRow(s, h, { state: 'failed', days: 5 });
  await addRow(s, h, { state: 'queued', days: 1 });
  const [old] = await s.db.many('SELECT request_id FROM fss_handoffs WHERE holding_id = ? ORDER BY created_at, id', [h.holdingId]);
  for (const state of ['accepted', 'working', 'matched', 'no_match']) {
    assert.deepEqual(await s.services.fssHandoffs.applyNotice({ requestId: old.request_id, fssHandoffId: 'h-old', state, ...(state === 'matched' ? { versionId: 'v-1' } : {}) }), { result: 'ignored' });
  }
  assert.deepEqual((await rows(s, h.holdingId)).map(r => r.state), ['failed', 'queued']);
  // The latest failed row (nothing newer) may still be decided by a late notice.
  const k = await seedHolding(s, 'latestfailed');
  await addRow(s, k, { state: 'failed', days: 5 });
  const [only] = await s.db.many('SELECT request_id FROM fss_handoffs WHERE holding_id = ?', [k.holdingId]);
  assert.equal((await s.services.fssHandoffs.applyNotice({ requestId: only.request_id, fssHandoffId: 'h-k', state: 'accepted' })).result, 'applied');
  assert.equal((await s.services.fssHandoffs.applyNotice({ requestId: 'req-does-not-exist', fssHandoffId: 'h-k', state: 'accepted' })).result, 'unknown');
});

test('queue: supersede on a holding with no handoff row never throws and queues nothing', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'norows');
  assert.deepEqual(await s.services.fssHandoffs.queue({ householdId: h.household, holdingId: h.holdingId, supersede: 'fssh-gone' }), { handoff: null, created: false });
  assert.deepEqual(await s.service.queueForHolding({ holding: { id: h.holdingId, householdId: h.household, documentId: h.document }, consentGrantId: h.consent, supersede: 'fssh-gone' }), { queued: false, requestId: null });
  assert.equal((await rows(s, h.holdingId)).length, 0);
});

test('send: an unexpected (non-FSS) error counts an attempt and rethrows; a dead job stops at the resume cap with resume_gave_up', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'dead');
  await s.service.poll();
  const [row] = await rows(s, h.holdingId);
  const crashing = s.make({ client: { create: async () => { throw new TypeError('synthetic bug'); } } });
  await assert.rejects(crashing.send({ householdId: h.household, holdingId: h.holdingId, requestId: row.request_id }), { name: 'TypeError' });
  const after = await s.db.one('SELECT state, attempts, last_outcome FROM fss_handoffs WHERE holding_id = ?', [h.holdingId]);
  assert.deepEqual([after.state, after.attempts, after.last_outcome], ['queued', 1, 'send_error']);
  // The job is dead: only the hourly resume looks at the row. Two more resumes (attempts 2, 3), then it gives up.
  const stale = () => s.db.run('UPDATE fss_handoffs SET updated_at = ? WHERE holding_id = ?', [ago(1), h.holdingId]);
  for (const expected of [2, 3]) {
    await stale();
    const result = await s.service.poll();
    assert.ok(!s.events.some(e => e.type === 'fss.resume_gave_up'));
    assert.equal((await s.db.one('SELECT attempts FROM fss_handoffs WHERE holding_id = ?', [h.holdingId])).attempts, expected);
  }
  await stale();
  const last = await s.service.poll();
  assert.equal(last.resumed, 0);
  assert.ok(s.events.some(e => e.type === 'fss.resume_gave_up' && e.count === 1));
  const done = await s.db.one('SELECT state, last_outcome, decided_at FROM fss_handoffs WHERE holding_id = ?', [h.holdingId]);
  assert.deepEqual([done.state, done.last_outcome, done.decided_at !== null], ['failed', 'resume_gave_up', true]);
  await stale();
  assert.equal((await s.service.poll()).resumed, 0, 'a failed row is not resumed again');
  const counts = s.events.filter(e => e.type === 'fss.handoff_states').at(-1);
  assert.ok(counts.states.some(r => r.state === 'failed' && r.outcome === 'resume_gave_up'), 'the outcome is in the closed counted list');
});

test('poll: a queued row whose document stays unreadable is decided failed doc_not_ready, not resumed forever', opts, async t => {
  const s = await setup(t);
  const h = await seedHolding(s, 'expiring');
  await addRow(s, h, { state: 'queued', days: 1 });
  // An expired consent keeps the holding but makes its document unreadable (a real revoke erases the holding and its rows, covered elsewhere).
  await s.db.run("UPDATE consent_grants SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [h.consent]);
  const result = await s.service.poll();
  assert.equal(result.resumed, 0);
  assert.deepEqual((await rows(s, h.holdingId)).map(r => [r.state, r.last_outcome]), [['failed', 'doc_not_ready']]);
  assert.equal((await sendJobs(s)).length, 0);
  assert.ok(s.events.some(e => e.type === 'fss.handoff_send_failed' && e.outcome === 'doc_not_ready' && e.retryable === false));
  assert.equal((await s.service.poll()).redriven, 0, 'not eligible while the consent is expired: the redrive re-checks');
});

test('worker log: service events go through the logger allow-list (closed fields only, counts per state, nothing else survives)', async () => {
  const lines = [];
  const logger = createLogger({ env: {}, level: 'info', destination: { write: line => lines.push(JSON.parse(line)) } });
  const log = createServiceEventLogger(logger, { workerId: 'w-1' });
  log({ type: 'fss.handoff_states', states: [{ state: 'failed', outcome: 'resume_gave_up', count: 2 }, { state: 'no_match', outcome: null, count: 1 }], exhausted: 1 });
  log({ type: 'fss.poll_row_failed', stage: 'resume', code: 'FSS_X', holdingId: 'hold-secret', name: 'Synthetic Person' });
  log({ event: 'chat_turn_failed', code: 'ROUTER_FAILED', errorName: 'Asha', latencyMs: 12, text: 'free text' });
  log({ type: 'fss.redriven', count: 3 });
  const text = JSON.stringify(lines);
  assert.ok(!text.includes('hold-secret') && !text.includes('Synthetic Person') && !text.includes('free text') && !text.includes('Asha'));
  assert.deepEqual(lines.filter(l => l.event === 'fss_handoff_state').map(l => [l.state, l.outcome, l.count]), [['failed', 'resume_gave_up', 2], ['no_match', null, 1]]);
  assert.equal(lines.find(l => l.event === 'fss_handoff_states').exhausted, 1);
  const row = lines.find(l => l.event === 'fss_poll_row_failed');
  assert.deepEqual([row.stage, row.code, row.droppedFields, row.workerId], ['resume', 'FSS_X', 2, 'w-1']);
  const chat = lines.find(l => l.event === 'chat_turn_failed');
  assert.deepEqual([chat.code, chat.latencyMs, chat.droppedFields], ['ROUTER_FAILED', 12, 1]);
  assert.equal(lines.find(l => l.event === 'fss_redriven').count, 3);
  // #201: counted gauges and expected paths log at info; a failed poll row and a failed chat turn stay at warn.
  assert.deepEqual(['fss_handoff_state', 'fss_handoff_states', 'fss_redriven'].map(e => lines.find(l => l.event === e).level), ['info', 'info', 'info']);
  assert.deepEqual([row.level, chat.level], ['warn', 'warn']);
});
