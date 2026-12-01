import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { startApp as startHarnessApp, scenario, fixture } from './support/read-back-harness.mjs';
import { LAYOUTS } from '../scripts/fixtures/synthetic-family-schedules.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { createHoldingMembersService } from '../src/backend/services/holding-members-service.js';
import { SETUP_JOB_STATES } from '../src/contracts/holding-setup.js';
import { HOLDING_STATUSES, REFERENCE_OUTCOMES } from '../src/contracts/holdings.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { eraseMemoryForConsentGrant } from '../src/backend/repositories/memory-erasure.js';

// Setup job rows (roadmap RM2.2): the setup view carries jobs { reading, wording }, and the people step waits while the policy is not read.
// Real application and real PostgreSQL over HTTP; the holding status and the stored refresh marker (migration 079) are set directly, the
// way collate and the member refresh leave them. No provider, no model, no FSS call. Synthetic family only (Ravi Verma self, Asha Verma
// spouse, Kabir Verma son, Sunita Verma mother). Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0022' };
const NOW = new Date('2026-12-01T00:00:00Z');
const MARKERS = ['refreshed', 'failed', 'skipped'];

const reading = (rowKey, printedName, relationPrinted) => ({
  rowKey, printedName, relationPrinted, listedConditions: null, insuredSince: null, page: 1, blockIndex: Number(rowKey.slice(1)),
});
const SCHEDULE = [reading('r1', 'Ravi Verma', 'self'), reading('r2', 'Asha Verma', 'spouse'), reading('r3', 'Kabir Verma', 'son'), reading('r4', 'Sunita Verma', 'mother')];

async function world(t, { schedule = SCHEDULE } = {}) {
  const fresh = await freshDatabase(t);
  const { handle, db } = fresh;
  const pool = handle.pool;
  // The clock is injectable so the safety net (a lost marker) can be proved without waiting.
  let now = NOW;
  const services = createBackendServices(db, { env: ENV, clock: () => now });
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  await insert(pool, 'consent_grants', { id: 'pi-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(pool, 'consent_scopes', { id: 'scope-pi-a', consent_grant_id: 'pi-a', resource_type: 'profile_field', action: 'collect', data_category: 'health_or_policy_content', recipient: null });
  await services.app.updateMember({ adultId: a.adult }, a.household, a.member, { displayName: 'Ravi Verma' });
  const tokenA = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  const tokenB = (await services.auth.issueSession({ adultUserId: b.adult })).token;
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  if (schedule.length > 0) {
    await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto })
      .replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent, members: schedule });
  }
  // The first step is already done: a confirmed policy profile is linked, so the walk stands on the people step.
  await insert(pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
  await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: holding.id, policyProfileId: 'profile-a' });
  const server = createApiServer({ database: db, env: ENV, backendServices: services });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, token = tokenA } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text };
  };
  const path = `/api/v1/holdings/${holding.id}/setup`;
  const get = (token = tokenA) => call(path, { token });
  const post = body => call(`${path}/answers`, { method: 'POST', body });
  // What collate and the member refresh leave behind: the holding status, the reference outcome and the refresh marker.
  const leave = ({ status = 'parsed', marker = 'refreshed', reference = null }) => pool.query(
    'UPDATE policy_holdings SET status = $2, members_refresh_outcome = $3, members_refreshed_at = CASE WHEN $3::text IS NULL THEN NULL ELSE now() END, reference_outcome = $4 WHERE id = $1',
    [holding.id, status, marker, reference]);
  const memberRows = async () => Number((await pool.query('SELECT count(*) AS c FROM holding_members WHERE holding_id = $1', [holding.id])).rows[0].c);
  const advance = ms => { now = new Date(now.getTime() + ms); };
  return { ...fresh, advance, pool, services, a, holding, get, post, leave, memberRows, tokenB, call, path };
}

const NAMES = ['Ravi Verma', 'Asha Verma', 'Kabir Verma', 'Sunita Verma'];

