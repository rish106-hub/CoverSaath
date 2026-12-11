// Storage layer of the Razorpay payments feature (migration 075): widened policy_slot_payments, payment_events,
// the repository methods, household erasure and the "no personal field" rule. Raw SQL proves the database
// constraints without the application. Synthetic ids only (order_TEST..., pay_TEST...). Needs PostgreSQL (TEST_DATABASE_URL).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { scratchMigrationDirectory } from './support/postgres.mjs';
import { insert, seedWorld, at, later } from './support/postgres-fixtures.mjs';
import { expectedPaidRetainUntil, expectedUnpaidRetainUntil, seedErasureWorld } from './support/erasure-world.mjs';
import { PolicySlotRepository, newOrderRowId } from '../src/backend/repositories/policy-slot-repository.js';
import { postgresMigrationDirectory } from '../src/backend/database/postgres/index.js';

const opts = postgresTestOptions();
const CHECK_VIOLATION = '23514';
const RESTRICT_VIOLATION = '23001';
const MIGRATION_075 = '075_payment_events.sql';
// 093 alters objects that 075 creates (payment_events, status_rank), so it cannot exist in a pre-075 state.
const MIGRATION_093 = '093_payment_retention.sql';
const MIGRATION_094 = '094_payment_reversals.sql';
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
  const files = Object.fromEntries(readdirSync(postgresMigrationDirectory).filter(name => name.endsWith('.sql') && name !== MIGRATION_075 && name !== MIGRATION_093 && name !== MIGRATION_094)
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
  // A status outside the six allowed values is refused. Refunded and charged_back exist since migration 094 (rank 2).
  await assert.rejects(w.pool.query("UPDATE policy_slot_payments SET status = 'reversed' WHERE id = 'slot-p'"), error => error.code === CHECK_VIOLATION);
  await w.pool.query("UPDATE policy_slot_payments SET status = 'refunded' WHERE id = 'slot-p'");
  assert.equal((await w.pool.query("SELECT status_rank FROM policy_slot_payments WHERE id = 'slot-p'")).rows[0].status_rank, 2);
  // S11: a reversed order cannot go back to paid, directly or by writing the rank.
  await assert.rejects(w.pool.query("UPDATE policy_slot_payments SET status = 'paid' WHERE id = 'slot-p'"),
    error => error.code === CHECK_VIOLATION && /status rank cannot decrease/.test(error.message));
  await w.pool.query("UPDATE policy_slot_payments SET status_rank = 1 WHERE id = 'slot-p'");
  assert.equal((await w.pool.query("SELECT status, status_rank FROM policy_slot_payments WHERE id = 'slot-p'")).rows[0].status_rank, 2);
  // Both reversed statuses share rank 2, so a chargeback can follow a refund.
  await w.pool.query("UPDATE policy_slot_payments SET status = 'charged_back' WHERE id = 'slot-p'");
  assert.equal((await w.pool.query("SELECT status_rank FROM policy_slot_payments WHERE id = 'slot-p'")).rows[0].status_rank, 2);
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
  const base = { householdId: w.ids.household, adultId: w.ids.adult, planId: 'policy_slot', amountPaise: 19900, currency: 'INR', providerMode: 'test' };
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
  // Facts are append-only (migration 093): an UPDATE is refused by the trigger before any CHECK runs. The error-code shape stays proven by a bad INSERT.
  await assert.rejects(w.pool.query(
    "INSERT INTO payment_events (id, provider_event_id, event_type, source, order_id, error_code, received_at) VALUES ('pe-bad-code', 'evt_10', 'payment.failed', 'webhook', 'order_TESTx', 'bad code with spaces', $1)", [at]),
  error => error.code === CHECK_VIOLATION);
  await assert.rejects(w.pool.query("UPDATE payment_events SET error_code = 'BAD_CODE' WHERE provider_event_id = 'evt_1'"), error => error.code === RESTRICT_VIOLATION && /append-only/.test(error.message));
});

test('repository: counts include only paid orders', opts, async t => {
  const w = await world(t);
  await paidOrder(w, 'a');
  await paidOrder(w, 'b');
  await order(w, 'c');
  await order(w, 'd', { status: 'failed', superseded_at: later });
  assert.equal((await w.repository.counts(w.ids.household, 'test')).paid, 2);
});

