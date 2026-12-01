import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';
import { SETUP_CONSENT_REQUEST, SETUP_STEPS, SETUP_WORDING } from '../src/contracts/holding-setup.js';
import { PURPOSES } from '../src/contracts/data-purposes.js';
import { DATA_PURPOSE_REGISTRY } from '../src/contracts/data-purpose-registry.js';
import { describeStep } from '../src/features/holding-setup/index.js';

// RM2.6 (T2): the setup view carries holdingId, the consent object, item page, suggested relation and the "Something else" edge option.
// Real routes and services on the synthetic family L1 (Ravi, Asha, Kabir, Sunita Verma); the policy step uses a stub of the existing
// confirm-product path (no registry, no provider, no model). Mode: HOLDINGS_ENABLED on, session read from the bearer token.
// Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).
const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0026' };
const NOW = new Date('2026-12-01T00:00:00Z');
const STUBBED_UINS = ['SYNTHUIN1', 'OTHERUIN2'];

const reading = (rowKey, printedName, relationPrinted, extra = {}) => ({
  rowKey, printedName, relationPrinted, listedConditions: null, insuredSince: null, page: 1, blockIndex: Number(rowKey.slice(1)), ...extra,
});
const SCHEDULE = [
  reading('r1', 'Ravi Verma', 'self'),
  reading('r2', 'Asha Verma', 'spouse'),
  reading('r3', 'Kabir Verma', 'son', { page: 2 }),
  reading('r4', 'Sunita Verma', 'mother', { listedConditions: { ids: ['diabetes'], raw: ['Diabetes Mellitus'] } }),
];

async function world(t, { schedule = SCHEDULE, granted = false, env = ENV } = {}) {
  const fresh = await freshDatabase(t);
  const { handle, db } = fresh;
  const pool = handle.pool;
  const services = createBackendServices(db, { env, clock: () => NOW });
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  await insert(pool, 'adult_users', { id: 'adult-a2' });
  await insert(pool, 'household_roles', { id: 'role-a2', household_id: a.household, adult_user_id: 'adult-a2', role: 'member' });
  await services.app.updateMember({ adultId: a.adult }, a.household, a.member, { displayName: 'Ravi Verma' });
  const tokenA = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  const tokenB = (await services.auth.issueSession({ adultUserId: b.adult })).token;
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const holdingB = await services.policyHoldings.create({ householdId: b.household, adultId: b.adult, documentId: b.document, kind: 'retail_health', policyId: b.policy });
  await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto })
    .replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent, members: schedule });
  await pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [holding.id]);
  const holdingProducts = {
    enabled: () => true,
    async candidates() { return { holdingId: holding.id, profileVersion: 0, candidates: [{ candidateId: 'cand-1', insurerName: 'Synthetic Insurer', productName: 'Synthetic Plan', uin: STUBBED_UINS[0], insurerSlug: 'synthetic-insurer', rank: 1 }] }; },
    async confirmProduct() {
      await insert(pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
      await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: holding.id, policyProfileId: 'profile-a' });
      return { replay: false };
    },
  };
  const server = createApiServer({ database: db, env, backendServices: { ...services, holdingProducts } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, token = tokenA, headers = {} } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text };
  };
  const path = id => `/api/v1/holdings/${id}/setup`;
  const get = (token = tokenA, id = holding.id) => call(path(id), { token });
  const post = (body, { token = tokenA, id = holding.id } = {}) => call(`${path(id)}/answers`, { method: 'POST', token, body });
  // The same body the app posts: the backend's own grantRequest plus the household and the acting adult.
  const grantOverHttp = (request = SETUP_CONSENT_REQUEST) => call('/api/v1/consents', {
    method: 'POST', token: tokenA, headers: { 'Idempotency-Key': `grant-${Math.random().toString(36).slice(2)}` },
    body: { ...request, householdId: a.household, subjectAdultId: a.adult },
  });
  const count = async (table, where = '1=1', params = []) => Number((await pool.query(`SELECT count(*) AS c FROM ${table} WHERE ${where}`, params)).rows[0].c);
  const w = { ...fresh, pool, services, a, b, holding, holdingB, get, post, call, grantOverHttp, count, tokenA, tokenB };
  if (granted) assert.equal((await grantOverHttp()).status, 201);
  return w;
}

const KEYS = ['needed', 'purpose', 'grantRequest'];
const policyBody = view => ({ step: 'confirm_policy', answers: { choice: 'confirm', candidateId: view.items[0].candidateId }, inputKind: 'tap', ifMatch: view.revision });
const peopleAnswers = view => ({
  members: view.items.map(item => ({ rowId: item.rowId, action: 'confirm', relationToOwner: { 'Ravi Verma': 'self', 'Asha Verma': 'spouse', 'Kabir Verma': 'son', 'Sunita Verma': 'mother' }[item.displayName] })),
});