test('(a) reading done and marker refreshed: jobs are done, the read rows are listed, no fallback', opts, async t => {
  const w = await world(t);
  await w.leave({ status: 'parsed', marker: 'refreshed', reference: 'attached' });
  const view = (await w.get()).data;
  assert.deepEqual(view.jobs, { reading: 'done', wording: 'done' });
  assert.equal(view.step, 'confirm_people');
  assert.equal(view.items.length, 4);
  assert.equal('householdMembers' in view, false);
  assert.equal('reading' in view, false);
  const people = view.items.map((item, index) => ({ rowId: item.rowId, action: 'confirm', relationToOwner: ['self', 'spouse', 'son', 'mother'][NAMES.indexOf(item.displayName)] ?? ['self', 'spouse', 'son', 'mother'][index] }));
  const posted = await w.post({ step: 'confirm_people', answers: { members: people }, inputKind: 'tap', ifMatch: view.revision });
  assert.equal(posted.status, 200, posted.text);
  assert.deepEqual(posted.data.jobs, { reading: 'done', wording: 'done' });
  assert.deepEqual(posted.data.members.map(member => member.displayName).sort(), [...NAMES].sort());
});

test('(b) reading queued or running: reading state, no members, no household list, no name anywhere', opts, async t => {
  const w = await world(t);
  for (const [status, expected] of [['uploaded', 'queued'], ['insurer_pending', 'queued'], ['product_reported', 'running']]) {
    await w.leave({ status, marker: null });
    const response = await w.get();
    assert.equal(response.status, 200);
    assert.equal(response.data.step, 'confirm_people');
    assert.equal(response.data.reading, expected, status);
    assert.equal(response.data.jobs.reading, expected);
    assert.deepEqual(response.data.members, []);
    assert.deepEqual(response.data.items, []);
    assert.equal('householdMembers' in response.data, false);
    for (const name of ['Ravi Verma', 'Asha Verma', ...NAMES]) assert.equal(response.text.includes(name), false, `${name} must not appear while ${status}`);
  }
});

test('(b2) collate set parsed but the member refresh has not finished: still running, even with the household list present', opts, async t => {
  const w = await world(t, { schedule: [] });
  await w.leave({ status: 'parsed', marker: null });
  const response = await w.get();
  assert.equal(response.data.reading, 'running');
  assert.equal(response.data.jobs.reading, 'running');
  assert.equal('householdMembers' in response.data, false);
  assert.equal(response.text.includes('Ravi Verma'), false);
});

test('(c) marker refreshed with zero member rows: the household list is the fallback', opts, async t => {
  const w = await world(t, { schedule: [] });
  await w.leave({ status: 'parsed', marker: 'refreshed' });
  const view = (await w.get()).data;
  assert.equal(view.jobs.reading, 'done');
  assert.equal(view.step, 'confirm_people');
  assert.ok(view.householdMembers.some(member => member.displayName === 'Ravi Verma'));
  assert.equal(view.householdMembersReason, 'none_found');
  assert.equal('reading' in view, false);
});

test('(d) marker failed shows the fallback with its reason; skipped and no insurer pack also show it', opts, async t => {
  const w = await world(t, { schedule: [] });
  await w.leave({ status: 'parsed', marker: 'failed' });
  let view = (await w.get()).data;
  assert.equal(view.householdMembersReason, 'read_failed');
  assert.ok(view.householdMembers.length >= 1);
  await w.leave({ status: 'parsed', marker: 'skipped', reference: 'disabled' });
  view = (await w.get()).data;
  assert.equal(view.householdMembersReason, 'not_read');
  assert.ok(view.householdMembers.length >= 1);
  assert.equal(view.jobs.wording, 'off');
  await w.leave({ status: 'parsed', marker: 'skipped', reference: 'no_match' });
  view = (await w.get()).data;
  assert.equal(view.householdMembersReason, 'not_read');
  assert.equal(view.jobs.wording, 'failed');
});

test('(e) every holding status, reference outcome and marker answers with states from the closed set and exactly two job keys', opts, async t => {
  const w = await world(t);
  const seen = { reading: new Set(), wording: new Set() };
  const check = async () => {
    const response = await w.get();
    assert.equal(response.status, 200);
    const { jobs } = response.data;
    assert.ok(jobs && typeof jobs === 'object' && !Array.isArray(jobs));
    assert.deepEqual(Object.keys(jobs).sort(), ['reading', 'wording']);
    for (const key of ['reading', 'wording']) {
      assert.ok(SETUP_JOB_STATES.includes(jobs[key]), `${key}=${jobs[key]}`);
      seen[key].add(jobs[key]);
    }
  };
  for (const status of HOLDING_STATUSES) {
    for (const reference of [null, ...REFERENCE_OUTCOMES]) {
      await w.leave({ status, marker: 'refreshed', reference });
      await check();
    }
  }
  for (const marker of [null, ...MARKERS]) {
    await w.leave({ status: 'parsed', marker });
    await check();
  }
  for (const state of SETUP_JOB_STATES) assert.ok(seen.wording.has(state), `wording never produced ${state}`);
  for (const state of ['queued', 'running', 'done']) assert.ok(seen.reading.has(state), `reading never produced ${state}`);
});

