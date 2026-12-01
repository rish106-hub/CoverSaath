import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { insurerSlugFor } from '../src/contracts/insurer-slugs.js';
import { CATALOGUE_V1 } from '../src/features/question-planner/index.js';
import { COVER_PROFILE_FACT_KEYS } from '../src/backend/services/cover-profile-service.js';

// RM2.5 (T4): GET /api/v1/households/{id}/cover-profile. Two synthetic holdings (one at confirm_people, one without a read), shape and
// order of the seven facts, conflicting and unknown keys, owner-only access, flag off, and proof that the read writes nothing and calls
// no provider. Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0025' };
const NOW = new Date('2026-12-01T00:00:00Z');
const reading = (rowKey, printedName, relationPrinted) => ({ rowKey, printedName, relationPrinted, listedConditions: null, insuredSince: null, page: 1, blockIndex: Number(rowKey.slice(1)) });

async function startApp(database, backendServices, env) {
  const server = createApiServer({ database, env, backendServices });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', token } = {}) => {
    const response = await fetch(base + path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text };
  };
  return { call, stop: () => new Promise(resolve => server.close(resolve)) };
}

async function world(t, { env = ENV } = {}) {
  const fresh = await freshDatabase(t);
  const { handle, db } = fresh;
  const pool = handle.pool;
  const services = createBackendServices(db, { env, clock: () => NOW });
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  await insert(pool, 'consent_grants', { id: 'pi-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(pool, 'adult_users', { id: 'adult-a2' });
  await insert(pool, 'household_roles', { id: 'role-a2', household_id: a.household, adult_user_id: 'adult-a2', role: 'member' });
  await services.app.updateMember({ adultId: a.adult }, a.household, a.member, { displayName: 'Ravi Verma' });
  const token = async adultUserId => (await services.auth.issueSession({ adultUserId })).token;
  const tokens = { a: await token(a.adult), b: await token(b.adult), a2: await token('adult-a2') };
  // Holding 1: policy confirmed and read, so its next step is confirm_people. Holding 2: nothing confirmed, so its step is confirm_policy.
  const first = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  // One holding per upload, so the second holding needs its own synthetic document.
  await insert(pool, 'document_uploads', { id: 'document-a2', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent });
  const second = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: 'document-a2', kind: 'retail_health', policyId: a.policy });
  await insert(pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
  await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: first.id, policyProfileId: 'profile-a' });
  // Holding 2 gets its own confirmed profile and one person whose step answers are already stored, so the setup machine has nothing left to ask (ready).
  await insert(pool, 'policy_profiles', { id: 'profile-a2', household_id: a.household, case_id: a.case, document_id: 'document-a2', source_version: '1', uin: 'ABCHLIP12345V022021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
  await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: second.id, policyProfileId: 'profile-a2' });
  await pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [second.id]);
  await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto })
    .replaceRead({ householdId: a.household, holdingId: first.id, documentId: a.document, consentGrantId: a.consent, members: [reading('r1', 'Ravi Verma', 'self'), reading('r2', 'Asha Verma', 'spouse')] });
  await pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [first.id]);
  await pool.query("UPDATE holding_members SET state = 'confirmed', relation_to_owner = 'self' WHERE holding_id = $1 AND row_key = 'r1'", [first.id]);
  const repository = new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto });
  await repository.replaceRead({ householdId: a.household, holdingId: second.id, documentId: 'document-a2', consentGrantId: a.consent, members: [reading('r1', 'Kabir Verma', 'son')] });
  await pool.query("UPDATE holding_members SET state = 'confirmed', relation_to_owner = 'son', conditions_answered_at = now(), insurer_check_answered_at = now() WHERE holding_id = $1", [second.id]);
  const reconstruction = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  const own = (holdingId, factKey, status, value) => services.memoryFacts.insertFact({
    householdId: a.household, holdingId, factKey, tier: 'own_pdf', status, value, consentGrantId: reconstruction,
    provenance: { sourceDocumentId: a.document, sourcePageId: a.page }, blockIndex: 3,
  });
  await own(first.id, 'sum_insured', 'extracted_unverified', { value: { amountMinor: 50000000 }, alternatives: [] });
  await own(first.id, 'end_date', 'conflicting', { value: { iso: '2026-03-31' }, alternatives: [] });
  await services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: first.id, factKey: 'start_date', tier: 'user_declaration', status: 'user_confirmed',
    value: { value: { iso: '2025-04-01' }, alternatives: [] }, consentGrantId: 'pi-a', captureMethod: 'typed',
  });
  const app = await startApp(db, { ...services }, env);
  t.after(() => app.stop());
  const get = (householdId = a.household, tk = tokens.a) => app.call(`/api/v1/households/${householdId}/cover-profile`, { token: tk });
  return { ...fresh, pool, services, a, b, first, second, tokens, app, get };
}

