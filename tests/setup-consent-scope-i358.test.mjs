import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { startApp, scenario, fixture } from './support/read-back-harness.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { HoldingProductRepository } from '../src/backend/repositories/holding-product-repository.js';
import { findCollectionGrant, findScopedGrant, requireCollectionGrant, requireScopedGrant } from '../src/backend/repositories/holdings-common.js';
import { REGISTRY_CACHE_KEY, cardUinFor } from '../src/backend/services/holding-product-service.js';
import { signatureFor } from '../src/backend/services/reference-data-port.js';
import { SETUP_CONSENT_REQUEST } from '../src/contracts/holding-setup.js';

// I358: setup consent matches the exact scope the consent card asks for (profile_field / collect / health_or_policy_content / no
// recipient), the grant lookup runs in SQL, the confirmed policy stores the card UIN, and provider-call scope rules stay unchanged.
// Real routes and services on a synthetic family. Mode: HOLDINGS_ENABLED on, session read from the bearer token; the policy step is a
// stub of the confirm-product path (no registry, no provider, no model). Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).
const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', SETUP_OTHER_CONDITIONS_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0358' };
const NOW = new Date('2026-12-01T00:00:00Z');
const SETUP_SCOPE = SETUP_CONSENT_REQUEST.scopes[0];

const reading = (rowKey, printedName, relationPrinted, extra = {}) => ({
  rowKey, printedName, relationPrinted, listedConditions: null, insuredSince: null, page: 1, blockIndex: Number(rowKey.slice(1)), ...extra,
});
const SCHEDULE = [reading('r1', 'Ravi Verma', 'self'), reading('r2', 'Asha Verma', 'spouse')];
const RELATIONS = { 'Ravi Verma': 'self', 'Asha Verma': 'spouse' };

async function world(t) {
  const fresh = await freshDatabase(t);
  const { handle, db } = fresh;
  const pool = handle.pool;
  const services = createBackendServices(db, { env: ENV, clock: () => NOW });
  const a = await seedWorld(pool, 'a');
  await insert(pool, 'adult_users', { id: 'adult-a2' });
  await insert(pool, 'household_roles', { id: 'role-a2', household_id: a.household, adult_user_id: 'adult-a2', role: 'member' });
  await services.app.updateMember({ adultId: a.adult }, a.household, a.member, { displayName: 'Ravi Verma' });
  const token = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto })
    .replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent, members: SCHEDULE });
  await pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [holding.id]);
  const holdingProducts = {
    enabled: () => true,
    async candidates() { return { holdingId: holding.id, profileVersion: 0, candidates: [{ candidateId: 'cand-1', insurerName: 'Synthetic Insurer', productName: 'Synthetic Plan', uin: 'SYNTHUIN1', insurerSlug: 'synthetic-insurer', rank: 1 }] }; },
    async confirmProduct() {
      await insert(pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
      await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: holding.id, policyProfileId: 'profile-a' });
      return { replay: false };
    },
  };
  const server = createApiServer({ database: db, env: ENV, backendServices: { ...services, holdingProducts } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text };
  };
  const get = () => call(`/api/v1/holdings/${holding.id}/setup`);
  const post = body => call(`/api/v1/holdings/${holding.id}/setup/answers`, { method: 'POST', body });
  const count = async table => Number((await pool.query(`SELECT count(*) AS c FROM ${table}`)).rows[0].c);
  const writes = async () => [await count("holding_members WHERE state = 'confirmed'"), await count('household_members'), await count('member_declarations'), await count('household_memory_facts')];
  const grant = (subjectAdultId = a.adult) => services.consents.grant({ householdId: a.household, subjectAdultId, purpose: 'profile_intake', scopes: [{ ...SETUP_SCOPE }] });
  const policyBody = view => ({ step: 'confirm_policy', answers: { choice: 'confirm', candidateId: view.items[0].candidateId }, inputKind: 'tap', ifMatch: view.revision });
  const peopleBody = view => ({ step: 'confirm_people', answers: { members: view.items.map(item => ({ rowId: item.rowId, action: 'confirm', relationToOwner: RELATIONS[item.displayName] })) }, inputKind: 'tap', ifMatch: view.revision });
  const declaredBody = view => ({ step: 'declared_conditions', answers: { members: view.items.map(item => ({ rowId: item.rowId, keptListed: item.listed.map(listed => listed.conditionId), added: [item.displayName === 'Asha Verma' ? 'hypertension' : 'none'] })) }, inputKind: 'tap', ifMatch: view.revision });
  const otherBody = view => ({ step: 'other_conditions', answers: { choice: 'save', members: view.items.map(item => ({ rowId: item.rowId, conditions: item.displayName === 'Asha Verma' ? ['diabetes'] : [] })) }, inputKind: 'tap', ifMatch: view.revision });
  return { ...fresh, pool, services, a, grant, get, post, count, writes, policyBody, peopleBody, declaredBody, otherBody };
}

