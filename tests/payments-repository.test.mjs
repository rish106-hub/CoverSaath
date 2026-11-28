// Storage layer of the Razorpay payments feature (ADR 0042, migration 075): widened policy_slot_payments, payment_events,
// the repository methods, household erasure and the "no personal field" rule. Raw SQL proves the database
// constraints without the application. Synthetic ids only (order_TEST..., pay_TEST...). Needs PostgreSQL (TEST_DATABASE_URL).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { scratchMigrationDirectory } from './support/postgres.mjs';
import { insert, seedWorld, at, later } from './support/postgres-fixtures.mjs';
import { seedErasureWorld } from './support/erasure-world.mjs';
import { PolicySlotRepository, newOrderRowId } from '../src/backend/repositories/policy-slot-repository.js';
import { postgresMigrationDirectory } from '../src/backend/database/postgres/index.js';

const opts = postgresTestOptions();
const CHECK_VIOLATION = '23514';
const MIGRATION_075 = '075_payment_events.sql';
const sql075 = readFileSync(new URL(`../src/backend/database/postgres/migrations/${MIGRATION_075}`, import.meta.url), 'utf8');

const hex64 = character => character.repeat(64);
const order = (world, key, overrides = {}) => insert(world.pool, 'policy_slot_payments', {
  id: `slot-${key}`, household_id: world.ids.household, adult_id: world.ids.adult, order_id: `order_TEST${key}`, ...overrides,
});
const paidOrder = (world, key, overrides = {}) => order(world, key, {
  status: 'paid', payment_id: `pay_TEST${key}`, paid_at: later, ...overrides,
});
const eventSql = `INSERT INTO payment_events (id, provider_event_id, body_sha256, event_type, source, order_id, received_at)
  VALUES ($1, $2, $3, 'payment.captured', 'webhook', 'order_TESTx', $4)`;

async function world(t, key = 'a') {
  const fresh = await freshDatabase(t);
  const ids = await seedWorld(fresh.handle.pool, key);
  const pool = fresh.handle.pool;
  return { ...fresh, pool, ids, repository: new PolicySlotRepository(fresh.db, { clock: () => new Date(later) }) };
}

// The migration set as it was before 075 (a real 074 state), so the 067 rows really are 067-shaped.
async function worldBefore075(t) {
  const files = Object.fromEntries(readdirSync(postgresMigrationDirectory).filter(name => name.endsWith('.sql') && name !== MIGRATION_075)
    .map(name => [name, readFileSync(new URL(`../src/backend/database/postgres/migrations/${name}`, import.meta.url), 'utf8')]));
  const directory = scratchMigrationDirectory(t, files);
  const fresh = await freshDatabase(t, { directory });
  const pool = fresh.handle.pool;
  return { ...fresh, pool, ids: await seedWorld(pool, 'a') };
}

const legacyRow = (world, key, { paid = false, createdAt = at } = {}) => world.pool.query(
  `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, payment_id, amount_paise, currency, status, created_at, paid_at)
   VALUES ($1, $2, $3, 'razorpay', $4, $5, 19900, 'INR', $6, $7, $8)`,
  [`slot-${key}`, world.ids.household, world.ids.adult, `order_TEST${key}`, paid ? `pay_TEST${key}` : null, paid ? 'paid' : 'created', createdAt, paid ? later : null]);

test('migration 075: runs twice without error and 067 rows keep status paid with rank 1', opts, async t => {
  const w = await worldBefore075(t);
  await legacyRow(w, 'p', { paid: true });
  await w.pool.query(sql075);
  await w.pool.query(sql075);
  const row = (await w.pool.query("SELECT status, status_rank, plan_id, payment_id FROM policy_slot_payments WHERE id = 'slot-p'")).rows[0];
  assert.deepEqual({ ...row }, { status: 'paid', status_rank: 1, plan_id: 'policy_slot', payment_id: 'pay_TESTp' });
});

test('migration 075: status rank cannot decrease (trigger raises)', opts, async t => {
  const w = await world(t);
  await paidOrder(w, 'p');
  await assert.rejects(w.pool.query("UPDATE policy_slot_payments SET status = 'created' WHERE id = 'slot-p'"),
    error => error.code === CHECK_VIOLATION && /status rank cannot decrease/.test(error.message));
  // Writing the rank directly cannot lower it either: the trigger derives it from the status.
  await w.pool.query("UPDATE policy_slot_payments SET status_rank = 0 WHERE id = 'slot-p'");
  assert.equal((await w.pool.query("SELECT status_rank FROM policy_slot_payments WHERE id = 'slot-p'")).rows[0].status_rank, 1);
  // Moving forward is allowed.
  // A status outside created, attempted, failed and paid is refused (no refund states exist).
  await assert.rejects(w.pool.query("UPDATE policy_slot_payments SET status = 'refunded' WHERE id = 'slot-p'"), error => error.code === CHECK_VIOLATION);
});

