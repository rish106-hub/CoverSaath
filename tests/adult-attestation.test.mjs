// B21: adult attestation recorded in notice_acceptances, and enforced before a consent grant only when
// ADULT_ATTESTATION_REQUIRED is exactly "true". Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, bootstrapToken } from './support/household-api-harness.mjs';
import { createBackendServices } from '../src/backend/services/index.js';

const opts = postgresTestOptions();
const ATTEST = { kind: 'adult_attestation', version: 'adult-v1', surface: 'signup' };

// A household with one owner adult and no case, so household erasure can prune the adult row.
async function soleAdultHousehold(app, name) {
  const identity = await app.call('/api/v1/households', { method: 'POST', token: bootstrapToken, body: { displayName: `${name} household`, owner: { displayName: `${name} Owner Synthetic` } } });
  assert.equal(identity.status, 201);
  return { token: identity.data.session.token, householdId: identity.data.household.id, adultId: identity.data.owner.id };
}

const attest = (app, who, body = ATTEST) => app.call('/api/v1/notice-acceptances', { method: 'POST', token: who.token, body });
const grantConsent = (app, who, overrides = {}) => app.call('/api/v1/consents', { method: 'POST', token: who.token, body: {
  householdId: who.householdId, subjectAdultId: who.adultId, purpose: 'document_processing',
  scopes: [{ resourceType: 'document', action: 'collect', dataCategory: 'insurance_document' }], ...overrides } });
const attestationRows = (app, adultId) => app.database.many("SELECT notice_version, surface, withdrawn_at FROM notice_acceptances WHERE adult_user_id = ? AND notice_kind = 'adult_attestation'", [adultId]);
const grantCount = async (app, householdId) => Number((await app.database.one('SELECT count(*) AS n FROM consent_grants WHERE household_id = ?', [householdId])).n);

test('T1 POST records the attestation once and a repeat is idempotent', opts, async t => {
  const app = await startApp(t);
  const who = await soleAdultHousehold(app, 'T1');
  const first = await attest(app, who);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual(first.data, { kind: 'adult_attestation', version: 'adult-v1', accepted: true });
  const repeat = await attest(app, who, { ...ATTEST, surface: 'settings' });
  assert.equal(repeat.status, 200);
  const rows = await attestationRows(app, who.adultId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].surface, 'signup', 'the first acceptance is kept');
  assert.equal((await app.call('/api/v1/notice-acceptances', { method: 'POST', body: ATTEST })).status, 401);
});

test('T2 GET reflects the recorded attestation', opts, async t => {
  const app = await startApp(t);
  const who = await soleAdultHousehold(app, 'T2');
  const before = await app.call('/api/v1/notice-acceptances?kind=adult_attestation', { token: who.token });
  assert.equal(before.status, 200);
  assert.deepEqual(before.data, { kind: 'adult_attestation', accepted: false, version: null });
  await attest(app, who);
  const after = await app.call('/api/v1/notice-acceptances?kind=adult_attestation', { token: who.token });
  assert.deepEqual(after.data, { kind: 'adult_attestation', accepted: true, version: 'adult-v1' });
  assert.equal((await app.call('/api/v1/notice-acceptances?kind=privacy', { token: who.token })).status, 400);
  assert.equal((await app.call('/api/v1/notice-acceptances', { token: who.token })).status, 400);
});

test('T3 flag off: a consent grant without attestation is unchanged (201)', opts, async t => {
  for (const env of [{}, { ADULT_ATTESTATION_REQUIRED: 'false' }, { ADULT_ATTESTATION_REQUIRED: 'TRUE' }, { ADULT_ATTESTATION_REQUIRED: '1' }]) {
    const app = await startApp(t, { env });
    const who = await soleAdultHousehold(app, 'T3');
    const grant = await grantConsent(app, who);
    assert.equal(grant.status, 201, `${JSON.stringify(env)} ${JSON.stringify(grant.data)}`);
  }
});

test('T4 flag true: no attestation is refused with no grant row; with attestation it is granted', opts, async t => {
  const app = await startApp(t, { env: { ADULT_ATTESTATION_REQUIRED: 'true' } });
  const who = await soleAdultHousehold(app, 'T4');
  const refused = await grantConsent(app, who);
  assert.equal(refused.status, 403);
  assert.equal(refused.data.error.code, 'ADULT_ATTESTATION_REQUIRED');
  assert.equal(await grantCount(app, who.householdId), 0);
  // The idempotent path is gated too.
  const keyed = await app.call('/api/v1/consents', { method: 'POST', token: who.token, headers: { 'Idempotency-Key': 'attest-key-0001' }, body: {
    householdId: who.householdId, subjectAdultId: who.adultId, purpose: 'document_processing', scopes: [{ resourceType: 'document', action: 'collect', dataCategory: 'insurance_document' }] } });
  assert.equal(keyed.status, 403);
  assert.equal(await grantCount(app, who.householdId), 0);
  assert.equal((await attest(app, who)).status, 200);
  const granted = await grantConsent(app, who);
  assert.equal(granted.status, 201, JSON.stringify(granted.data));
  assert.equal(await grantCount(app, who.householdId), 1);
});