// A scope row is immutable once written, so a wrong scope is the setup grant's row replaced by one of these (null: no row at all).
const WRONG_SCOPES = {
  'data category health_profile': { dataCategory: 'health_profile' },
  'action other than collect': { action: 'read' },
  'resource type other than profile_field': { resourceType: 'document' },
  'non-null recipient': { recipient: 'adult-a2' },
  'no scope row': null,
};

async function replaceScope(w, grantId, change) {
  await w.pool.query('DELETE FROM consent_scopes WHERE consent_grant_id = $1', [grantId]);
  if (change === null) return;
  const scope = { ...SETUP_SCOPE, ...change };
  await insert(w.pool, 'consent_scopes', { id: `scope-${grantId}`, consent_grant_id: grantId, resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: scope.recipient });
}

for (const [label, change] of Object.entries(WRONG_SCOPES)) {
  test(`1: a profile_intake grant with ${label} does not count; every write step answers 403 CONSENT_REQUIRED and writes nothing`, opts, async t => {
    const w = await world(t);
    const wrong = await w.grant();
    await replaceScope(w, wrong.id, change);
    const policy = (await w.get()).data;
    assert.equal(policy.consent.needed, true);
    assert.deepEqual(policy.consent.grantRequest, SETUP_CONSENT_REQUEST);
    const people = (await w.post(w.policyBody(policy))).data;
    assert.equal(people.consent.needed, true);
    assert.deepEqual(people.consent.grantRequest, SETUP_CONSENT_REQUEST);
    const before = await w.writes();
    const refused = await w.post(w.peopleBody(people));
    assert.deepEqual([refused.status, refused.data.error.code], [403, 'CONSENT_REQUIRED']);
    assert.deepEqual(await w.writes(), before);

    // The declared and other steps are reached with a correct grant, which is then replaced by the wrong one: same refusal, no write.
    const right = await w.grant();
    const declared = (await w.post(w.peopleBody(people))).data;
    assert.equal(declared.step, 'declared_conditions');
    await w.pool.query('UPDATE consent_grants SET revoked_at = $2 WHERE id = $1', [right.id, '2026-12-01T00:00:01.000Z']);
    const afterPeople = await w.writes();
    const declaredRefused = await w.post(w.declaredBody(declared));
    assert.deepEqual([declaredRefused.status, declaredRefused.data.error.code], [403, 'CONSENT_REQUIRED']);
    assert.deepEqual(await w.writes(), afterPeople);

    const again = await w.grant();
    const other = (await w.post(w.declaredBody(declared))).data;
    assert.equal(other.step, 'other_conditions');
    await w.pool.query('UPDATE consent_grants SET revoked_at = $2 WHERE id = $1', [again.id, '2026-12-01T00:00:02.000Z']);
    const afterDeclared = await w.writes();
    const otherRefused = await w.post(w.otherBody(other));
    assert.deepEqual([otherRefused.status, otherRefused.data.error.code], [403, 'CONSENT_REQUIRED']);
    assert.deepEqual(await w.writes(), afterDeclared);
  });
}