test('migration 075: paid rank requires payment id and paid_at (check)', opts, async t => {
  const w = await world(t);
  await assert.rejects(order(w, 'a', { status: 'paid', payment_id: null, paid_at: null }), error => error.code === CHECK_VIOLATION);
  await assert.rejects(order(w, 'b', { status: 'paid', payment_id: 'pay_TESTb', paid_at: null }), error => error.code === CHECK_VIOLATION);
  await assert.rejects(order(w, 'c', { status: 'created', payment_id: 'pay_TESTc', paid_at: later }), error => error.code === CHECK_VIOLATION);
  await assert.rejects(order(w, 'd', { status: 'unknown' }), error => error.code === CHECK_VIOLATION);
  await paidOrder(w, 'ok');
});

test('migration 075: two pre-existing created rows for one household migrate; older is superseded, index builds', opts, async t => {
  const w = await worldBefore075(t);
  await legacyRow(w, 'old', { createdAt: '2026-10-16T09:00:00.000Z' });
  await legacyRow(w, 'new', { createdAt: '2026-10-16T10:00:00.000Z' });
  await w.pool.query(sql075);
  const rows = (await w.pool.query('SELECT id, superseded_at FROM policy_slot_payments ORDER BY id')).rows;
  assert.equal(rows.find(row => row.id === 'slot-old').superseded_at !== null, true);
  assert.equal(rows.find(row => row.id === 'slot-new').superseded_at, null);
  const index = (await w.pool.query("SELECT 1 FROM pg_indexes WHERE indexname = 'policy_slot_payments_one_open_order'")).rowCount;
  assert.equal(index, 1);
});

test('migration 075: second open order for the same household and plan is not inserted (ON CONFLICT); a superseded one does not block', opts, async t => {
  const w = await world(t);
  const base = { householdId: w.ids.household, adultId: w.ids.adult, planId: 'policy_slot', amountPaise: 19900, currency: 'INR' };
  const first = await w.repository.insertOrder({ ...base, orderId: 'order_TEST1' });
  assert.equal(first.inserted, true);
  const second = await w.repository.insertOrder({ ...base, orderId: 'order_TEST2' });
  assert.equal(second.inserted, false);
  assert.equal(second.order.orderId, 'order_TEST1');
  assert.equal(Number((await w.db.one('SELECT count(*) AS n FROM policy_slot_payments')).n), 1);
  assert.equal(await w.repository.supersede(w.ids.household, first.order.id), true);
  assert.equal(await w.repository.findOpenOrder(w.ids.household, 'policy_slot'), null);
  const third = await w.repository.insertOrder({ ...base, orderId: 'order_TEST3' });
  assert.equal(third.inserted, true);
  assert.equal(third.order.orderId, 'order_TEST3');
});

test('payment_events: duplicate provider_event_id is a no-op; duplicate body_sha256 under a new event id is a no-op', opts, async t => {
  const w = await world(t);
  const event = overrides => ({ providerEventId: 'evt_1', bodySha256: hex64('a'), eventType: 'payment.captured', source: 'webhook', orderId: 'order_TESTx', ...overrides });
  assert.equal(await w.repository.insertEvent(w.db, event()), 'inserted');
  assert.equal(await w.repository.insertEvent(w.db, event({ bodySha256: hex64('b') })), 'duplicate');
  assert.equal(await w.repository.insertEvent(w.db, event({ providerEventId: 'evt_2' })), 'duplicate');
  assert.equal(await w.repository.insertEvent(w.db, event({ providerEventId: 'checkout:pay_TESTx', bodySha256: null })), 'inserted');
  assert.equal(await w.repository.insertEvent(w.db, event({ providerEventId: 'checkout:pay_TESTx', bodySha256: null })), 'duplicate');
  assert.equal(Number((await w.db.one('SELECT count(*) AS n FROM payment_events')).n), 2);
  // The database refuses a malformed body hash and an error code outside the closed shape.
  await assert.rejects(w.pool.query(eventSql, ['pe-bad', 'evt_9', 'NOT-HEX', at]), error => error.code === CHECK_VIOLATION);
  await assert.rejects(w.pool.query("UPDATE payment_events SET error_code = 'bad code with spaces' WHERE provider_event_id = 'evt_1'"), error => error.code === CHECK_VIOLATION);
});