test('ids: newOrderRowId is 35 characters and fits the 40-character receipt', opts, async t => {
  const id = newOrderRowId();
  assert.match(id, /^sp_[0-9a-f]{32}$/);
  assert.equal(id.length, 35);
  assert.ok(id.length <= 40);
  assert.notEqual(newOrderRowId(), id);
  const w = await world(t);
  const { order: created } = await w.repository.insertOrder({ householdId: w.ids.household, adultId: w.ids.adult, planId: 'policy_slot', orderId: 'order_TESTdefault', amountPaise: 19900, currency: 'INR', providerMode: 'test' });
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
  assert.equal((await w.repository.counts(other.household, 'test')).paid, 0);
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

const CUTOFF = '2026-10-01T00:00:00.000Z';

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
  const listed = await w.repository.listReconcileOrders(w.db, 20, CUTOFF, 'test');
  // Newest first.
  assert.deepEqual(listed.map(item => [item.id, item.verifyOnly]), [['slot-verify', true], ['slot-sup', false], ['slot-open', false]]);
  assert.deepEqual(listed.map(item => item.householdId), [w.ids.household, w.ids.household, other.household]);
  assert.equal((await w.repository.listReconcileOrders(w.db, 1, CUTOFF, 'test')).length, 1);
  assert.equal((await w.repository.listReconcileOrders(w.db, 0, CUTOFF, 'test')).length, 3);
  // A row older than the cutoff is left out, whatever its group.
  await row('slot-stale', other, '2026-09-01T00:00:00.000Z');
  await row('slot-stale-verify', other, '2026-09-02T00:00:00.000Z', { status: 'paid', payment_id: 'pay_TESTstale', paid_at: later });
  assert.deepEqual((await w.repository.listReconcileOrders(w.db, 20, CUTOFF, 'test')).map(item => item.id), ['slot-verify', 'slot-sup', 'slot-open']);
  assert.equal((await w.repository.listReconcileOrders(w.db, 20, '2026-08-01T00:00:00.000Z', 'test')).length, 5);
  await assert.rejects(() => w.repository.listReconcileOrders(w.db, 20), TypeError);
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

test('erasure: household erasure keeps its payment orders and events as a retained record; the other household and orphan events are untouched', opts, async t => {
  const { db, handle, services } = await freshDatabase(t);
  const a = await seedErasureWorld(handle.pool, services, 'a');
  const b = await seedErasureWorld(handle.pool, services, 'b');
  // A second, unpaid order of the erased household (superseded, so the one-open-order index allows it) with one fact.
  await handle.pool.query(
    `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, created_at, superseded_at)
     VALUES ('pslot-a-unpaid', $1, $2, 'razorpay', 'order_TESTaunpaid', 19900, 'INR', 'created', $3, $3)`, [a.household, a.adult, at]);
  await handle.pool.query(
    `INSERT INTO payment_events (id, household_id, order_row_id, provider_event_id, event_type, source, order_id, received_at)
     VALUES ('pevt-a-unpaid', $1, 'pslot-a-unpaid', 'evt_TESTaunpaid', 'payment.failed', 'webhook', 'order_TESTaunpaid', $2)`, [a.household, at]);
  await handle.pool.query("INSERT INTO payment_events (id, provider_event_id, event_type, source, order_id, received_at) VALUES ('pe-orphan', 'evt_orphan', 'order.paid', 'webhook', 'order_TESTghost', $1)", [at]);
  const result = await services.erasure.eraseHousehold({ householdId: a.household, actor: { type: 'adult_user', id: a.adult }, reason: 'data_subject_request' });
  assert.equal(result.counts.paymentOrdersRetained, 2);
  const orders = Object.fromEntries((await db.many('SELECT id, adult_id, erased_at, retain_until, status, paid_at, paid_recorded_at FROM policy_slot_payments WHERE household_id = ? ORDER BY id', [a.household])).map(row => [row.id, row]));
  assert.deepEqual(Object.keys(orders), ['pslot-a', 'pslot-a-unpaid']);
  for (const row of Object.values(orders)) {
    assert.equal(row.adult_id, null, 'the link to the adult is cleared');
    assert.ok(row.erased_at, 'erased_at is stamped');
  }
  assert.equal(orders['pslot-a'].status, 'paid');
  assert.equal(orders['pslot-a'].retain_until, expectedPaidRetainUntil(orders['pslot-a'].paid_at, orders['pslot-a'].paid_recorded_at, orders['pslot-a'].erased_at), 'paid: financial year end plus 8 years, from the later of paid_at and the database-recorded payment time');
  assert.equal(orders['pslot-a-unpaid'].retain_until, expectedUnpaidRetainUntil(orders['pslot-a-unpaid'].erased_at), 'unpaid: erased_at plus 30 days');
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM payment_events WHERE household_id = ?', [a.household])).n), 2, 'events are kept');
  // No retained order points at an adult any more (the adult row itself stays as a content-free tombstone here because the seeded case names it).
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM policy_slot_payments WHERE adult_id IS NOT NULL AND household_id = ?', [a.household])).n), 0);
  // R2: the other household's order and event are untouched.
  const other = await db.one('SELECT adult_id, erased_at, retain_until FROM policy_slot_payments WHERE household_id = ?', [b.household]);
  assert.deepEqual({ ...other }, { adult_id: b.adult, erased_at: null, retain_until: null });
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM payment_events WHERE household_id = ?', [b.household])).n), 1);
  assert.equal(Number((await db.one("SELECT count(*) AS n FROM payment_events WHERE id = 'pe-orphan'")).n), 1);
  // A second erasure of the same household does not move erased_at or shorten anything.
  await services.erasure.eraseHousehold({ householdId: a.household, actor: { type: 'adult_user', id: a.adult }, reason: 'data_subject_request' }).catch(() => null);
  const again = await db.one("SELECT erased_at, retain_until FROM policy_slot_payments WHERE id = 'pslot-a'");
  assert.deepEqual({ ...again }, { erased_at: orders['pslot-a'].erased_at, retain_until: orders['pslot-a'].retain_until });
});

test('replay after erasure: the retained fact still dedupes the same provider event, and keeps its order link', opts, async t => {
  const { db, handle, services } = await freshDatabase(t);
  const a = await seedErasureWorld(handle.pool, services, 'a');
  const repository = new PolicySlotRepository(db, { clock: () => new Date(later) });
  const providerEventId = 'evt_TESTa';
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM payment_events WHERE provider_event_id = ?', [providerEventId])).n), 1);
  assert.equal(await repository.insertEvent(db, { providerEventId, eventType: 'payment.captured', source: 'webhook', orderId: 'order_a' }), 'duplicate');
  await services.erasure.eraseHousehold({ householdId: a.household, actor: { type: 'adult_user', id: a.adult }, reason: 'data_subject_request' });
  // The retained row is still there, so a replay is a duplicate (before 093 the row was deleted and the replay became an orphan).
  assert.equal(await repository.insertEvent(db, { providerEventId, eventType: 'payment.captured', source: 'webhook', orderId: 'order_a' }), 'duplicate');
  const kept = await db.one('SELECT household_id, order_row_id FROM payment_events WHERE provider_event_id = ?', [providerEventId]);
  assert.deepEqual({ ...kept }, { household_id: a.household, order_row_id: 'pslot-a' });
});

test('repository: purgeExpired deletes events then orders whose retention has ended, keeps captured money and the rest, and ignores the application clock', opts, async t => {
  const { db, handle, services } = await freshDatabase(t);
  const a = await seedErasureWorld(handle.pool, services, 'a');
  const b = await seedErasureWorld(handle.pool, services, 'b');
  // The application clock runs a year ahead: nothing may be deleted early and nothing may throw.
  const repository = new PolicySlotRepository(db, { clock: () => new Date(Date.now() + 366 * 86_400_000) });
  const unpaid = (id, household, adult) => handle.pool.query(
    `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, created_at, superseded_at)
     VALUES ($1, $2, $3, 'razorpay', $4, 19900, 'INR', 'created', $5, $5)`, [id, household, adult, `order_TEST${id}`, at]);
  const fact = (id, order, household, type) => handle.pool.query(
    `INSERT INTO payment_events (id, household_id, order_row_id, provider_event_id, event_type, source, order_id, received_at)
     VALUES ($1, $2, $3, $4, $5, 'webhook', $6, $7)`, [id, household, order, `evt_TEST${id}`, type, `order_TEST${order}`, at]);
  // Owner bypass for setup only: an old erased order cannot be made through the guarded path (the database stamps erased_at itself).
  const age = async id => {
    const client = await handle.pool.connect();
    try {
      await client.query('BEGIN');  // one transaction: a failure rolls back, so the trigger is never left disabled
      await client.query('ALTER TABLE policy_slot_payments DISABLE TRIGGER policy_slot_payments_retention_update');
      await client.query("UPDATE policy_slot_payments SET erased_at = '2020-01-01T00:00:00.000Z', retain_until = '2020-01-31T00:00:00.000Z', adult_id = NULL WHERE id = $1", [id]);
      await client.query('ALTER TABLE policy_slot_payments ENABLE TRIGGER policy_slot_payments_retention_update');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  await unpaid('pslot-old-unpaid', a.household, a.adult);
  await fact('pevt-old', 'pslot-old-unpaid', a.household, 'payment.failed');
  await age('pslot-old-unpaid');
  // A mismatched capture left this order unpaid, but money moved: it survives the day-31 purge with its fact.
  await unpaid('pslot-old-captured', a.household, a.adult);
  await fact('pevt-captured', 'pslot-old-captured', a.household, 'payment.captured');
  await age('pslot-old-captured');
  await services.erasure.eraseHousehold({ householdId: b.household, actor: { type: 'adult_user', id: b.adult }, reason: 'data_subject_request' });
  assert.equal(await repository.countExpired(db), 1, 'dry run counts only what the purge would delete');
  assert.equal(await repository.purgeExpired(db, 100), 1);
  assert.equal(Number((await db.one("SELECT count(*) AS n FROM policy_slot_payments WHERE id = 'pslot-old-unpaid'")).n), 0);
  assert.equal(Number((await db.one("SELECT count(*) AS n FROM payment_events WHERE id = 'pevt-old'")).n), 0);
  assert.equal(Number((await db.one("SELECT count(*) AS n FROM policy_slot_payments WHERE id = 'pslot-old-captured'")).n), 1);
  assert.equal(Number((await db.one("SELECT count(*) AS n FROM payment_events WHERE id = 'pevt-captured'")).n), 1);
  // The paid, freshly erased order of b (retain_until years away) and the live order of a are kept.
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM policy_slot_payments WHERE household_id = ?', [b.household])).n), 1);
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM payment_events WHERE household_id = ?', [b.household])).n), 1);
  assert.equal(Number((await db.one("SELECT count(*) AS n FROM policy_slot_payments WHERE id = 'pslot-a'")).n), 1);
  assert.equal(await repository.purgeExpired(db, 100), 0);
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

test('migration 094: counts() holds a paid slot for every dispute state exactly as the rule says, and never a refunded or charged-back order', opts, async t => {
  const w = await world(t);
  // Every dispute_state the column allows, plus none. Only none, won and closed hold the slot; open and lost do not.
  const holds = { none: true, open: false, won: true, lost: false, closed: true };
  let expectedTotal = 0;
  for (const [state, holdsSlot] of Object.entries(holds)) {
    await paidOrder(w, `ds${state}`, { dispute_state: state === 'none' ? null : state });
    if (holdsSlot) expectedTotal += 1;
    assert.equal((await w.repository.counts(w.ids.household, 'test')).paid, expectedTotal, `dispute_state ${state}`);
  }
  // A dispute state outside the allowed values is refused by the column check; so is a negative refunded amount.
  await assert.rejects(w.pool.query("UPDATE policy_slot_payments SET dispute_state = 'pending' WHERE id = 'slot-dsnone'"), error => error.code === CHECK_VIOLATION);
  await assert.rejects(w.pool.query("UPDATE policy_slot_payments SET refunded_paise = -1 WHERE id = 'slot-dsopen'"), error => error.code === CHECK_VIOLATION);
  // Reversed statuses never count, whatever the dispute state.
  await w.pool.query("UPDATE policy_slot_payments SET status = 'refunded' WHERE id = 'slot-dsnone'");
  await w.pool.query("UPDATE policy_slot_payments SET status = 'charged_back', dispute_state = 'lost' WHERE id = 'slot-dswon'");
  assert.equal((await w.repository.counts(w.ids.household, 'test')).paid, expectedTotal - 2);
});