test('1: with a grant carrying exactly the setup scope the same writes succeed', opts, async t => {
  const w = await world(t);
  await w.grant();
  const policy = (await w.get()).data;
  assert.equal(policy.consent.needed, false);
  const people = (await w.post(w.policyBody(policy))).data;
  const declared = (await w.post(w.peopleBody(people))).data;
  const other = (await w.post(w.declaredBody(declared))).data;
  assert.equal(other.step, 'other_conditions');
  const ready = await w.post(w.otherBody(other));
  assert.equal(ready.status, 200, ready.text);
  assert.ok((await w.count('member_declarations')) >= 2);
});

test('2: a matching grant older than 60 newer grants of another purpose is found; foreign, revoked and expired grants are never used', opts, async t => {
  const w = await world(t);
  const matching = await w.grant();
  for (let index = 0; index < 60; index += 1) {
    await insert(w.pool, 'consent_grants', { id: `newer-${index}`, household_id: w.a.household, subject_adult_id: w.a.adult, purpose: 'document_processing', granted_at: '2027-01-01T00:00:00.000Z' });
  }
  const policy = (await w.get()).data;
  assert.equal(policy.consent.needed, false);
  const people = (await w.post(w.policyBody(policy))).data;
  assert.equal((await w.post(w.peopleBody(people))).status, 200);

  // Foreign adult's grant, revoked grant, expired grant: each alone leaves the caller without consent.
  for (const [label, prepare] of [
    ['foreign', async () => { await w.pool.query('UPDATE consent_grants SET subject_adult_id = $2 WHERE id = $1', [matching.id, 'adult-a2']); }],
    ['revoked', async () => { await w.pool.query('UPDATE consent_grants SET subject_adult_id = $3, revoked_at = $2 WHERE id = $1', [matching.id, '2026-12-01T00:00:01.000Z', w.a.adult]); }],
    ['expired', async () => { await w.pool.query('UPDATE consent_grants SET revoked_at = NULL, expires_at = $2 WHERE id = $1', [matching.id, '2026-11-30T00:00:00.000Z']); }],
  ]) {
    await prepare();
    const view = (await w.get()).data;
    assert.equal(view.consent.needed, true, label);
  }
});

test('2: another adult\'s matching grant in the same household is never used for a write', opts, async t => {
  const w = await world(t);
  await w.grant('adult-a2');
  const policy = (await w.get()).data;
  assert.equal(policy.consent.needed, true);
  const people = (await w.post(w.policyBody(policy))).data;
  const before = await w.writes();
  const refused = await w.post(w.peopleBody(people));
  assert.deepEqual([refused.status, refused.data.error.code], [403, 'CONSENT_REQUIRED']);
  assert.deepEqual(await w.writes(), before);
});

test('3: provider-call lookups still never match a NULL recipient; collection lookups reject a non-null recipient', opts, async t => {
  const w = await world(t);
  const grant = await w.grant();
  const base = { householdId: w.a.household, purpose: 'profile_intake', subjectAdultId: w.a.adult, now: NOW.toISOString() };
  await assert.rejects(requireScopedGrant(w.db, { ...base, grantId: grant.id, scope: SETUP_SCOPE }), { code: 'CONSENT_REQUIRED' });
  assert.equal(await findScopedGrant(w.db, { ...base, scope: SETUP_SCOPE }), null);
  // The collection pair matches the same grant.
  await requireCollectionGrant(w.db, { ...base, grantId: grant.id, scope: SETUP_SCOPE });
  assert.equal(await findCollectionGrant(w.db, { ...base, scope: SETUP_SCOPE }), grant.id);
  for (const recipient of ['some-provider', '']) {
    const scope = { ...SETUP_SCOPE, recipient };
    await assert.rejects(requireCollectionGrant(w.db, { ...base, grantId: grant.id, scope }), { code: 'INVALID_REQUEST' });
    await assert.rejects(findCollectionGrant(w.db, { ...base, scope }), { code: 'INVALID_REQUEST' });
  }
});