test('(f) wording failed with reading done: the people step still opens', opts, async t => {
  const w = await world(t);
  await w.leave({ status: 'ready', marker: 'refreshed', reference: 'unavailable' });
  const view = (await w.get()).data;
  assert.deepEqual(view.jobs, { reading: 'done', wording: 'failed' });
  assert.equal(view.step, 'confirm_people');
  assert.equal(view.items.length, 4);
});

test('(g) a people answer while reading runs is refused with SETUP_STEP_INVALID and writes nothing; once read it is accepted', opts, async t => {
  const w = await world(t);
  await w.leave({ status: 'product_reported', marker: null });
  const rows = await w.pool.query('SELECT id FROM holding_members WHERE holding_id = $1 ORDER BY row_key', [w.holding.id]);
  const body = { step: 'confirm_people', answers: { members: rows.rows.map((row, index) => ({ rowId: row.id, action: 'confirm', relationToOwner: ['self', 'spouse', 'son', 'mother'][index] })) }, inputKind: 'tap', ifMatch: 0 };
  const states = async () => (await w.pool.query('SELECT state, setup_revision FROM holding_members, policy_holdings WHERE holding_members.holding_id = $1 AND policy_holdings.id = $1 ORDER BY row_key', [w.holding.id])).rows;
  const before = [await w.memberRows(), await states()];
  const refused = await w.post(body);
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.data.error?.code ?? refused.data.code, 'SETUP_STEP_INVALID');
  assert.deepEqual([await w.memberRows(), await states()], before);
  await w.leave({ status: 'parsed', marker: 'refreshed' });
  const accepted = await w.post(body);
  assert.equal(accepted.status, 200, accepted.text);
});

test('(h) another adult gets 403 or 404 and the body carries no jobs', opts, async t => {
  const w = await world(t);
  await w.leave({ status: 'parsed', marker: 'refreshed' });
  const response = await w.get(w.tokenB);
  assert.ok([403, 404].includes(response.status), String(response.status));
  assert.equal(response.text.includes('jobs'), false);
  assert.equal(response.text.includes('Ravi Verma'), false);
});

// (i) refreshSafely stores the marker. Real stored pages from the local OCR stub, as in the holding-members pipeline test.
const layout = id => LAYOUTS.find(item => item.id === id);
const readOnlyOcr = ocr => ({
  getLatestJobForDocument: id => ocr.getLatestJobForDocument(id),
  getJobsHoldingPages: id => ocr.getJobsHoldingPages(id),
  getReadyDocument: (...args) => ocr.getReadyDocument(...args),
  getDocumentBlockPages: args => ocr.getDocumentBlockPages(args),
});

async function refreshWorld(t) {
  fixture.pages = layout('L1').pages.map(page => page.blocks);
  const app = await startHarnessApp(t, { env: { POLICY_FACTS_ENABLED: 'true', HOLDINGS_ENABLED: 'true' } });
  const s = await scenario(app, { name: 'Marker' });
  const services = createBackendServices(app.database, { env: { ...app.env, POLICY_FACTS_ENABLED: 'true', HOLDINGS_ENABLED: 'true' } });
  const store = new HoldingMemberRepository(app.database, { households: services.households, columnCrypto: services.columnCrypto });
  const listed = (await app.call(`/api/v1/households/${s.householdId}/holdings`, { token: s.token })).data.holdings;
  const holdingId = listed.find(item => item.documentId === s.documentId).id;
  const events = [];
  const repository = services.holdingPipelineRepository;
  const service = (holdingRepository = repository) => createHoldingMembersService({ holdingRepository, memberRepository: store, ocr: readOnlyOcr(services.ocr), onEvent: event => events.push(event) });
  const marker = () => app.database.one('SELECT members_refresh_outcome AS outcome, members_refreshed_at AS at FROM policy_holdings WHERE id = ?', [holdingId]);
  return { app, s, services, store, repository, holdingId, events, service, marker };
}

