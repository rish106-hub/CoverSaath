import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { assertConstraintRejects, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { migrationDirectory } from './support/postgres.mjs';
import { createBackendServices } from '../src/backend/services/backend-services.js';
import { SETUP_CONSENT_REQUEST } from '../src/contracts/holding-setup.js';

// Cover kind of a holding (migration 085, #501 T1): the government scheme kind, where the kind came from, and the govt-only claim
// primary flag. Proves the CHECKs and the unique index, the owner writes (setKind, setPrimary) with their audit events, ownership
// isolation, the seed from the upload's case tag, an idempotent migration and backfill, and erasure with the document.
// Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const migrationSql = readFileSync(join(migrationDirectory(), '085_holding_claim_kind.sql'), 'utf8');
const SETUP_SCOPE = SETUP_CONSENT_REQUEST.scopes[0];
const code = expected => error => { assert.equal(error.code, expected, `${error.code}: ${error.message}`); return true; };

async function world(t) {
  const fresh = await freshDatabase(t);
  const { handle, services } = fresh;
  const pool = handle.pool;
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  // A second document and a third holding in household a, for the one-primary-per-household proofs.
  await insert(pool, 'document_uploads', { id: 'document-a2', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent });
  // The owner writes setKind and setPrimary need the household's profile_intake grant (D2 of the #532 review).
  for (const w of [a, b]) {
    w.grant = `pi-${w.household.split('-')[1]}`;
    await insert(pool, 'consent_grants', { id: w.grant, household_id: w.household, subject_adult_id: w.adult, purpose: 'profile_intake' });
    // R21 D2: the write needs the exact setup scope (no recipient), as the intake taps do.
    await insert(pool, 'consent_scopes', { id: `scope-${w.grant}`, consent_grant_id: w.grant, resource_type: SETUP_SCOPE.resourceType, action: SETUP_SCOPE.action, data_category: SETUP_SCOPE.dataCategory, recipient: null });
    w.holding = (await services.policyHoldings.create({ householdId: w.household, adultId: w.adult, documentId: w.document, kind: 'retail_health', policyId: w.policy })).id;
  }
  const second = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: 'document-a2', kind: 'retail_health' });
  const row = async id => (await pool.query('SELECT kind, kind_source, claim_primary FROM policy_holdings WHERE id = $1', [id])).rows[0];
  return { ...fresh, services, pool, a, b, second: second.id, row };
}

test('(a) govt_scheme is accepted as a kind and govt is rejected', opts, async t => {
  const { services, pool, a, row } = await world(t);
  const held = await services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, kind: 'govt_scheme' });
  assert.equal(held.kind, 'govt_scheme');
  assert.equal((await row(a.holding)).kind, 'govt_scheme');
  await assertConstraintRejects(pool.query(`UPDATE policy_holdings SET kind = 'govt' WHERE id = $1`, [a.holding]), CHECK_VIOLATION);
  await assert.rejects(services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, kind: 'govt' }), code('INVALID_REQUEST'));
});

test('(b) claim_primary true on a group_health row fails the CHECK; false and NULL pass', opts, async t => {
  const { services, pool, a } = await world(t);
  await services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, kind: 'group_health' });
  await assertConstraintRejects(pool.query('UPDATE policy_holdings SET claim_primary = true WHERE id = $1', [a.holding]), CHECK_VIOLATION);
  await pool.query('UPDATE policy_holdings SET claim_primary = false WHERE id = $1', [a.holding]);
  await pool.query('UPDATE policy_holdings SET claim_primary = NULL WHERE id = $1', [a.holding]);
});

test('(c) a second TRUE in one household fails the unique index; a TRUE in another household passes', opts, async t => {
  const { services, pool, a, b, second } = await world(t);
  for (const [w, id] of [[a, a.holding], [a, second], [b, b.holding]]) {
    await services.policyHoldings.setKind({ householdId: w.household, consentGrantId: w.grant, adultId: w.adult, holdingId: id, kind: 'govt_scheme' });
  }
  await pool.query('UPDATE policy_holdings SET claim_primary = true WHERE id = $1', [a.holding]);
  await assertConstraintRejects(pool.query('UPDATE policy_holdings SET claim_primary = true WHERE id = $1', [second]), UNIQUE_VIOLATION);
  await pool.query('UPDATE policy_holdings SET claim_primary = true WHERE id = $1', [b.holding]);
});

test('(d) setPrimary(true) clears the previous TRUE of the household and writes an audit event', opts, async t => {
  const { services, pool, a, second, row } = await world(t);
  for (const id of [a.holding, second]) await services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: id, kind: 'govt_scheme' });
  await services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, primary: true });
  assert.equal((await row(a.holding)).claim_primary, true);
  const moved = await services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: second, primary: true });
  assert.equal(moved.claimPrimary, true);
  assert.equal((await row(a.holding)).claim_primary, false);
  assert.equal((await row(second)).claim_primary, true);
  const events = (await pool.query(`SELECT action FROM audit_events WHERE resource_id = $1 AND action IN ('holding.primary_set', 'holding.kind_set')`, [second])).rows.map(r => r.action);
  assert.deepEqual([...events].sort(), ['holding.kind_set', 'holding.primary_set']);
});