// Check 4: confirmProduct stores the card UIN. Same harness as the RM2.1 card tests: HOLDINGS_ENABLED and REFERENCE_DATA_ENABLED on, a
// local reference stub, the registry snapshot seeded into the cache the app reads. No network, no provider.
function referenceStub(registry) {
  const productRow = p => ({ product_id: p.productId, insurer_id: p.insurerId, product_name: p.productName, line_of_business: 'health', uin_raw: p.uinRaw, verification_status: 'synthetic_test' });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/insurers') return send({ data: registry.insurers.map(i => ({ id: i.id, canonical_name: i.canonicalName, aliases: i.aliases })), next_cursor: null });
    if (url.pathname === '/v1/products') return send({ data: registry.products.map(productRow), next_cursor: null });
    const byId = /^\/v1\/products\/([^/]+)$/.exec(url.pathname);
    if (byId) { const p = registry.products.find(item => item.productId === byId[1]); return p ? send(productRow(p)) : send({ error: { code: 'not_found' } }, 404); }
    return send({ error: { code: 'not_found' } }, 404);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function confirmWorld(t, uinRaw) {
  const registry = { insurers: [{ id: 'ins-acme', canonicalName: 'Acme Health Insurance Company Limited', aliases: ['Acme Health'] }], products: [{ productId: 'prod-shield', insurerId: 'ins-acme', productName: 'Acme Health Shield Plus', uinRaw }] };
  const stub = await referenceStub(registry);
  t.after(() => new Promise(resolve => stub.server.close(resolve)));
  fixture.pages = [['ACME HEALTH INSURANCE COMPANY LIMITED', 'Shield Plus Policy Schedule'].map(text => ({ text, tag: 'paragraph' })), [{ text: 'Schedule of benefits', tag: 'paragraph' }]];
  const env = { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', REFERENCE_DATA_BASE_URL: `http://127.0.0.1:${stub.port}`, REFERENCE_DATA_API_KEY: 'test-key-not-real' };
  const app = await startApp(t, { env });
  const s = await scenario(app, { name: 'Card' });
  const holdingId = `hold-${randomUUID()}`;
  const at = new Date().toISOString();
  await app.database.run("DELETE FROM job_queue WHERE kind = 'holding.detect_insurer'");
  await app.database.run('DELETE FROM policy_holdings WHERE document_id = ?', [s.documentId]);
  await app.database.run('INSERT INTO policy_holdings (id, household_id, document_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [holdingId, s.householdId, s.documentId, 'retail_health', 'insurer_pending', at, at]);
  const services = createBackendServices(app.database, { env });
  await services.referenceCache.put({ key: REGISTRY_CACHE_KEY, body: registry, signature: signatureFor(registry), ttlMs: 60_000 });
  const confirm = () => app.call(`/api/v1/holdings/${holdingId}/confirm-product`, { method: 'POST', token: s.token, body: { candidateId: 'prod-shield', expectedVersion: 0 }, headers: { 'Idempotency-Key': `confirm-${randomUUID()}` } });
  return { app, s, holdingId, confirm, services };
}

test('4: confirmProduct stores exactly the card UIN for a registry UIN that matches the pattern', opts, async t => {
  for (const uinRaw of ['SYNTH-UIN-0001', 'syn.th/uin 0002', 'ABCHLIP12345V012021']) {
    const w = await confirmWorld(t, uinRaw);
    const confirmed = await w.confirm();
    assert.equal(confirmed.status, 200, confirmed.text);
    const holding = await new HoldingProductRepository(w.app.database).get(w.holdingId);
    const stored = await new HoldingProductRepository(w.app.database).profileUin({ householdId: w.s.householdId, policyProfileId: holding.policyProfileId });
    assert.equal(stored, cardUinFor(uinRaw), uinRaw);
    assert.match(stored, /^[A-Z0-9]{8,24}$/);
  }
});

test('4: a registry UIN outside the card pattern answers 404 HOLDING_PRODUCT_NOT_FOUND and writes no profile', opts, async t => {
  for (const uinRaw of ['SHORT-7C', 'A'.repeat(25), 'SYNTHÜIN0001', '---']) {
    const w = await confirmWorld(t, uinRaw);
    const refused = await w.confirm();
    assert.deepEqual([refused.status, refused.data.error.code], [404, 'HOLDING_PRODUCT_NOT_FOUND'], uinRaw);
    assert.equal(Number((await w.app.database.one('SELECT count(*) AS c FROM policy_profiles WHERE household_id = ?', [w.s.householdId])).c), 0, uinRaw);
  }
});
