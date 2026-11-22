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
