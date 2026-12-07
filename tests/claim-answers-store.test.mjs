import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { eraseMemoryForConsentGrant, eraseMemoryForDocuments, eraseMemoryForHousehold } from '../src/backend/repositories/memory-erasure.js';
import { resolvedConfirmedFacts } from '../src/backend/services/memory-service.js';
import { SETUP_CONSENT_REQUEST } from '../src/contracts/holding-setup.js';
import { CLAIM_CATALOGUE_VERSION } from '../src/features/question-planner/index.js';
import { CLAIM_INPUT_FACT_KEYS } from '../src/contracts/policy-facts.js';

// Stored claim answers (#501 T2), proved on PostgreSQL: sealing, household versus per-holding rows, no member link, the readers that
// must not see them, and every erasure path. Synthetic data only. Needs PostgreSQL (REQUIRE_POSTGRES=1 in CI).

const opts = postgresTestOptions();
const scope = SETUP_CONSENT_REQUEST.scopes[0];

async function world(t) {
  // The holdings service is built on first use of `services`, so the flag is set before that.
  const previous = process.env.HOLDINGS_ENABLED;
  process.env.HOLDINGS_ENABLED = 'true';
  t.after(() => { if (previous === undefined) delete process.env.HOLDINGS_ENABLED; else process.env.HOLDINGS_ENABLED = previous; });
  const fresh = await freshDatabase(t);
  const { handle, services, db } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.grant = 'pi-a';
  await insert(handle.pool, 'consent_grants', { id: a.grant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-pi-a', consent_grant_id: a.grant, resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: null });
  a.holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'group_health', policyId: a.policy });
  const tap = (questionId, optionIds) => services.claimQuestions.answer({ holding: a.holding, adultId: a.adult, body: { questionId, optionIds, catalogueVersion: CLAIM_CATALOGUE_VERSION } });
  const claimRows = () => db.many(`SELECT * FROM household_memory_facts WHERE household_id = ? AND scope_key = 'claim' ORDER BY fact_key`, [a.household]);
  const count = async (where = '1=1', params = []) => Number((await db.one(`SELECT count(*) AS c FROM household_memory_facts WHERE ${where}`, params)).c);
  return { ...fresh, a, tap, claimRows, count };
}

// (i)
test('claim answers are sealed: value_enc is an enc2 envelope and the picked option never appears in clear', opts, async t => {
  const { a, tap, claimRows } = await world(t);
  await tap('claim.cash_comfort', ['inr_200000']);
  await tap('claim.group.room_limit', ['yes']);
  await tap('claim.group.room_cap_band', ['inr_5000']);
  const rows = await claimRows();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.match(row.value_enc, /^enc2[.]/);
    assert.equal(JSON.stringify(row).includes('inr_200000'), false, 'no clear option id in the raw row');
    assert.equal(JSON.stringify(row).includes('inr_5000'), false);
    assert.deepEqual([row.source_tier, row.status, row.capture_method, row.declared_by_adult_id], ['user_declaration', 'user_confirmed', 'box_confirm', a.adult]);
  }
});

// (j)
test('a household answer has no holding id and member scope household; a per-cover answer carries the holding', opts, async t => {
  const { a, tap, claimRows } = await world(t);
  await tap('claim.priority', ['money']);
  await tap('claim.group.copay', ['no']);
  const byKey = Object.fromEntries((await claimRows()).map(row => [row.fact_key, row]));
  assert.equal(byKey.claim_priority.holding_id, null);
  assert.equal(byKey.claim_priority.member_scope, 'household');
  assert.equal(byKey.claim_copay_applies.holding_id, a.holding.id);
  assert.equal(byKey.claim_copay_applies.member_scope, 'policy');
});

// (k)
test('no claim row has a subject member', opts, async t => {
  const { tap, count } = await world(t);
  for (const [question, option] of [['claim.priority', 'hassle'], ['claim.cash_comfort', 'inr_50000'], ['claim.group.copay', 'yes'], ['claim.group.copay_band', 'pct_20'], ['claim.used_this_year', 'no'], ['claim.group.exit', 'months_12']]) {
    await tap(question, [option]);
  }
  assert.equal(await count(`scope_key = 'claim'`), 6);
  assert.equal(await count(`scope_key = 'claim' AND subject_member_id IS NOT NULL`), 0);
});

