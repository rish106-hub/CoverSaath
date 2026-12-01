import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { createApiServer } from '../src/server/server.js';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { QUESTION_CATALOGUE_VERSION } from '../src/features/question-planner/index.js';
import { SETUP_CONSENT_REQUEST } from '../src/contracts/holding-setup.js';

// RM2.5 D6 (P4): POST /holdings/{id}/intake-answers with an optional consentGrantId. Absent: the acting adult's own setup-scope grant
// is used; none is 403 CONSENT_REQUIRED and nothing is written. Present: today's behaviour. Synthetic data only. Needs PostgreSQL.

const opts = postgresTestOptions();
const BOOT = 'coversaath-test-bootstrap-token-0026';
const scope = SETUP_CONSENT_REQUEST.scopes[0];

async function world(t) {
  const fresh = await freshDatabase(t);
  const { handle, services } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  // a.setupGrant: exact setup scope. a.profileGrant: profile_intake purpose but another scope (health_profile).
  await insert(handle.pool, 'consent_grants', { id: 'pi-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: 'pi-a-other', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-pi-a-other', consent_grant_id: 'pi-a-other', resource_type: 'profile_field', action: 'collect', data_category: 'health_profile', recipient: null });
  await insert(handle.pool, 'consent_grants', { id: 'pi-b', household_id: b.household, subject_adult_id: b.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-pi-b', consent_grant_id: 'pi-b', resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: null });
  a.token = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  a.holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const server = createApiServer({ database: fresh.db, env: { KNOWVIA_BOOTSTRAP_TOKEN: BOOT, HOLDINGS_ENABLED: 'true' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = async body => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/holdings/${a.holding.id}/intake-answers`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${a.token}` }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, data: JSON.parse(text), text };
  };
  const rows = async () => (await handle.pool.query('SELECT consent_grant_id FROM household_memory_facts')).rows;
  // A second adult of household A holds the exact setup-scope grant; the first adult holds none.
  await insert(handle.pool, 'adult_users', { id: 'adult-a2' });
  await insert(handle.pool, 'household_roles', { id: 'role-a2', household_id: a.household, adult_user_id: 'adult-a2', role: 'member' });
  const addOtherAdultGrant = async () => {
    await insert(handle.pool, 'consent_grants', { id: 'pi-a2', household_id: a.household, subject_adult_id: 'adult-a2', purpose: 'profile_intake' });
    await insert(handle.pool, 'consent_scopes', { id: 'scope-pi-a2', consent_grant_id: 'pi-a2', resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: null });
  };
  const addSetupGrant = () => insert(handle.pool, 'consent_scopes', { id: 'scope-pi-a', consent_grant_id: 'pi-a', resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: null });
  return { ...fresh, a, post, rows, addSetupGrant, addOtherAdultGrant };
}

// purchase.channel is a household-level question: no member needed.
const body = (extra = {}) => ({ questionId: 'purchase.channel', optionIds: ['online'], catalogueVersion: QUESTION_CATALOGUE_VERSION, ...extra });

test('absent consentGrantId uses the adult\'s own setup-scope grant', opts, async t => {
  const w = await world(t);
  await w.addSetupGrant();
  const res = await w.post(body());
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.stored, true);
  assert.deepEqual(await w.rows(), [{ consent_grant_id: 'pi-a' }]);
});

test('absent consentGrantId with only a health_profile-scoped grant is 403 and writes nothing', opts, async t => {
  const w = await world(t);
  const res = await w.post(body());
  assert.equal(res.status, 403, res.text);
  assert.equal(res.data.error.code, 'CONSENT_REQUIRED');
  assert.equal((await w.rows()).length, 0);
});

test('absent consentGrantId with only another adult\'s grant is 403', opts, async t => {
  const w = await world(t);
  const res = await w.post(body());
  assert.equal(res.status, 403, res.text);
  assert.equal((await w.rows()).length, 0);
  // pi-b is household B's setup-scope grant: naming it is refused as before, and never used when absent.
  const named = await w.post(body({ consentGrantId: 'pi-b' }));
  assert.equal(named.status, 403, named.text);
  assert.equal((await w.rows()).length, 0);
});

test('an explicit valid consentGrantId keeps today\'s response and stored row', opts, async t => {
  const w = await world(t);
  await w.addSetupGrant();
  const res = await w.post(body({ consentGrantId: 'pi-a' }));
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.data.stored, res.data.questionId], [true, 'purchase.channel']);
  assert.deepEqual(await w.rows(), [{ consent_grant_id: 'pi-a' }]);
});

test('an empty, numeric or over-long consentGrantId is still 400', opts, async t => {
  const w = await world(t);
  await w.addSetupGrant();
  for (const bad of ['', 5, 'x'.repeat(101), null]) {
    const res = await w.post(body({ consentGrantId: bad }));
    assert.equal(res.status, 400, `${String(bad).slice(0, 5)}: ${res.text}`);
    assert.equal(res.data.error.code, 'INTAKE_REQUEST_INVALID');
  }
  assert.equal((await w.rows()).length, 0);
});

test('a second adult of the household holding the setup grant does not cover the acting adult: 403 and no row', opts, async t => {
  const w = await world(t);
  await w.addOtherAdultGrant();
  const res = await w.post(body());
  assert.equal(res.status, 403, res.text);
  assert.equal(res.data.error.code, 'CONSENT_REQUIRED');
  assert.equal((await w.rows()).length, 0);
});

test('an answer that writes nothing ("not sure") needs no grant and returns stored false', opts, async t => {
  const w = await world(t);
  const res = await w.post(body({ optionIds: ['not_sure'] }));
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.stored, false);
  assert.equal((await w.rows()).length, 0);
});