test('(e) setKind away from govt_scheme nulls the primary; setKind to govt_scheme keeps it', opts, async t => {
  const { services, a, row } = await world(t);
  const call = kind => services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, kind });
  await call('govt_scheme');
  await services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, primary: true });
  const kept = await call('govt_scheme');
  assert.equal(kept.claimPrimary, true);
  assert.equal((await row(a.holding)).kind_source, 'owner');
  const cleared = await call('group_health');
  assert.equal(cleared.claimPrimary, null);
  assert.equal((await row(a.holding)).claim_primary, null);
});

test('(f) setPrimary on a retail row gives 400 HOLDING_INPUT_INVALID', opts, async t => {
  const { services, a } = await world(t);
  await assert.rejects(services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, primary: true }),
    error => { assert.equal(error.code, 'HOLDING_INPUT_INVALID'); assert.equal(error.statusCode, 400); return true; });
});

test('(g) a non-owner and a foreign household both get 404, for setKind and setPrimary', opts, async t => {
  const { services, a, b } = await world(t);
  const notFound = error => { assert.equal(error.statusCode, 404); return true; };
  // Adult b has no access to household a.
  await assert.rejects(services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: b.adult, holdingId: a.holding, kind: 'govt_scheme' }), notFound);
  await assert.rejects(services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: b.adult, holdingId: a.holding, primary: false }), notFound);
  // Adult a with a holding of household b: same 404 as a missing holding.
  await assert.rejects(services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: b.holding, kind: 'govt_scheme' }), code('HOLDING_NOT_FOUND'));
  await assert.rejects(services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: b.holding, primary: false }), code('HOLDING_NOT_FOUND'));
});

test('(g2) a viewer of the same household cannot write: 404 HOUSEHOLD_NOT_FOUND, as household-repository requireAccess answers', opts, async t => {
  const { services, pool, a } = await world(t);
  await insert(pool, 'adult_users', { id: 'adult-viewer' });
  await insert(pool, 'household_roles', { id: 'role-viewer', household_id: a.household, adult_user_id: 'adult-viewer', role: 'viewer' });
  await assert.rejects(services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: 'adult-viewer', holdingId: a.holding, kind: 'govt_scheme' }), code('HOUSEHOLD_NOT_FOUND'));
  await assert.rejects(services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: 'adult-viewer', holdingId: a.holding, primary: false }), code('HOUSEHOLD_NOT_FOUND'));
});

test('(l) setKind and setPrimary with a null adult throw INVALID_REQUEST', opts, async t => {
  const { services, a } = await world(t);
  await assert.rejects(services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: null, holdingId: a.holding, kind: 'govt_scheme' }), code('INVALID_REQUEST'));
  await assert.rejects(services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: null, holdingId: a.holding, primary: false }), code('INVALID_REQUEST'));
});

test('(h) seed: a group_health case tag gives group_health/upload_tag; personal_health keeps retail with upload_tag; an untagged upload gives retail_health/default', opts, async t => {
  const fresh = await freshDatabase(t);
  const services = createBackendServices(fresh.db, { env: { HOLDINGS_ENABLED: 'true' } });
  const pool = fresh.handle.pool;
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  const c = await seedWorld(pool, 'c');
  await pool.query(`UPDATE service_cases SET policy_type = 'group_health' WHERE id = $1`, [a.case]);
  await pool.query(`UPDATE service_cases SET policy_type = 'personal_health' WHERE id = $1`, [b.case]);
  const seeded = async w => {
    await services.ensureHolding({ householdId: w.household, documentId: w.document, documentKind: 'policy_schedule' });
    return (await pool.query('SELECT kind, kind_source FROM policy_holdings WHERE document_id = $1', [w.document])).rows[0];
  };
  assert.deepEqual(await seeded(a), { kind: 'group_health', kind_source: 'upload_tag' });
  assert.deepEqual(await seeded(b), { kind: 'retail_health', kind_source: 'upload_tag' });
  assert.deepEqual(await seeded(c), { kind: 'retail_health', kind_source: 'default' });
});

test('(i) running the migration twice changes nothing', opts, async t => {
  const { pool, a, row } = await world(t);
  const catalog = async () => (await pool.query(`SELECT con.conname, pg_get_constraintdef(con.oid) AS def FROM pg_constraint con WHERE con.conrelid = 'public.policy_holdings'::regclass ORDER BY con.conname`)).rows;
  const before = { constraints: await catalog(), holding: await row(a.holding) };
  await pool.query(migrationSql);
  await pool.query(migrationSql);
  assert.deepEqual({ constraints: await catalog(), holding: await row(a.holding) }, before);
  assert.equal(before.constraints.filter(c => /retail_health/.test(c.def)).length, 1, 'exactly one kind CHECK');
});