test('registry: profile_intake and health_or_policy_content already exist; the consent constant uses them', () => {
  assert.ok(Object.hasOwn(PURPOSES, 'profile_intake'));
  assert.ok(DATA_PURPOSE_REGISTRY.some(entry => entry.category === 'health_or_policy_content' && entry.purposes.includes('profile_intake')));
  assert.deepEqual(SETUP_CONSENT_REQUEST.scopes, [{ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null }]);
  assert.equal(SETUP_CONSENT_REQUEST.purpose, 'profile_intake');
  assert.equal(SETUP_CONSENT_REQUEST.evidenceMethod, 'typed');
  assert.equal(typeof SETUP_CONSENT_REQUEST.noticeVersion, 'string');
});

test('a-d: consent.needed follows the acting adult\'s own active profile_intake grant, on wait, confirm_policy and confirm_people', opts, async t => {
  const w = await world(t);
  const expectedRequest = { purpose: 'profile_intake', noticeVersion: SETUP_CONSENT_REQUEST.noticeVersion, evidenceMethod: 'typed', scopes: [{ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null }] };
  const needed = { needed: true, purpose: 'profile_intake', grantRequest: expectedRequest };
  const wait = async () => {
    await w.pool.query("UPDATE policy_holdings SET status = 'product_reported', members_refresh_outcome = NULL, members_refreshed_at = NULL WHERE id = $1", [w.holding.id]);
    const view = (await w.get()).data;
    await w.pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [w.holding.id]);
    return view;
  };
  // (a) no grant: every variant asks for consent with the Q1 scope.
  const policy = (await w.get()).data;
  assert.equal(policy.step, 'confirm_policy');
  assert.deepEqual(policy.consent, needed);
  const confirmed = await w.post(policyBody(policy));
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.data.step, 'confirm_people');
  assert.deepEqual(confirmed.data.consent, needed);
  const waiting = await wait();
  assert.equal(waiting.reading, 'running');
  assert.deepEqual(waiting.consent, needed);
  // (d) another adult's grant in the same household does not flip it.
  await w.services.consents.grant({ householdId: w.a.household, subjectAdultId: 'adult-a2', purpose: 'profile_intake', scopes: [{ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null }] });
  assert.equal((await w.get()).data.consent.needed, true);
  // (b) after a real POST /api/v1/consents with the served body.
  const granted = await w.grantOverHttp(confirmed.data.consent.grantRequest);
  assert.equal(granted.status, 201, granted.text);
  assert.deepEqual((await w.get()).data.consent, { needed: false, purpose: 'profile_intake', grantRequest: null });
  assert.deepEqual((await wait()).consent, { needed: false, purpose: 'profile_intake', grantRequest: null });
  // (c) revoked: needed again.
  const revoked = await w.call(`/api/v1/consents/${granted.data.id}/revoke`, { method: 'POST', body: {} });
  assert.equal(revoked.status, 200, revoked.text);
  assert.deepEqual((await w.get()).data.consent, needed);
});

test('e: confirm_people with no grant is 403 CONSENT_REQUIRED and writes nothing', opts, async t => {
  const w = await world(t);
  const policy = (await w.get()).data;
  const people = (await w.post(policyBody(policy))).data;
  const before = [await w.count('holding_members', "state = 'confirmed'"), await w.count('household_members')];
  const refused = await w.post({ step: 'confirm_people', answers: peopleAnswers(people), inputKind: 'tap', ifMatch: people.revision });
  assert.deepEqual([refused.status, refused.data.error.code], [403, 'CONSENT_REQUIRED']);
  assert.deepEqual([await w.count('holding_members', "state = 'confirmed'"), await w.count('household_members')], before);
});