// (l)
test('claim rows never reach the fact readers, and a scope-empty fact still does', opts, async t => {
  const { a, tap, services } = await world(t);
  await tap('claim.group.copay', ['yes']);
  await tap('claim.group.copay_band', ['pct_20']);
  await tap('claim.cash_comfort', ['inr_100000']);
  await tap('claim.used_this_year', ['no']);
  // A real fact at scope '' on the same holding, written as a user declaration.
  const grant = a.grant;
  await services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: a.holding.id, factKey: 'sum_insured', scopeKey: '', tier: 'user_declaration', status: 'user_confirmed',
    value: { amountMinor: 50000000 }, consentGrantId: grant, captureMethod: 'box_confirm',
  });

  const facts = await services.holdings.facts({ holding: a.holding });
  const claimKeys = new Set(CLAIM_INPUT_FACT_KEYS);
  assert.equal(facts.facts.some(fact => claimKeys.has(fact.factKey)), false, 'facts()');
  assert.ok(facts.facts.some(fact => fact.factKey === 'sum_insured'), 'a scope-empty sum_insured still shows');
  assert.equal(facts.unknownKeys.some(key => claimKeys.has(key)), false, 'unknownKeys holds no claim_* key');
  assert.ok(facts.unknownKeys.includes('ncb_on_claim'), 'a product-term key is still listed as unknown');
  assert.equal(facts.unknownKeys.includes('sum_insured'), false);

  const profile = await services.holdings.coverProfileInputs({ householdId: a.household, holdings: [a.holding], factKeys: ['sum_insured', 'claim_copay_applies', 'claim_cash_comfort'] });
  const inputs = profile.get(a.holding.id).facts;
  assert.equal(inputs.find(fact => fact.factKey === 'sum_insured').status, 'user_confirmed');
  for (const key of ['claim_copay_applies', 'claim_cash_comfort']) assert.equal(inputs.find(fact => fact.factKey === key).status, 'unknown', key);

  const memory = await services.holdingPipelineRepository.currentMemory({ householdId: a.household, holdingId: a.holding.id });
  assert.ok(memory.some(row => row.factKey === 'claim_copay_applies'), 'the rows exist in storage');
  const resolved = resolvedConfirmedFacts(memory, { includeUnverified: true });
  assert.equal(resolved.some(fact => claimKeys.has(fact.factKey)), false, 'resolvedConfirmedFacts');
  assert.ok(resolved.some(fact => fact.factKey === 'sum_insured'));
});

// (m)
test('revoking the profile_intake grant erases per-holding and household claim rows', opts, async t => {
  const { a, db, tap, count } = await world(t);
  await tap('claim.group.copay', ['no']);
  await tap('claim.cash_comfort', ['inr_0']);
  assert.equal(await count(`scope_key = 'claim'`), 2);
  await db.transaction(() => eraseMemoryForConsentGrant(db, { householdId: a.household, consentGrantId: a.grant }));
  assert.equal(await count(`household_id = ?`, [a.household]), 0);
});

test('household erasure deletes per-holding and household claim rows', opts, async t => {
  const { a, db, tap, count } = await world(t);
  await tap('claim.group.copay', ['no']);
  await tap('claim.priority', ['future']);
  await db.transaction(() => eraseMemoryForHousehold(db, { householdId: a.household }));
  assert.equal(await count(`household_id = ?`, [a.household]), 0);
});

test('document erasure deletes the per-holding claim rows and keeps the household rows', opts, async t => {
  const { a, db, tap, claimRows } = await world(t);
  await tap('claim.group.copay', ['no']);
  await tap('claim.priority', ['future']);
  await tap('claim.cash_comfort', ['inr_500000']);
  await db.transaction(() => eraseMemoryForDocuments(db, { householdId: a.household, documentIds: [a.document] }));
  const left = await claimRows();
  assert.deepEqual(left.map(row => row.fact_key).sort(), ['claim_cash_comfort', 'claim_priority']);
  assert.ok(left.every(row => row.holding_id === null));
});

// (n)
test('a cover kind answer sets kind_source to owner; govt primary needs a government scheme', opts, async t => {
  const { a, db, tap, count } = await world(t);
  const before = await db.one('SELECT kind, kind_source, claim_primary FROM policy_holdings WHERE id = ?', [a.holding.id]);
  assert.notEqual(before.kind_source, 'owner');
  await tap('claim.cover_kind', ['govt_scheme']);
  const after = await db.one('SELECT kind, kind_source, claim_primary FROM policy_holdings WHERE id = ?', [a.holding.id]);
  assert.deepEqual([after.kind, after.kind_source, after.claim_primary], ['govt_scheme', 'owner', null]);
  await tap('claim.govt_primary', ['no']);
  assert.equal((await db.one('SELECT claim_primary FROM policy_holdings WHERE id = ?', [a.holding.id])).claim_primary, false);
  assert.equal(await count(), 0, 'holding answers are columns, not memory facts');
});