test('(j) the backfill touches only rows still at kind_source default', opts, async t => {
  const { services, pool, a, b, second, row } = await world(t);
  await pool.query(`UPDATE service_cases SET policy_type = 'group_health' WHERE id IN ($1, $2)`, [a.case, b.case]);
  // a.holding: owner-set retail stays retail. second: default, same case as a.holding. b.holding: default.
  await services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, kind: 'retail_health' });
  await pool.query(migrationSql);
  assert.deepEqual(await row(a.holding), { kind: 'retail_health', kind_source: 'owner', claim_primary: null });
  assert.deepEqual(await row(second), { kind: 'group_health', kind_source: 'upload_tag', claim_primary: null });
  assert.deepEqual(await row(b.holding), { kind: 'group_health', kind_source: 'upload_tag', claim_primary: null });
});

test('(k) document erasure still deletes the holding row', opts, async t => {
  const { pool, a } = await world(t);
  await pool.query(`UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = $1`, [a.document]);
  assert.equal((await pool.query('SELECT 1 FROM policy_holdings WHERE id = $1', [a.holding])).rowCount, 0);
});

// R21 (#501): owner-only role and the exact setup-scope grant on setKind and setPrimary.
test('R21 D1: a write-role member of the same household gets 403 HOUSEHOLD_WRITE_FORBIDDEN on setKind and setPrimary; the owner still writes', opts, async t => {
  const { services, pool, a, row } = await world(t);
  await insert(pool, 'adult_users', { id: 'adult-member' });
  await insert(pool, 'household_roles', { id: 'role-member', household_id: a.household, adult_user_id: 'adult-member', role: 'member' });
  // The member holds an exact setup grant of their own, so only the role can refuse the write.
  await insert(pool, 'consent_grants', { id: 'pi-member', household_id: a.household, subject_adult_id: 'adult-member', purpose: 'profile_intake' });
  await insert(pool, 'consent_scopes', { id: 'scope-pi-member', consent_grant_id: 'pi-member', resource_type: SETUP_SCOPE.resourceType, action: SETUP_SCOPE.action, data_category: SETUP_SCOPE.dataCategory, recipient: null });
  await assert.rejects(services.policyHoldings.setKind({ householdId: a.household, consentGrantId: 'pi-member', adultId: 'adult-member', holdingId: a.holding, kind: 'govt_scheme' }), code('HOUSEHOLD_WRITE_FORBIDDEN'));
  await assert.rejects(services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: 'pi-member', adultId: 'adult-member', holdingId: a.holding, primary: true }), code('HOUSEHOLD_WRITE_FORBIDDEN'));
  assert.deepEqual(await row(a.holding), { kind: 'retail_health', kind_source: 'default', claim_primary: null }, 'nothing written');
  await services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, kind: 'govt_scheme' });
  await services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, primary: true });
  assert.deepEqual(await row(a.holding), { kind: 'govt_scheme', kind_source: 'owner', claim_primary: true });
});

test('R21 D2: a grant without the setup scope, or one whose scope names a recipient, gets 403 CONSENT_REQUIRED; the exact setup grant writes', opts, async t => {
  const { services, pool, a, row } = await world(t);
  await insert(pool, 'consent_grants', { id: 'pi-noscope', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(pool, 'consent_grants', { id: 'pi-recipient', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  // A profile scope may only name an active household viewer as recipient (trigger consent_scopes_profile_viewer_fn), so the recipient is one.
  await insert(pool, 'adult_users', { id: 'adult-viewer' });
  await insert(pool, 'household_roles', { id: 'role-viewer', household_id: a.household, adult_user_id: 'adult-viewer', role: 'viewer', status: 'active' });
  await insert(pool, 'consent_scopes', { id: 'scope-pi-recipient', consent_grant_id: 'pi-recipient', resource_type: SETUP_SCOPE.resourceType, action: SETUP_SCOPE.action, data_category: SETUP_SCOPE.dataCategory, recipient: 'adult-viewer' });
  for (const grant of ['pi-noscope', 'pi-recipient']) {
    await assert.rejects(services.policyHoldings.setKind({ householdId: a.household, consentGrantId: grant, adultId: a.adult, holdingId: a.holding, kind: 'govt_scheme' }), code('CONSENT_REQUIRED'), grant);
  }
  await services.policyHoldings.setKind({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, kind: 'govt_scheme' });
  for (const grant of ['pi-noscope', 'pi-recipient']) {
    await assert.rejects(services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: grant, adultId: a.adult, holdingId: a.holding, primary: true }), code('CONSENT_REQUIRED'), grant);
  }
  assert.deepEqual(await row(a.holding), { kind: 'govt_scheme', kind_source: 'owner', claim_primary: null }, 'only the exact grant wrote');
  await services.policyHoldings.setPrimary({ householdId: a.household, consentGrantId: a.grant, adultId: a.adult, holdingId: a.holding, primary: true });
  assert.equal((await row(a.holding)).claim_primary, true);
});