test('f: a consentGrantId in the body is never used; a foreign grant writes nothing, the own grant is the one recorded', opts, async t => {
  const w = await world(t);
  const foreign = await w.services.consents.grant({ householdId: w.a.household, subjectAdultId: 'adult-a2', purpose: 'profile_intake', scopes: [{ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null }] });
  const policy = (await w.get()).data;
  const people = (await w.post(policyBody(policy))).data;
  const body = { step: 'confirm_people', answers: peopleAnswers(people), inputKind: 'tap', ifMatch: people.revision, consentGrantId: foreign.id };
  // The caller has no grant of their own: refused, nothing written under the foreign one.
  const refused = await w.post(body);
  assert.deepEqual([refused.status, refused.data.error.code], [403, 'CONSENT_REQUIRED']);
  assert.equal(await w.count('holding_members', "state = 'confirmed'"), 0);
  const own = await w.grantOverHttp();
  assert.equal(own.status, 201);
  // A malformed id is still a coded 400, never accepted.
  const malformed = await w.post({ ...body, consentGrantId: '../x' });
  assert.deepEqual([malformed.status, malformed.data.error.code], [400, 'SETUP_ANSWER_INVALID']);
  assert.equal(await w.count('holding_members', "state = 'confirmed'"), 0);
  // With their own grant the same body succeeds, and no row carries the foreign grant id.
  const accepted = await w.post(body);
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(await w.count('holding_members', 'consent_grant_id = $1', [foreign.id]), 0);
  assert.equal(await w.count('member_declarations', 'consent_grant_id = $1', [foreign.id]), 0);
});

// Every step that writes under the consent grant, read from the step map: all but the registry step (no person data) and the last one.
const WRITE_STEPS = SETUP_STEPS.filter(step => !['confirm_policy', 'ready'].includes(step));

test('f2: on every write step a body naming another adult\'s grant is refused without an own grant and writes no row carrying it', opts, async t => {
  const w = await world(t, { granted: true, env: { ...ENV, SETUP_OTHER_CONDITIONS_ENABLED: 'true' } });
  const foreign = await w.services.consents.grant({ householdId: w.a.household, subjectAdultId: 'adult-a2', purpose: 'profile_intake', scopes: [{ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null }] });
  const answersFor = {
    confirm_people: peopleAnswers,
    declared_conditions: view => ({ members: view.items.map(item => ({ rowId: item.rowId, keptListed: item.listed.map(listed => listed.conditionId), added: ['none'] })) }),
    other_conditions: () => ({ choice: 'skip' }),
  };
  const carriers = () => Promise.all(['holding_members', 'member_declarations', 'household_memory_facts'].map(table => w.count(table, 'consent_grant_id = $1', [foreign.id])));
  let view = (await w.post(policyBody((await w.get()).data))).data;
  const visited = [];
  while (WRITE_STEPS.includes(view.step)) {
    visited.push(view.step);
    const body = { step: view.step, answers: answersFor[view.step](view), inputKind: 'tap', ifMatch: view.revision, consentGrantId: foreign.id };
    const ownGrant = (await w.get()).data.consent;
    assert.equal(ownGrant.needed, false);
    // Revoke the caller's own grants so only the foreign one remains in the household.
    const own = await w.pool.query("SELECT id FROM consent_grants WHERE subject_adult_id = $1 AND purpose = 'profile_intake' AND revoked_at IS NULL", [w.a.adult]);
    for (const row of own.rows) assert.equal((await w.call(`/api/v1/consents/${row.id}/revoke`, { method: 'POST', body: {} })).status, 200);
    const refused = await w.post(body);
    assert.deepEqual([refused.status, refused.data.error.code], [403, 'CONSENT_REQUIRED'], view.step);
    assert.deepEqual(await carriers(), [0, 0, 0], view.step);
    assert.equal((await w.grantOverHttp()).status, 201);
    const accepted = await w.post(body);
    assert.equal(accepted.status, 200, accepted.text);
    assert.deepEqual(await carriers(), [0, 0, 0], view.step);
    view = accepted.data;
  }
  assert.deepEqual(visited, WRITE_STEPS);
});

test('g: every step of the machine carries holdingId equal to the path id and the three-key consent object', opts, async t => {
  const w = await world(t, { granted: true, env: { ...ENV, SETUP_OTHER_CONDITIONS_ENABLED: 'true' } });
  const seen = [];
  const check = view => {
    seen.push(view.step);
    assert.equal(view.holdingId, w.holding.id);
    assert.deepEqual(Object.keys(view.consent).sort(), [...KEYS].sort());
    assert.equal(view.consent.purpose, 'profile_intake');
    assert.equal(view.version, 'holding-setup/v2');
  };
  let view = (await w.get()).data;
  check(view);
  view = (await w.post(policyBody(view))).data;
  check(view);
  view = (await w.post({ step: 'confirm_people', answers: peopleAnswers(view), inputKind: 'tap', ifMatch: view.revision })).data;
  check(view);
  assert.equal(view.step, 'declared_conditions');
  view = (await w.post({ step: 'declared_conditions', answers: { members: view.items.map(item => ({ rowId: item.rowId, keptListed: item.listed.map(listed => listed.conditionId), added: [item.displayName === 'Asha Verma' ? 'hypertension' : 'none'] })) }, inputKind: 'tap', ifMatch: view.revision })).data;
  check(view);
  assert.equal(view.step, 'other_conditions');
  view = (await w.post({ step: 'other_conditions', answers: { choice: 'skip' }, inputKind: 'tap', ifMatch: view.revision })).data;
  check(view);
  assert.equal(view.step, 'ready');
  assert.deepEqual(new Set(seen), new Set(['confirm_policy', 'confirm_people', 'declared_conditions', 'other_conditions', 'ready']));
  // (j) the UIN is on confirm_policy items[0] only.
  for (const body of [JSON.stringify(view)]) for (const uin of STUBBED_UINS) assert.equal(body.includes(uin), false, uin);
});