test('repository: counts include only paid orders', opts, async t => {
  const w = await world(t);
  await paidOrder(w, 'a');
  await paidOrder(w, 'b');
  await order(w, 'c');
  await order(w, 'd', { status: 'failed', superseded_at: later });
  assert.equal((await w.repository.counts(w.ids.household)).paid, 2);
});

test('ids: newOrderRowId is 35 characters and fits the 40-character receipt', opts, async t => {
  const id = newOrderRowId();
  assert.match(id, /^sp_[0-9a-f]{32}$/);
  assert.equal(id.length, 35);
  assert.ok(id.length <= 40);
  assert.notEqual(newOrderRowId(), id);
  const w = await world(t);
  const { order: created } = await w.repository.insertOrder({ householdId: w.ids.household, adultId: w.ids.adult, planId: 'policy_slot', orderId: 'order_TESTdefault', amountPaise: 19900, currency: 'INR' });
  assert.match(created.id, /^sp_[0-9a-f]{32}$/);
});

test("repository: every household read filters by household_id (other household's order not found)", opts, async t => {
  const w = await world(t);
  const other = await seedWorld(w.pool, 'b');
  await order(w, 'a');
  await w.pool.query(eventSql, ['pe-1', 'evt_1', hex64('c'), at]);
  await w.pool.query("UPDATE payment_events SET household_id = $1, order_row_id = 'slot-a'", [w.ids.household]);
  assert.ok(await w.repository.findOpenOrder(w.ids.household, 'policy_slot'));
  assert.equal(await w.repository.findOpenOrder(other.household, 'policy_slot'), null);
  assert.equal(await w.repository.findOrder(other.household, 'order_TESTa'), null);
  assert.equal((await w.repository.counts(other.household)).paid, 0);
  assert.equal((await w.repository.listFacts(w.db, w.ids.household, 'slot-a')).length, 1);
  assert.deepEqual(await w.repository.listFacts(w.db, other.household, 'slot-a'), []);
  assert.equal(await w.repository.supersede(other.household, 'slot-a'), false);
  assert.equal(await w.repository.writeDerived(w.db, { id: 'slot-a', householdId: other.household, status: 'attempted', rank: 0 }), false);
});

test('repository: lock, derived write, orphan adopt and bounded purge', opts, async t => {
  const w = await world(t);
  await order(w, 'a');
  await w.db.transaction(async () => {
    const tx = w.db;
    const locked = await w.repository.lockOrderByProviderId(tx, 'order_TESTa');
    assert.equal(locked.id, 'slot-a');
    assert.equal(await w.repository.lockOrderByProviderId(tx, 'order_TESTnone'), null);
    assert.equal(await w.repository.writeDerived(tx, { id: 'slot-a', householdId: w.ids.household, status: 'paid', rank: 1, paymentId: 'pay_TESTa', paidAt: later }), true);
    // A lower rank never overwrites a higher one.
    assert.equal(await w.repository.writeDerived(tx, { id: 'slot-a', householdId: w.ids.household, status: 'attempted', rank: 0 }), false);
  });
  await w.pool.query("INSERT INTO payment_events (id, provider_event_id, event_type, source, order_id, payment_id, received_at) VALUES ('pe-o', 'evt_o', 'payment.authorized', 'webhook', 'order_TESTa', 'pay_TESTother', $1)", [at]);
  assert.equal(await w.repository.adoptOrphans(w.db, { orderId: 'order_TESTa', householdId: w.ids.household, orderRowId: 'slot-a' }), 1);
  for (let n = 0; n < 105; n++) await w.pool.query("INSERT INTO payment_events (id, provider_event_id, event_type, source, received_at) VALUES ($1, $2, 'order.paid', 'webhook', '2026-01-01T00:00:00.000Z')", [`po-${n}`, `evt_orphan_${n}`]);
  assert.equal(await w.repository.purgeOrphans(w.db, '2026-06-01T00:00:00.000Z'), 100);
  assert.equal(await w.repository.purgeOrphans(w.db, '2026-06-01T00:00:00.000Z'), 5);
  assert.equal(Number((await w.db.one("SELECT count(*) AS n FROM payment_events WHERE id = 'pe-o'")).n), 1);
});

