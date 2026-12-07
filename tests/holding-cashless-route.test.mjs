import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { handleHoldingClaimRoute } from '../src/server/routes/holding-claim-routes.js';
import { KNOWN_ROUTE_SEGMENTS, knownRouteTemplate } from '../src/server/http/event-context.js';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { createLogger } from '../src/shared/logging/index.js';
import { SETUP_CONSENT_REQUEST } from '../src/contracts/holding-setup.js';

// Cashless-here answer route (#501 T2): POST /api/v1/holdings/{id}/cashless-answers.
// Unit rows test route gates, body shape validation and route-word logging without PostgreSQL; integration rows exercise the full
// HTTP server on PostgreSQL for owner 200, foreign/non-owner 404, missing consent 403, sealed storage (enc2.), log hygiene and
// consent-revocation erasure. Synthetic data only.

const opts = postgresTestOptions();
const SCOPE = SETUP_CONSENT_REQUEST.scopes[0];
const ENV = {
  HOLDINGS_ENABLED: 'true',
  KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0501',
  RATE_LIMIT_BACKEND: 'memory',
};
const HOSPITAL = { networkHospitalId: 'hosp-42', name: 'Synthetic Mercy Hospital' };

function sink() {
  const chunks = [];
  return {
    write: chunk => { chunks.push(String(chunk)); },
    text: () => chunks.join(''),
  };
}

// Unit harness around handleHoldingClaimRoute so method/gate/body-validation rows run without PostgreSQL.
function routeHarness({ enabled = true, householdOf = 'household-1', roles = [{ role: 'owner' }], principal = { adultId: 'adult-1' }, result = { stored: true, count: 1 } } = {}) {
  const calls = [];
  const holding = { id: 'holding-1', householdId: householdOf ?? 'household-1' };
  const services = {
    holdings: { enabled: () => enabled },
    holdingPipelineRepository: { householdOfHolding: async () => householdOf, getHolding: async () => holding },
    households: { listActiveRoles: async () => roles },
    claimInputs: {
      recordCashlessHere: async args => {
        calls.push(args);
        if (typeof result === 'function') return result(args);
        return result;
      },
    },
  };
  const request = (method, path, body) => handleHoldingClaimRoute({
    req: body === undefined
      ? { method, headers: {} }
      : Object.assign(Readable.from([JSON.stringify(body)]), { method, headers: { 'content-type': 'application/json' } }),
    url: new URL(`http://x${path}`),
    principal,
    services,
  });
  return { calls, request };
}

test('cashless-answers route word is registered for structured logs', () => {
  assert.equal(KNOWN_ROUTE_SEGMENTS.has('cashless-answers'), true);
  assert.equal(
    knownRouteTemplate('/api/v1/holdings/holding-1234567890123456/cashless-answers'),
    '/api/v1/holdings/:id/cashless-answers',
  );
});

test('cashless-answers: non-POST methods are not handled; HOLDINGS off returns 503', async () => {
  const w = routeHarness();
  assert.equal(await w.request('GET', '/api/v1/holdings/holding-1/cashless-answers'), null);
  assert.equal(await w.request('PUT', '/api/v1/holdings/holding-1/cashless-answers', { hospital: HOSPITAL, cashless: true }), null);

  const off = routeHarness({ enabled: false });
  await assert.rejects(
    off.request('POST', '/api/v1/holdings/holding-1/cashless-answers', { hospital: HOSPITAL, cashless: true }),
    { code: 'HOLDINGS_DISABLED', statusCode: 503 },
  );
  assert.equal(off.calls.length, 0);
});

test('cashless-answers: foreign holding, missing holding, non-owner and bad id return 404', async () => {
  for (const options of [{ householdOf: null }, { roles: [{ role: 'member' }] }, { roles: [{ role: 'viewer' }] }, { roles: [] }]) {
    const w = routeHarness(options);
    await assert.rejects(
      w.request('POST', '/api/v1/holdings/holding-1/cashless-answers', { hospital: HOSPITAL, cashless: true }),
      { code: 'HOLDING_NOT_FOUND', statusCode: 404 },
    );
    assert.equal(w.calls.length, 0);
  }
  await assert.rejects(
    routeHarness().request('POST', '/api/v1/holdings/bad%20id/cashless-answers', { hospital: HOSPITAL, cashless: true }),
    { code: 'HOLDING_NOT_FOUND', statusCode: 404 },
  );
});