test('(i) refreshSafely stores refreshed, failed and skipped; a refresh error never reaches collate; the CHECK rejects other values', opts, async t => {
  const w = await refreshWorld(t);
  const scope = { householdId: w.s.householdId, holdingId: w.holdingId };
  assert.equal((await w.marker()).outcome, null);

  const refreshed = await w.service().refreshSafely(scope);
  assert.equal(refreshed.status, 'refreshed');
  const stored = await w.marker();
  assert.equal(stored.outcome, 'refreshed');
  assert.ok(stored.at, 'the finish time is stored');

  // A thrown refresh error: the call resolves, the marker says failed, the log line carries the fixed code only.
  const throwing = { ...Object.fromEntries(['getHolding', 'linkedDocuments', 'readableDocuments'].map(name => [name, () => { throw new Error('Ravi Verma leaked in an error'); }])), recordMembersRefresh: args => w.repository.recordMembersRefresh(args) };
  const failed = await w.service(throwing).refreshSafely(scope);
  assert.equal(failed.status, 'failed');
  assert.equal((await w.marker()).outcome, 'failed');
  assert.deepEqual(w.events.at(-1), { type: 'holding_members.refresh_failed', code: 'HOLDING_MEMBERS_REFRESH_FAILED' });
  assert.equal(JSON.stringify(w.events).includes('Ravi'), false);

  // Losing the marker write never fails the refresh either.
  const markerBroken = { getHolding: () => { throw new Error('x'); }, recordMembersRefresh: () => { throw new Error('write failed'); } };
  assert.equal((await w.service(markerBroken).refreshSafely(scope)).status, 'failed');
  assert.equal((await w.marker()).outcome, 'failed');

  // Nothing could be read (no stored pages): the outcome is skipped and not "refreshed with nobody".
  const unreadable = createHoldingMembersService({
    holdingRepository: w.repository, memberRepository: w.store, ocr: { ...readOnlyOcr(w.services.ocr), getDocumentBlockPages: async () => [], getJobsHoldingPages: async () => [] },
  });
  assert.equal((await unreadable.refreshSafely(scope)).status, 'skipped');
  assert.equal((await w.marker()).outcome, 'skipped');

  for (const sql of ["UPDATE policy_holdings SET members_refresh_outcome = 'other' WHERE id = ?"]) {
    await assert.rejects(() => w.app.database.run(sql, [w.holdingId]), error => (error.code ?? error.cause?.code) === '23514' || /check/i.test(String(error.message)));
  }
  assert.equal((await w.marker()).outcome, 'skipped');
  // The repository itself refuses a code outside the closed set before it reaches the CHECK.
  await assert.rejects(() => w.repository.recordMembersRefresh({ householdId: w.s.householdId, holdingId: w.holdingId, outcome: 'other' }), { code: 'INVALID_REQUEST' });
});