test('listOpenOrders: returns only open, non-superseded orders, oldest first; paid and superseded rows are left out; limit is capped at 100', opts, async t => {
  const w = await world(t);
  const other = await seedWorld(w.pool, 'b');
  const open = (id, household, createdAt, extra = {}) => insert(w.pool, 'policy_slot_payments', {
    id, household_id: household.household, adult_id: household.adult, order_id: `order_TEST${id}`, plan_id: 'policy_slot', created_at: createdAt, ...extra,
  });
  await open('slot-late', w.ids, '2026-10-16T12:00:00.000Z');
  await open('slot-early', other, '2026-10-16T09:00:00.000Z');
  await open('slot-paid', w.ids, '2026-10-16T08:00:00.000Z', { status: 'paid', payment_id: 'pay_TESTpaid', paid_at: later });
  await open('slot-old', w.ids, '2026-10-16T07:00:00.000Z', { superseded_at: later });
  const listed = await w.repository.listOpenOrders(w.db, 20);
  assert.deepEqual(listed.map(row => row.id), ['slot-early', 'slot-late']);
  assert.deepEqual(listed.map(row => row.householdId), [other.household, w.ids.household]);
  assert.equal((await w.repository.listOpenOrders(w.db, 1)).length, 1);
  assert.equal((await w.repository.listOpenOrders(w.db, 0)).length, 2);
  // Same created_at: the id breaks the tie.
  await open('slot-a-tie', other, '2026-10-16T09:00:00.000Z', { plan_id: 'other_plan' });
  assert.deepEqual((await w.repository.listOpenOrders(w.db, 20)).map(row => row.id), ['slot-a-tie', 'slot-early', 'slot-late']);
  // A limit above 100 returns at most 100 rows.
  await w.pool.query(`INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, plan_id, created_at)
    SELECT 'bulk-' || n, $1, $2, 'razorpay', 'order_TESTbulk' || n, 19900, 'INR', 'created', 'bulk_' || n, '2026-11-01T00:00:00.000Z' FROM generate_series(1, 110) AS n`,
  [w.ids.household, w.ids.adult]);
  assert.equal((await w.repository.listOpenOrders(w.db, 500)).length, 100);
});

test('listReconcileOrders: open, superseded-unpaid and verify-only paid rows of every household; a paid order with a captured fact is left out', opts, async t => {
  const w = await world(t);
  const other = await seedWorld(w.pool, 'b');
  const row = (id, household, createdAt, extra = {}) => insert(w.pool, 'policy_slot_payments', {
    id, household_id: household.household, adult_id: household.adult, order_id: `order_TEST${id}`, plan_id: id.replaceAll('-', '_'), created_at: createdAt, ...extra,
  });
  await row('slot-open', other, '2026-10-16T09:00:00.000Z');
  await row('slot-sup', w.ids, '2026-10-16T10:00:00.000Z', { superseded_at: later });
  await row('slot-verify', w.ids, '2026-10-16T11:00:00.000Z', { status: 'paid', payment_id: 'pay_TESTverify', paid_at: later });
  await row('slot-captured', other, '2026-10-16T12:00:00.000Z', { status: 'paid', payment_id: 'pay_TESTcaptured', paid_at: later });
  await w.repository.insertEvent(w.db, { providerEventId: 'checkout:pay_TESTverify', eventType: 'checkout.verified', source: 'checkout', householdId: w.ids.household, orderRowId: 'slot-verify', orderId: 'order_TESTslot-verify' });
  await w.repository.insertEvent(w.db, { providerEventId: 'evt_cap', eventType: 'payment.captured', source: 'webhook', householdId: other.household, orderRowId: 'slot-captured', orderId: 'order_TESTslot-captured' });
  const listed = await w.repository.listReconcileOrders(w.db, 20);
  assert.deepEqual(listed.map(item => [item.id, item.verifyOnly]), [['slot-open', false], ['slot-sup', false], ['slot-verify', true]]);
  assert.deepEqual(listed.map(item => item.householdId), [other.household, w.ids.household, w.ids.household]);
  assert.equal((await w.repository.listReconcileOrders(w.db, 1)).length, 1);
  assert.equal((await w.repository.listReconcileOrders(w.db, 0)).length, 3);
});