test('cashless-answers: bad body shape returns 400 QUESTION_ANSWER_INVALID before calling service', async () => {
  const badBodies = [
    {},
    { cashless: true },
    { hospital: null, cashless: true },
    { hospital: [], cashless: true },
    { hospital: 'Synthetic Mercy Hospital', cashless: true },
    { hospital: { networkHospitalId: 'hosp-42', name: 'Synthetic Mercy', city: 'Testville' }, cashless: true },
    { hospital: { id: 'hosp-42' }, cashless: true },
    { hospital: { networkHospitalId: 42 }, cashless: true },
    { hospital: { name: 99 }, cashless: true },
    { hospital: {}, cashless: true },
    { hospital: { name: '' }, cashless: true },
    { hospital: { name: '   \t\n  ' }, cashless: true },
    { hospital: { name: 'a'.repeat(81) }, cashless: true },
    { hospital: { name: `  ${'a'.repeat(81)}  ` }, cashless: true },
    { hospital: { networkHospitalId: '' }, cashless: true },
    { hospital: { networkHospitalId: '   ' }, cashless: true },
    { hospital: { networkHospitalId: 'bad id/1' }, cashless: true },
    { hospital: { networkHospitalId: 'bad id/1', name: 'Synthetic Mercy' }, cashless: true },
    { hospital: { networkHospitalId: 'h'.repeat(101) }, cashless: true },
    { hospital: HOSPITAL, cashless: 'yes' },
    { hospital: HOSPITAL, cashless: 1 },
    { hospital: HOSPITAL },
    { hospital: HOSPITAL, cashless: true, consentGrantId: 'pi-a' },
    { hospital: HOSPITAL, cashless: true, extra: 1 },
  ];
  for (const body of badBodies) {
    const w = routeHarness();
    await assert.rejects(
      w.request('POST', '/api/v1/holdings/holding-1/cashless-answers', body),
      { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 },
      JSON.stringify(body),
    );
    assert.equal(w.calls.length, 0);
  }
});

test('cashless-answers: valid body always forwards holding householdId and accepts boundary name/id lengths', async () => {
  const bearer = routeHarness({ householdOf: 'household-owned', principal: { adultId: 'adult-1', householdId: null } });
  const r1 = await bearer.request('POST', '/api/v1/holdings/holding-1/cashless-answers', { hospital: { name: 'Synthetic Mercy' }, cashless: false });
  assert.deepEqual(r1, { status: 200, body: { stored: true, count: 1 } });
  assert.deepEqual(bearer.calls, [{
    householdId: 'household-owned',
    adultId: 'adult-1',
    holdingId: 'holding-1',
    hospital: { name: 'Synthetic Mercy' },
    cashless: false,
  }]);

  // Even when principal carries a different householdId, recordCashlessHere receives the owned holding's householdId.
  const otherPrincipalHh = routeHarness({
    householdOf: 'household-owned',
    principal: { adultId: 'adult-1', householdId: 'household-other' },
    result: { stored: true, count: 2 },
  });
  const r2 = await otherPrincipalHh.request('POST', '/api/v1/holdings/holding-1/cashless-answers', { hospital: HOSPITAL, cashless: true });
  assert.deepEqual(r2, { status: 200, body: { stored: true, count: 2 } });
  assert.equal(otherPrincipalHh.calls[0].householdId, 'household-owned');

  // Boundary: 80-character trimmed name passes (81-character rejected in bad-body test above).
  const maxName = 'a'.repeat(80);
  const wName = routeHarness();
  const r3 = await wName.request('POST', '/api/v1/holdings/holding-1/cashless-answers', { hospital: { name: `  ${maxName}  ` }, cashless: true });
  assert.equal(r3.status, 200);
  assert.deepEqual(wName.calls[0].hospital, { name: maxName });

  // Boundary: valid networkHospitalId matching ID pattern (including 100 chars) passes.
  const goodId = `hosp_42.a:1-${'z'.repeat(88)}`;
  assert.equal(goodId.length, 100);
  const wId = routeHarness();
  const r4 = await wId.request('POST', '/api/v1/holdings/holding-1/cashless-answers', { hospital: { networkHospitalId: goodId }, cashless: false });
  assert.equal(r4.status, 200);
  assert.deepEqual(wId.calls[0].hospital, { networkHospitalId: goodId });
});