test('(j) migration 079 up then down then up: columns come and go, existing holdings stay', opts, async t => {
  const w = await world(t);
  const file = new URL('../src/backend/database/postgres/migrations/079_holding_members_refresh_marker.sql', import.meta.url);
  const sql = readFileSync(file, 'utf8');
  const down = sql.split('\n').filter(line => line.startsWith('-- DOWN: ')).map(line => line.slice('-- DOWN: '.length));
  assert.equal(down.length, 2);
  const columns = async () => (await w.pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'policy_holdings' AND column_name IN ('members_refreshed_at', 'members_refresh_outcome') ORDER BY 1")).rows.map(row => row.column_name);
  assert.deepEqual(await columns(), ['members_refresh_outcome', 'members_refreshed_at']);
  const before = (await w.pool.query('SELECT id, status, setup_revision FROM policy_holdings ORDER BY id')).rows;
  assert.ok(before.length >= 1);
  for (const statement of down) await w.pool.query(statement);
  assert.deepEqual(await columns(), []);
  assert.deepEqual((await w.pool.query('SELECT id, status, setup_revision FROM policy_holdings ORDER BY id')).rows, before);
  await w.pool.query(sql);
  assert.deepEqual(await columns(), ['members_refresh_outcome', 'members_refreshed_at']);
  assert.deepEqual((await w.pool.query('SELECT id, status, setup_revision FROM policy_holdings ORDER BY id')).rows, before);
  assert.equal((await w.pool.query('SELECT count(*) AS c FROM policy_holdings WHERE members_refresh_outcome IS NOT NULL')).rows[0].c, '0');
});

const MIGRATION_079 = readFileSync(new URL('../src/backend/database/postgres/migrations/079_holding_members_refresh_marker.sql', import.meta.url), 'utf8');

test('(k) backfill: a holding collated before 079 (parsed, no marker, no member rows) opens step 3 with the fallback after migrate; a rerun changes nothing', opts, async t => {
  const w = await world(t, { schedule: [] });
  await w.leave({ status: 'parsed', marker: null });
  assert.equal((await w.get()).data.reading, 'running', 'before the backfill the holding waits');
  await w.pool.query(MIGRATION_079);
  const first = (await w.pool.query('SELECT members_refresh_outcome AS outcome, members_refreshed_at AS at FROM policy_holdings WHERE id = $1', [w.holding.id])).rows[0];
  assert.equal(first.outcome, 'skipped');
  const view = (await w.get()).data;
  assert.equal(view.jobs.reading, 'done');
  assert.equal(view.step, 'confirm_people');
  assert.equal(view.householdMembersReason, 'not_read');
  assert.ok(view.householdMembers.length >= 1);
  await w.pool.query(MIGRATION_079);
  const second = (await w.pool.query('SELECT members_refreshed_at AS at FROM policy_holdings WHERE id = $1', [w.holding.id])).rows[0];
  assert.deepEqual(second.at, first.at);
  // A holding still being read is not touched by the backfill.
  await w.leave({ status: 'product_reported', marker: null });
  await w.pool.query(MIGRATION_079);
  assert.equal((await w.pool.query('SELECT members_refresh_outcome AS o FROM policy_holdings WHERE id = $1', [w.holding.id])).rows[0].o, null);
});

test('(l) a lost marker write is retried once; when both writes fail the holding opens after 120 s with the fallback', opts, async t => {
  const w = await refreshWorld(t);
  const scope = { householdId: w.s.householdId, holdingId: w.holdingId };
  let calls = 0;
  const flaky = failures => new Proxy(w.repository, { get: (target, name) => (name === 'recordMembersRefresh' ? async args => { calls += 1; if (calls <= failures) throw new Error('write failed'); return target.recordMembersRefresh(args); } : target[name]?.bind?.(target) ?? target[name]) });
  assert.equal((await w.service(flaky(1)).refreshSafely(scope)).status, 'refreshed');
  assert.equal(calls, 2);
  assert.equal((await w.marker()).outcome, 'refreshed', 'the retry stored the marker');
  await w.app.database.run('UPDATE policy_holdings SET members_refresh_outcome = NULL, members_refreshed_at = NULL WHERE id = ?', [w.holdingId]);
  calls = 0;
  assert.equal((await w.service(flaky(2)).refreshSafely(scope)).status, 'refreshed', 'a lost marker never fails the refresh');
  assert.equal(calls, 2);
  assert.equal((await w.marker()).outcome, null);
  assert.deepEqual(w.events.at(-1), { type: 'holding_members.marker_failed', code: 'HOLDING_MEMBERS_REFRESH_FAILED' });
});

test('(l2) safety net: parsed, no marker, no rows: running until 120 s after the holding last changed, then done with the fallback', opts, async t => {
  const w = await world(t, { schedule: [] });
  await w.leave({ status: 'parsed', marker: null });
  assert.equal((await w.get()).data.jobs.reading, 'running');
  w.advance(119 * 1000);
  assert.equal((await w.get()).data.jobs.reading, 'running');
  w.advance(2 * 1000);
  const view = (await w.get()).data;
  assert.equal(view.jobs.reading, 'done');
  assert.equal(view.householdMembersReason, 'not_read');
  assert.ok(view.householdMembers.length >= 1);
});

test('(m) erasing member rows clears the marker: after revocation the reason is not_read, never none_found', opts, async t => {
  const w = await world(t);
  await w.leave({ status: 'parsed', marker: 'refreshed' });
  assert.equal((await w.get()).data.items.length, 4);
  await eraseMemoryForConsentGrant(w.db, { householdId: w.a.household, consentGrantId: w.a.consent });
  assert.equal(await w.memberRows(), 0);
  const cleared = (await w.pool.query('SELECT members_refresh_outcome AS o, members_refreshed_at AS at FROM policy_holdings WHERE id = $1', [w.holding.id])).rows[0];
  assert.deepEqual([cleared.o, cleared.at], [null, null]);
  w.advance(121 * 1000);
  const view = (await w.get()).data;
  assert.equal(view.householdMembersReason, 'not_read');
  assert.notEqual(view.householdMembersReason, 'none_found');
});