// Review round 1 (#532), D2 and D4.
test('(6) a revoked grant passed to setKind is 403 and the kind is unchanged', opts, async t => {
  const { a, db, services, handle } = await world(t);
  await insert(handle.pool, 'consent_grants', { id: 'pi-a-old', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await services.consents.revoke({ grantId: 'pi-a-old', revokedByAdultId: a.adult, reason: 'synthetic' });
  const call = grantId => services.policyHoldings.setKind({ householdId: a.household, adultId: a.adult, holdingId: a.holding.id, kind: 'govt_scheme', consentGrantId: grantId });
  for (const grantId of ['pi-a-old', undefined, 'consent-a', 'no-such-grant']) await assert.rejects(call(grantId), { code: 'CONSENT_REQUIRED', statusCode: 403 }, String(grantId));
  await assert.rejects(services.policyHoldings.setPrimary({ householdId: a.household, adultId: a.adult, holdingId: a.holding.id, primary: false, consentGrantId: 'pi-a-old' }), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  const row = await db.one('SELECT kind, kind_source, claim_primary FROM policy_holdings WHERE id = ?', [a.holding.id]);
  assert.deepEqual([row.kind, row.kind_source !== 'owner', row.claim_primary], ['group_health', true, null]);
});

// #555 review (R21b): pi-a-old above has no setup scope, so since R21 D2 it is refused for the scope too. This grant has the exact setup
// scope (no recipient), so only revoked_at can refuse it.
test('(6b) a revoked grant with the exact setup scope is 403 for setKind and for a cover kind answer; the kind is unchanged', opts, async t => {
  const { a, db, services, handle, tap } = await world(t);
  await insert(handle.pool, 'consent_grants', { id: 'pi-a-scoped', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-pi-a-scoped', consent_grant_id: 'pi-a-scoped', resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: null });
  await services.consents.revoke({ grantId: 'pi-a-scoped', revokedByAdultId: a.adult, reason: 'synthetic' });
  assert.notEqual((await db.one('SELECT revoked_at FROM consent_grants WHERE id = ?', ['pi-a-scoped'])).revoked_at, null);
  await assert.rejects(services.policyHoldings.setKind({ householdId: a.household, adultId: a.adult, holdingId: a.holding.id, kind: 'govt_scheme', consentGrantId: 'pi-a-scoped' }), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  // The answer path looks up the adult's current setup grant; with the world's own exact grant revoked too, none is left.
  await services.consents.revoke({ grantId: a.grant, revokedByAdultId: a.adult, reason: 'synthetic' });
  await assert.rejects(tap('claim.cover_kind', ['govt_scheme']), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  const row = await db.one('SELECT kind, kind_source FROM policy_holdings WHERE id = ?', [a.holding.id]);
  assert.deepEqual([row.kind, row.kind_source !== 'owner'], ['group_health', true]);
});

test('(7) revoking the profile_intake grant through the consent path erases the claim rows and resets an owner-set kind', opts, async t => {
  const { a, db, services, tap, count } = await world(t);
  await tap('claim.cover_kind', ['govt_scheme']);
  await tap('claim.govt_primary', ['yes']);
  await tap('claim.priority', ['money']);
  await tap('claim.used_this_year', ['no']);
  const before = await db.one('SELECT kind, kind_source, claim_primary FROM policy_holdings WHERE id = ?', [a.holding.id]);
  assert.deepEqual([before.kind, before.kind_source, before.claim_primary], ['govt_scheme', 'owner', true]);
  assert.equal(await count(`scope_key = 'claim'`), 2);
  await services.consents.revoke({ grantId: a.grant, revokedByAdultId: a.adult, reason: 'synthetic' });
  assert.equal(await count(`scope_key = 'claim'`), 0);
  const after = await db.one('SELECT kind, kind_source, claim_primary FROM policy_holdings WHERE id = ?', [a.holding.id]);
  assert.deepEqual([after.kind, after.kind_source, after.claim_primary], ['retail_health', 'default', null]);
});