// Full HTTP + PostgreSQL world for end-to-end auth, ownership, consent, sealing, logging and revocation proofs.
async function pgWorld(t, { grant = true, env = ENV } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  await insert(handle.pool, 'adult_users', { id: 'adult-member' });
  await insert(handle.pool, 'household_roles', { id: 'role-member-a', household_id: a.household, adult_user_id: 'adult-member', role: 'member' });

  a.grant = 'pi-a';
  if (grant) {
    await insert(handle.pool, 'consent_grants', { id: a.grant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
    await insert(handle.pool, 'consent_scopes', {
      id: 'scope-pi-a', consent_grant_id: a.grant,
      resource_type: SCOPE.resourceType, action: SCOPE.action, data_category: SCOPE.dataCategory, recipient: null,
    });
  }

  const services = createBackendServices(db, { env });
  const holdingA = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'group_health', policyId: a.policy });
  const holdingB = await services.policyHoldings.create({ householdId: b.household, adultId: b.adult, documentId: b.document, kind: 'group_health', policyId: b.policy });

  const tokens = {};
  for (const [key, adult] of [['owner', a.adult], ['member', 'adult-member'], ['other', b.adult]]) {
    tokens[key] = (await services.auth.issueSession({ adultUserId: adult })).token;
  }

  const logSink = sink();
  const server = createApiServer({ database: db, env, backendServices: services, logger: createLogger({ destination: logSink }) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const post = async (holdingId, body, who = 'owner') => {
    const response = await fetch(`${base}/api/v1/holdings/${holdingId}/cashless-answers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text };
  };
  const cashlessRows = () => db.many(`SELECT * FROM household_memory_facts WHERE household_id = ? AND fact_key = 'claim_cashless_here'`, [a.household]);
  const revoke = () => services.consents.revoke({ grantId: a.grant, revokedByAdultId: a.adult, reason: 'synthetic' });
  return { ...fresh, a, b, services, holdingA, holdingB, post, cashlessRows, revoke, logSink };
}

test('PG HTTP: owner 200 stores sealed row, logs leak neither hospital name nor value, consent revoke erases it', opts, async t => {
  const { holdingA, post, cashlessRows, revoke, logSink } = await pgWorld(t);
  const first = await post(holdingA.id, { hospital: HOSPITAL, cashless: true });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.data, { stored: true, count: 1 });

  const second = await post(holdingA.id, { hospital: { name: 'Unique Pine Clinic' }, cashless: false });
  assert.equal(second.status, 200, second.text);
  assert.deepEqual(second.data, { stored: true, count: 2 });

  const rows = await cashlessRows();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.match(row.value_enc, /^enc2\./);
    const raw = JSON.stringify(row).toLowerCase();
    for (const secret of ['synthetic mercy', 'unique pine', 'hosp-42', 'nh:', 'name:']) {
      assert.equal(raw.includes(secret), false, secret);
    }
  }

  // Wait one tick for response finish logger, then confirm no hospital name or ref reached any log line.
  await new Promise(resolve => setTimeout(resolve, 25));
  const logs = logSink.text().toLowerCase();
  for (const secret of ['synthetic mercy', 'unique pine', 'hosp-42', 'nh:', 'name:']) {
    assert.equal(logs.includes(secret), false, `log leaked ${secret}`);
  }

  // Revoking the profile_intake grant through the consent service erases the stored cashless rows.
  await revoke();
  assert.equal((await cashlessRows()).length, 0);
});

test('PG HTTP: another household holding and non-owner adult both return 404; bad body returns 400', opts, async t => {
  const { holdingA, holdingB, post, cashlessRows } = await pgWorld(t);
  const foreign = await post(holdingB.id, { hospital: HOSPITAL, cashless: true }, 'owner');
  assert.equal(foreign.status, 404);

  const member = await post(holdingA.id, { hospital: HOSPITAL, cashless: true }, 'member');
  assert.equal(member.status, 404);

  const badShape = await post(holdingA.id, { hospital: { name: 'X', extra: 'Y' }, cashless: true }, 'owner');
  assert.equal(badShape.status, 400);

  const emptyHospital = await post(holdingA.id, { hospital: {}, cashless: true }, 'owner');
  assert.equal(emptyHospital.status, 400);

  assert.equal((await cashlessRows()).length, 0);
});

test('PG HTTP: missing profile_intake grant returns 403 and writes nothing', opts, async t => {
  const { holdingA, post, cashlessRows } = await pgWorld(t, { grant: false });
  const res = await post(holdingA.id, { hospital: HOSPITAL, cashless: true }, 'owner');
  assert.equal(res.status, 403);
  assert.equal((await cashlessRows()).length, 0);
});

test('PG HTTP: HOLDINGS_ENABLED off returns 503 and writes nothing', opts, async t => {
  const { holdingA, post, cashlessRows } = await pgWorld(t, { env: { ...ENV, HOLDINGS_ENABLED: 'false' } });
  const res = await post(holdingA.id, { hospital: HOSPITAL, cashless: true }, 'owner');
  assert.equal(res.status, 503);
  assert.equal((await cashlessRows()).length, 0);
});