test('h-i-j: item page, suggestedRelation, ageBand, selfQuestion for every Relation; edgeOptions; uin only on the policy item', opts, async t => {
  const schedule = MEMBER_RELATIONSHIPS.map((relation, index) => reading(`r${index + 1}`, `Person ${relation.replace('_', ' ')}`, relation, { page: index + 1 }));
  const w = await world(t, { schedule, granted: true });
  const policy = (await w.get()).data;
  // (i) + (j) on the policy step.
  assert.deepEqual(policy.edgeOptions, [{ value: 'something_else', label: SETUP_WORDING.confirm_policy.somethingElseLabel }]);
  assert.equal(policy.items[0].uin, STUBBED_UINS[0]);
  const people = (await w.post(policyBody(policy))).data;
  assert.equal(people.step, 'confirm_people');
  assert.equal(people.items.length, MEMBER_RELATIONSHIPS.length);
  for (const [index, relation] of MEMBER_RELATIONSHIPS.entries()) {
    const item = people.items.find(entry => entry.displayName === `Person ${relation.replace('_', ' ')}`);
    assert.ok(item, relation);
    assert.equal(item.suggestedRelation, relation);
    assert.ok(MEMBER_RELATIONSHIPS.includes(item.suggestedRelation));
    assert.equal(item.page, index + 1);
    assert.equal(item.ageBand, null);
    assert.equal(item.selfQuestion, relation === 'self' ? SETUP_WORDING.confirm_people.selfQuestion(item.displayName) : null);
  }
  assert.equal(JSON.stringify(people).includes(STUBBED_UINS[0]), false);
  // The wait body carries no UIN either.
  await w.pool.query("UPDATE policy_holdings SET status = 'product_reported', members_refresh_outcome = NULL, members_refreshed_at = NULL WHERE id = $1", [w.holding.id]);
  const waiting = await w.get();
  assert.equal(waiting.data.reading, 'running');
  for (const uin of STUBBED_UINS) assert.equal(waiting.text.includes(uin), false);
});

test('h: a row without a printed relation gives a null suggestedRelation and no selfQuestion; page is a number or null', () => {
  const member = (rowId, extra) => ({ rowId, state: 'read', memberId: null, displayName: rowId, relationToOwner: null, conditionsAnsweredAt: null, insurerCheckAnsweredAt: null, ...extra });
  const view = describeStep({ profileConfirmed: true, members: [member('a', { relationPrinted: null, page: 3 }), member('b', { relationPrinted: 'not-a-relation' }), member('c', { relationPrinted: 'self', page: null })], declarations: [] });
  const [a, b, c] = view.items;
  assert.deepEqual([a.suggestedRelation, a.selfQuestion, a.page], [null, null, 3]);
  assert.deepEqual([b.suggestedRelation, b.selfQuestion, b.page], [null, null, null]);
  assert.deepEqual([c.suggestedRelation, c.page], ['self', null]);
  assert.equal(typeof c.selfQuestion, 'string');
});

test('ownership: a foreign household token gets 404 HOLDING_NOT_FOUND on GET and POST with no consent, holdingId or jobs in the body', opts, async t => {
  const w = await world(t, { granted: true });
  for (const response of [
    await w.get(w.tokenB, w.holding.id),
    await w.post({ step: 'confirm_policy', answers: { choice: 'confirm' }, inputKind: 'tap', ifMatch: 0 }, { token: w.tokenB, id: w.holding.id }),
  ]) {
    assert.equal(response.status, 404);
    assert.equal(response.data.error.code, 'HOLDING_NOT_FOUND');
    for (const key of ['consent', 'holdingId', 'jobs']) assert.equal(response.text.includes(`"${key}"`), false, key);
    for (const uin of STUBBED_UINS) assert.equal(response.text.includes(uin), false);
  }
});