test('cover profile returns the seven facts in order, resolved like the holdings headline, for every holding', opts, async t => {
  const w = await world(t);
  const res = await w.get();
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.version, 'cover-profile/v1');
  assert.equal(res.data.householdId, w.a.household);
  // The overview's own list order (created_at, id), not re-sorted.
  assert.deepEqual(res.data.holdings.map(item => item.holdingId), (await w.services.policyHoldings.list({ householdId: w.a.household, adultId: w.a.adult })).map(item => item.id));
  const one = res.data.holdings.find(item => item.holdingId === w.first.id);
  const two = res.data.holdings.find(item => item.holdingId === w.second.id);
  for (const item of res.data.holdings) {
    assert.deepEqual(item.facts.map(fact => fact.factKey), [...COVER_PROFILE_FACT_KEYS]);
    assert.equal(item.insurerSlug, insurerSlugFor(item.insurerName));
    for (const fact of item.facts) {
      assert.equal(fact.addable, CATALOGUE_V1.some(entry => entry.slot.factKey === fact.factKey), fact.factKey);
    }
  }
  assert.deepEqual(res.data.holdings.flatMap(item => item.facts).filter(fact => fact.addable).map(fact => fact.factKey), ['purchase_channel', 'purchase_channel']);
  const byKey = (item, key) => item.facts.find(fact => fact.factKey === key);
  assert.equal(one.setupStep, 'confirm_people');
  assert.equal(two.setupStep, 'ready');
  assert.equal(byKey(one, 'sum_insured').status, 'extracted_unverified');
  assert.equal(byKey(one, 'sum_insured').sourceTier, 'own_pdf');
  assert.deepEqual(byKey(one, 'sum_insured').value, { amountMinor: 50000000 });
  assert.deepEqual(byKey(one, 'start_date').value, { iso: '2025-04-01' });
  assert.equal(byKey(one, 'sum_insured').page.pageId, w.a.page);
  assert.equal(byKey(one, 'end_date').status, 'conflicting');
  assert.equal(byKey(one, 'end_date').value, null);
  assert.equal(byKey(one, 'start_date').sourceTier, 'user_declaration');
  assert.equal(byKey(one, 'start_date').page, null);
  assert.deepEqual(byKey(one, 'premium_total'), { factKey: 'premium_total', status: 'unknown', value: null, sourceTier: null, page: null, addable: false });
  for (const fact of two.facts) assert.equal(fact.status, 'unknown');
  assert.deepEqual(one.people.map(person => person.displayName), ['Ravi Verma'], 'Asha is still proposed, Kabir belongs to the other holding');
});

test('cover profile people are the confirmed rows of that holding, equal to peopleFor, and empty for the other holding', opts, async t => {
  const w = await world(t);
  const res = await w.get();
  const principal = { adultId: w.a.adult };
  const one = res.data.holdings.find(item => item.holdingId === w.first.id);
  const two = res.data.holdings.find(item => item.holdingId === w.second.id);
  assert.deepEqual(one.people, await w.services.holdingSetup.peopleFor({ holding: w.first, principal }));
  assert.deepEqual(two.people, await w.services.holdingSetup.peopleFor({ holding: w.second, principal }));
  assert.deepEqual(two.people.map(person => person.displayName), ['Kabir Verma'], 'only this holding\'s confirmed rows');
  assert.deepEqual(one.people.map(person => person.displayName), ['Ravi Verma']);
});

test('a household with no holdings returns an empty list', opts, async t => {
  const w = await world(t);
  const res = await w.get(w.b.household, w.tokens.b);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.data, { version: 'cover-profile/v1', householdId: w.b.household, holdings: [] });
});

test('only the owner reads it: non-owner, other household and missing household all get the same 404', opts, async t => {
  const w = await world(t);
  const bodies = [await w.get(w.a.household, w.tokens.a2), await w.get(w.a.household, w.tokens.b), await w.get('household-missing', w.tokens.a)];
  for (const res of bodies) assert.equal(res.status, 404, res.text);
  assert.equal(new Set(bodies.map(res => res.text)).size, 1);
  assert.equal(bodies[0].data.error?.code ?? bodies[0].data.code, 'HOLDING_NOT_FOUND');
  assert.equal((await w.get(w.a.household, w.tokens.a)).status, 200);
  // Another method is not served by this route: the same answer as the household-memory route gives for the same method.
  const post = await w.app.call(`/api/v1/households/${w.a.household}/cover-profile`, { method: 'POST', token: w.tokens.a });
  const memoryPost = await w.app.call(`/api/v1/households/${w.a.household}/cover-memory`, { method: 'POST', token: w.tokens.a });
  assert.deepEqual([post.status, post.data.error?.code], [404, 'ROUTE_NOT_FOUND']);
  assert.deepEqual([post.status, post.data.error?.code], [memoryPost.status, memoryPost.data.error?.code]);
});

test('the flag off answers 503 HOLDINGS_DISABLED', opts, async t => {
  const w = await world(t, { env: { KNOWVIA_BOOTSTRAP_TOKEN: ENV.KNOWVIA_BOOTSTRAP_TOKEN } });
  const res = await w.get();
  assert.equal(res.status, 503, res.text);
  assert.equal(res.data.error?.code ?? res.data.code, 'HOLDINGS_DISABLED');
});

test('reading the cover profile writes nothing, queues no job and makes no provider call', opts, async t => {
  const w = await world(t);
  const tables = ['policy_holdings', 'household_memory_facts', 'job_queue', 'provider_calls', 'holding_members', 'member_declarations', 'consent_grants', 'policy_profiles'];
  const counts = async () => Object.fromEntries(await Promise.all(tables.map(async table => [table, Number((await w.pool.query(`SELECT count(*) AS c FROM ${table}`)).rows[0].c)])));
  const before = await counts();
  const updatedBefore = (await w.pool.query('SELECT id, updated_at FROM policy_holdings ORDER BY id')).rows;
  assert.equal((await w.get()).status, 200);
  assert.equal((await w.get()).status, 200);
  assert.deepEqual(await counts(), before);
  assert.deepEqual((await w.pool.query('SELECT id, updated_at FROM policy_holdings ORDER BY id')).rows, updatedBefore);
});