test("unauthorized household: findOrder and listFacts with household B's id return nothing for household A's rows", opts, async t => {
  const w = await world(t);
  const other = await seedWorld(w.pool, 'b');
  await order(w, 'a');
  await w.repository.insertEvent(w.db, { providerEventId: 'evt_A', eventType: 'payment.captured', source: 'webhook', householdId: w.ids.household, orderRowId: 'slot-a', orderId: 'order_TESTa' });
  assert.ok(await w.repository.findOrder(w.ids.household, 'order_TESTa'));
  assert.equal((await w.repository.listFacts(w.db, w.ids.household, 'slot-a')).length, 1);
  assert.equal(await w.repository.findOrder(other.household, 'order_TESTa'), null);
  assert.deepEqual(await w.repository.listFacts(w.db, other.household, 'slot-a'), []);
});

test('erasure: household erasure deletes events and orders; orphan events (null household) are untouched', opts, async t => {
  const { db, handle, services } = await freshDatabase(t);
  const a = await seedErasureWorld(handle.pool, services, 'a');
  const b = await seedErasureWorld(handle.pool, services, 'b');
  await handle.pool.query("INSERT INTO payment_events (id, provider_event_id, event_type, source, order_id, received_at) VALUES ('pe-orphan', 'evt_orphan', 'order.paid', 'webhook', 'order_TESTghost', $1)", [at]);
  await services.erasure.eraseHousehold({ householdId: a.household, actor: { type: 'adult_user', id: a.adult }, reason: 'data_subject_request' });
  const count = async (table, household) => Number((await db.one(`SELECT count(*) AS n FROM ${table} WHERE household_id = ?`, [household])).n);
  for (const table of ['payment_events', 'policy_slot_payments']) {
    assert.equal(await count(table, a.household), 0, `${table} of the erased household`);
    assert.equal(await count(table, b.household), 1, `${table} of the other household`);
  }
  assert.equal(Number((await db.one("SELECT count(*) AS n FROM payment_events WHERE id = 'pe-orphan'")).n), 1);
});

test('replay after erasure: inserting the same provider_event_id as an orphan after erasure succeeds (the old dedupe row is gone) and holds no household id', opts, async t => {
  const { db, handle, services } = await freshDatabase(t);
  const a = await seedErasureWorld(handle.pool, services, 'a');
  const repository = new PolicySlotRepository(db, { clock: () => new Date(later) });
  const providerEventId = 'evt_TESTa';
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM payment_events WHERE provider_event_id = ?', [providerEventId])).n), 1);
  assert.equal(await repository.insertEvent(db, { providerEventId, eventType: 'payment.captured', source: 'webhook', orderId: 'order_a' }), 'duplicate');
  await services.erasure.eraseHousehold({ householdId: a.household, actor: { type: 'adult_user', id: a.adult }, reason: 'data_subject_request' });
  assert.equal(await repository.insertEvent(db, { providerEventId, eventType: 'payment.captured', source: 'webhook', orderId: 'order_a' }), 'inserted');
  const replayed = await db.one('SELECT household_id, order_row_id FROM payment_events WHERE provider_event_id = ?', [providerEventId]);
  assert.equal(replayed.household_id, null);
  assert.equal(replayed.order_row_id, null);
});

test('rls: payment_events has RLS on and no anon/authenticated/PUBLIC grants', opts, async t => {
  const { handle } = await freshDatabase(t);
  const tables = (await handle.pool.query(`SELECT relname, relrowsecurity, relacl::text AS acl FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relname IN ('payment_events') ORDER BY relname`)).rows;
  assert.equal(tables.length, 1);
  for (const row of tables) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS`);
    // A NULL ACL means the default (PUBLIC has nothing on a table; the owner has all). A revoke from PUBLIC leaves no "=" entry.
    assert.ok(!/(^|[{,])(=|anon=|authenticated=)/.test(row.acl ?? ''), `${row.relname} grants: ${row.acl}`);
  }
});

test('raw columns: no payment table has a column holding email, contact, vpa or card fields', opts, async t => {
  const { handle } = await freshDatabase(t);
  const columns = (await handle.pool.query(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name IN ('policy_slot_payments', 'payment_events')`)).rows;
  assert.ok(columns.length > 20);
  const personal = /mail|contact|phone|mobile|vpa|upi|card|bank|name|address|notes|payload|raw|(^|_)body($|_(?!sha256))/;
  assert.deepEqual(columns.filter(row => personal.test(row.column_name)).map(row => `${row.table_name}.${row.column_name}`), []);
});