test('T5 another adult attestation does not count', opts, async t => {
  const app = await startApp(t, { env: { ADULT_ATTESTATION_REQUIRED: 'true' } });
  const a = await soleAdultHousehold(app, 'T5a');
  const b = await soleAdultHousehold(app, 'T5b');
  await attest(app, a);
  assert.equal((await grantConsent(app, b)).status, 403);
  assert.equal((await grantConsent(app, a)).status, 201);
  const reading = await app.call('/api/v1/notice-acceptances?kind=adult_attestation', { token: b.token });
  assert.equal(reading.data.accepted, false);
});

test('T6 any kind, version or surface outside the pinned set is 400', opts, async t => {
  const app = await startApp(t);
  const who = await soleAdultHousehold(app, 'T6');
  const bad = [
    { ...ATTEST, kind: 'privacy' }, { ...ATTEST, kind: 'children_data' }, { ...ATTEST, kind: undefined },
    { ...ATTEST, version: 'bad version' }, { ...ATTEST, version: 'x'.repeat(41) }, { ...ATTEST, version: undefined },
    { ...ATTEST, surface: 'family' }, { ...ATTEST, surface: undefined }, { ...ATTEST, adultId: 'someone-else' },
    { ...ATTEST, version: 'adult-v2' }, { ...ATTEST, version: 'adult-v0' }, { ...ATTEST, version: 'ADULT-V1' }, { ...ATTEST, version: ' adult-v1' },
  ];
  for (const body of bad) {
    const response = await attest(app, who, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.data.error.code, 'INVALID_REQUEST');
  }
  assert.equal((await attestationRows(app, who.adultId)).length, 0);
  for (const surface of ['signup', 'onboarding', 'settings']) {
    assert.equal((await attest(app, who, { ...ATTEST, version: 'adult-v1', surface })).status, 200);
  }
});

test('T7 household erasure removes the sole adult attestation row', opts, async t => {
  const app = await startApp(t);
  const who = await soleAdultHousehold(app, 'T7');
  await attest(app, who);
  assert.equal((await attestationRows(app, who.adultId)).length, 1);
  const erased = await app.call(`/api/v1/households/${who.householdId}/erasure`, { method: 'POST', token: who.token, body: { confirm: who.householdId } });
  assert.equal(erased.status, 200, JSON.stringify(erased.data));
  // STOP-ON per plan: the adult row must be pruned so the cascade removes the attestation.
  assert.equal(Number((await app.database.one('SELECT count(*) AS n FROM adult_users WHERE id = ?', [who.adultId])).n), 0);
  assert.equal((await attestationRows(app, who.adultId)).length, 0);
});

test('T8 voice_intake consent accepts the gnani and browser_speech recipients', opts, async t => {
  const app = await startApp(t);
  const who = await soleAdultHousehold(app, 'T8');
  for (const recipient of ['gnani', 'browser_speech']) {
    const grant = await grantConsent(app, who, { purpose: 'voice_intake', grantedToActor: recipient,
      scopes: [{ resourceType: 'household', resourceId: null, action: 'share', dataCategory: 'voice_audio', recipient }] });
    assert.equal(grant.status, 201, `${recipient} ${JSON.stringify(grant.data)}`);
  }
});

test('T7b an adult who belongs to another household keeps the attestation after one household is erased', opts, async t => {
  const app = await startApp(t);
  const a = await soleAdultHousehold(app, 'T7b-a');
  const b = await soleAdultHousehold(app, 'T7b-b');
  await attest(app, a);
  await createBackendServices(app.database).households.addRole({ householdId: b.householdId, adultUserId: a.adultId, role: 'viewer' });
  const erased = await app.call(`/api/v1/households/${a.householdId}/erasure`, { method: 'POST', token: a.token, body: { confirm: a.householdId } });
  assert.equal(erased.status, 200, JSON.stringify(erased.data));
  assert.equal((await attestationRows(app, a.adultId)).length, 1);
  assert.equal(Number((await app.database.one('SELECT count(*) AS n FROM adult_users WHERE id = ?', [a.adultId])).n), 1);
});

test('T9 an older attestation version row does not count', opts, async t => {
  const app = await startApp(t, { env: { ADULT_ATTESTATION_REQUIRED: 'true' } });
  const who = await soleAdultHousehold(app, 'T9');
  await app.database.run(
    "INSERT INTO notice_acceptances (id, adult_user_id, notice_kind, notice_version, accepted_at, surface) VALUES (?, ?, 'adult_attestation', 'adult-v0', ?, 'signup')",
    [randomUUID(), who.adultId, new Date().toISOString()],
  );
  const before = await app.call('/api/v1/notice-acceptances?kind=adult_attestation', { token: who.token });
  assert.equal(before.data.accepted, false);
  assert.equal(before.data.version, null);
  const refused = await grantConsent(app, who);
  assert.equal(refused.status, 403);
  assert.equal(refused.data.error.code, 'ADULT_ATTESTATION_REQUIRED');
  assert.equal((await attest(app, who)).status, 200);
  const after = await app.call('/api/v1/notice-acceptances?kind=adult_attestation', { token: who.token });
  assert.equal(after.data.accepted, true);
  assert.equal(after.data.version, 'adult-v1');
  assert.equal((await grantConsent(app, who)).status, 201);
});
