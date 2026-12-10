// Operator script for payments: reconcile recovers a payment whose webhook and verify were both lost, the orphan purge is
// age and size bounded, and the CLI refuses bad flags before it touches anything. Real PostgreSQL and the in-memory Razorpay stub (no network,
// no live key). Synthetic data only (order_TEST..., pay_TEST..., secrets containing "not-real"). Needs PostgreSQL (TEST_DATABASE_URL).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createRazorpayStub } from './support/razorpay-stub.mjs';
import { createRazorpayClient } from '../src/integrations/index.js';
import { PolicySlotRepository } from '../src/backend/repositories/policy-slot-repository.js';
import { createPaymentApplier } from '../src/backend/services/payment-apply.js';
import { runReconcile, readLimit } from '../scripts/payments-reconcile.mjs';

const opts = postgresTestOptions();
const SCRIPT = fileURLToPath(new URL('../scripts/payments-reconcile.mjs', import.meta.url));
const KEY_SECRET = 'stub-secret-not-real';
const WEBHOOK_SECRET = 'stub-webhook-not-real';
// Built from parts at runtime so no committed line looks like a real key id.
const TEST_KEY_ID = ['rzp', 'test', 'SYNTH1'].join('_');
const NOW = new Date('2026-11-27T10:00:00.000Z');
const AMOUNT = 19900;

async function startReconcile(t) {
  const fresh = await freshDatabase(t);
  const { db } = fresh;
  const clock = () => NOW;
  const env = { RAZORPAY_KEY_ID: TEST_KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };
  const stub = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET });
  const client = createRazorpayClient({ env, fetchImpl: stub.fetchImpl });
  const repository = new PolicySlotRepository(db, { clock });
  const applier = createPaymentApplier({ database: db, repository, clock });
  const run = (mode, limit) => runReconcile({ database: db, client, applier, repository, mode, limit, clock });
  // A provider order the stub knows about, with a local row for it.
  const openOrder = async (world, { superseded = false } = {}) => {
    const provider = await client.createOrder({ amountPaise: AMOUNT, receipt: `rcpt_${world.household}` });
    const { order } = await repository.insertOrder({
      householdId: world.household, adultId: world.adult, planId: 'policy_slot', orderId: provider.orderId, amountPaise: AMOUNT, currency: 'INR', providerMode: 'test',
    });
    if (superseded) await repository.supersede(world.household, order.id);
    return order;
  };
  const orderRow = orderId => db.one('SELECT status, status_rank, payment_id, paid_at, attempted_at, updated_at, superseded_at FROM policy_slot_payments WHERE order_id = ?', [orderId]);
  const count = async (sql, params = []) => Number((await db.one(sql, params)).n);
  const providerReads = () => stub.calls.filter(call => call.method === 'GET').map(call => call.path.split('/')[3]);
  return { fresh, db, stub, client, repository, applier, run, openOrder, orderRow, count, providerReads };
}

test('reconcile: a payment whose webhook and verify were both lost becomes paid; a second reconcile is a no-op', opts, async t => {
  const app = await startReconcile(t);
  const lost = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'lost'));
  // An order already paid with a captured fact must not be read from the provider. A superseded unpaid order is read (its customer can still pay it).
  const alreadyPaid = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'paid'));
  const paidPayment = app.stub.pay(alreadyPaid.orderId);
  await app.applier.applyFact({
    match: { orderId: alreadyPaid.orderId }, householdId: alreadyPaid.householdId,
    fact: { providerEventId: `evt_${paidPayment.paymentId}`, eventType: 'payment.captured', source: 'webhook', orderId: alreadyPaid.orderId, paymentId: paidPayment.paymentId, amountPaise: AMOUNT, currency: 'INR' },
  });
  assert.equal((await app.orderRow(alreadyPaid.orderId)).status, 'paid');
  const superseded = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'old'), { superseded: true });

  // The household paid at Razorpay, then both signals were lost: the stub has the payment, the database has no fact.
  const lostPayment = app.stub.pay(lost.orderId);
  assert.equal((await app.orderRow(lost.orderId)).status, 'created');
  const eventsBefore = await app.count('SELECT count(*) AS n FROM payment_events');

  const first = await app.run('reconcile', 20);
  assert.equal(first.ok, true);
  assert.equal(first.mode, 'reconcile');
  assert.equal(first.counts.orders, 2);
  assert.equal(first.counts.applied, 1);
  assert.equal(first.counts.paid, 1);
  const paid = await app.orderRow(lost.orderId);
  assert.equal(paid.status, 'paid');
  assert.equal(paid.payment_id, lostPayment.paymentId);
  assert.equal(await app.count('SELECT count(*) AS n FROM payment_events WHERE provider_event_id = ? AND source = ?', [`reconcile:${lostPayment.paymentId}:captured`, 'reconcile']), 1);
  assert.equal(await app.count('SELECT count(*) AS n FROM payment_events'), eventsBefore + 1);
  // Same fixed clock for every row, so the id breaks the tie: compare as a set.
  assert.deepEqual(app.providerReads().sort(), [lost.orderId, superseded.orderId].sort());
  assert.ok(!app.providerReads().includes(alreadyPaid.orderId));
  assert.doesNotMatch(JSON.stringify(first), /order_|pay_|secret/);

  // A second run reads only the superseded unpaid order (nothing to apply), changes no row and adds no fact.
  const rowsBefore = JSON.stringify(await app.db.many('SELECT * FROM policy_slot_payments ORDER BY id'));
  const eventsAfterFirst = await app.count('SELECT count(*) AS n FROM payment_events');
  const second = await app.run('reconcile', 20);
  assert.deepEqual(second, { ok: true, mode: 'reconcile', counts: { orders: 1, applied: 0, duplicate: 0, skipped: 0, mismatch: 0, failed_orders: 0, paid: 0, extra_capture: 0, unconfirmed_paid: 0 } });
  assert.equal(JSON.stringify(await app.db.many('SELECT * FROM policy_slot_payments ORDER BY id')), rowsBefore);
  assert.equal(await app.count('SELECT count(*) AS n FROM payment_events'), eventsAfterFirst);

  // Replaying the same fact straight through the apply path is a duplicate on the same event id.
  const replay = await app.applier.applyFact({
    match: { orderId: lost.orderId },
    fact: { providerEventId: `reconcile:${lostPayment.paymentId}:captured`, eventType: 'payment.captured', source: 'reconcile', orderId: lost.orderId, paymentId: lostPayment.paymentId, amountPaise: AMOUNT, currency: 'INR' },
  });
  assert.equal(replay.result, 'duplicate');

  // Without a configured client the reconcile mode refuses with a code.
  const unconfigured = await runReconcile({ database: app.db, client: createRazorpayClient({ env: {} }), applier: app.applier, repository: app.repository, mode: 'reconcile', clock: () => NOW });
  assert.deepEqual(unconfigured, { ok: false, mode: 'reconcile', code: 'PAYMENTS_NOT_CONFIGURED', counts: {} });
});

test('reconcile: an order paid only by checkout verify is reported unconfirmed_paid until Razorpay captures it', opts, async t => {
  const app = await startReconcile(t);
  const order = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'verify'));
  const payment = app.stub.pay(order.orderId);
  await app.applier.applyFact({
    match: { orderId: order.orderId }, householdId: order.householdId,
    fact: { providerEventId: `checkout:${payment.paymentId}`, eventType: 'checkout.verified', source: 'checkout', orderId: order.orderId, paymentId: payment.paymentId, amountPaise: AMOUNT, currency: 'INR' },
  });
  assert.equal((await app.orderRow(order.orderId)).status, 'paid');
  // The provider reports the payment as authorized only: the order stays paid (verify said so) but is flagged.
  app.stub.setPaymentStatus(payment.paymentId, 'authorized');
  const flagged = await app.run('reconcile', 20);
  assert.equal(flagged.counts.unconfirmed_paid, 1);
  assert.equal((await app.orderRow(order.orderId)).status, 'paid');
  assert.equal(await app.count("SELECT count(*) AS n FROM payment_events WHERE event_type = 'payment.captured'"), 0);
  // Razorpay captures it: a captured fact is stored and the order is no longer flagged.
  app.stub.setPaymentStatus(payment.paymentId, 'captured');
  const confirmed = await app.run('reconcile', 20);
  assert.equal(confirmed.counts.unconfirmed_paid, 0);
  assert.equal(await app.count("SELECT count(*) AS n FROM payment_events WHERE event_type = 'payment.captured' AND source = 'reconcile'"), 1);
  assert.equal((await app.run('reconcile', 20)).counts.orders, 0);
});

test('reconcile: an order paid by verify counts as unconfirmed_paid unless its own verified payment is captured', opts, async t => {
  const app = await startReconcile(t);
  const order = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'other-capture'));
  const verified = app.stub.pay(order.orderId);
  await app.applier.applyFact({
    match: { orderId: order.orderId }, householdId: order.householdId,
    fact: { providerEventId: `checkout:${verified.paymentId}`, eventType: 'checkout.verified', source: 'checkout', orderId: order.orderId, paymentId: verified.paymentId, amountPaise: AMOUNT, currency: 'INR' },
  });
  // The verified payment is only authorized; a different payment on the same order is captured.
  app.stub.setPaymentStatus(verified.paymentId, 'authorized');
  app.stub.pay(order.orderId);
  const result = await app.run('reconcile', 20);
  assert.equal(result.counts.unconfirmed_paid, 1);
});

test('reconcile: stale unpaid orders older than 7 days never starve a new lost payment', opts, async t => {
  const app = await startReconcile(t);
  const staleCount = 5;
  const staleOrders = [];
  for (let n = 0; n < staleCount; n++) staleOrders.push(await app.openOrder(await seedWorld(app.fresh.handle.pool, `stale${n}`)));
  // Abandoned long ago: older than the 7-day window by the injected clock.
  await app.db.run('UPDATE policy_slot_payments SET created_at = ?', [new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString()]);
  const fresh = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'newlost'));
  const payment = app.stub.pay(fresh.orderId);

  const result = await app.run('reconcile', staleCount);
  assert.equal(result.counts.orders, 1);
  assert.equal(result.counts.paid, 1);
  const row = await app.orderRow(fresh.orderId);
  assert.equal(row.status, 'paid');
  assert.equal(row.payment_id, payment.paymentId);
  assert.deepEqual(app.providerReads(), [fresh.orderId]);
  for (const stale of staleOrders) assert.ok(!app.providerReads().includes(stale.orderId));
});

test('reconcile: a superseded unpaid order whose payment Razorpay captured becomes paid', opts, async t => {
  const app = await startReconcile(t);
  const order = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'sup'), { superseded: true });
  const payment = app.stub.pay(order.orderId);
  const result = await app.run('reconcile', 20);
  assert.equal(result.counts.paid, 1);
  const row = await app.orderRow(order.orderId);
  assert.equal(row.status, 'paid');
  assert.equal(row.payment_id, payment.paymentId);
});

test('reconcile: a refunded payment is skipped, the order stays unpaid and no fact is stored', opts, async t => {
  const app = await startReconcile(t);
  const order = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'refund'));
  const payment = app.stub.pay(order.orderId);
  app.stub.setPaymentStatus(payment.paymentId, 'refunded');
  const result = await app.run('reconcile', 20);
  assert.equal(result.counts.skipped, 1);
  assert.equal(result.counts.applied, 0);
  assert.notEqual((await app.orderRow(order.orderId)).status, 'paid');
  assert.equal(await app.count('SELECT count(*) AS n FROM payment_events'), 0);
});

test('purge-orphans: deletes only orphans older than 30 days, at most --limit (default 20, at most 100)', opts, async t => {
  const app = await startReconcile(t);
  const pool = app.fresh.handle.pool;
  const addOrphans = (prefix, receivedAt, howMany) => pool.query(
    `INSERT INTO payment_events (id, provider_event_id, event_type, source, order_id, received_at)
     SELECT $1 || g, 'evt_' || $1 || g, 'order.paid', 'webhook', 'order_TEST' || $1 || g, $2::timestamptz FROM generate_series(1, $3::int) g`,
    [prefix, receivedAt, howMany]);
  const oldCount = () => app.count("SELECT count(*) AS n FROM payment_events WHERE id LIKE 'old%'");
  const freshCount = () => app.count("SELECT count(*) AS n FROM payment_events WHERE id LIKE 'new%'");
  await addOrphans('old', '2026-01-01T00:00:00.000Z', 130);
  await addOrphans('new', '2026-11-20T00:00:00.000Z', 3);
  // An old fact that belongs to an order (has a household) is not an orphan and must stay.
  const world = await seedWorld(pool, 'kept');
  const order = await app.openOrder(world);
  await pool.query(
    "INSERT INTO payment_events (id, household_id, order_row_id, provider_event_id, event_type, source, order_id, received_at) VALUES ('kept1', $1, $2, 'evt_kept1', 'payment.authorized', 'webhook', $3, '2026-01-01T00:00:00.000Z')",
    [world.household, order.id, order.orderId]);

  // Default limit is 20.
  const byDefault = await app.run('purge-orphans');
  assert.deepEqual(byDefault, { ok: true, mode: 'purge-orphans', counts: { purged: 20 } });
  assert.equal(await oldCount(), 110);
  // An explicit smaller limit.
  assert.equal((await app.run('purge-orphans', 5)).counts.purged, 5);
  assert.equal(await oldCount(), 105);
  // A value above 100 never deletes more than 100.
  assert.equal((await app.run('purge-orphans', 100000)).counts.purged, 100);
  assert.equal(await oldCount(), 5);
  // The remainder goes, and a fresh orphan and an order-bound fact are never touched.
  assert.equal((await app.run('purge-orphans', 100)).counts.purged, 5);
  assert.equal(await oldCount(), 0);
  assert.equal(await freshCount(), 3);
  assert.equal(await app.count("SELECT count(*) AS n FROM payment_events WHERE id = 'kept1'"), 1);
  assert.equal((await app.run('purge-orphans', 100)).counts.purged, 0);

  assert.equal(readLimit(undefined), 20);
  assert.equal(readLimit('500'), 100);
  assert.equal(readLimit('7'), 7);
  for (const bad of ['0', '-1', 'abc', '1.5', '']) assert.equal(readLimit(bad), null, bad);
});

test('script: bad flags exit 2; output contains neither secret', opts, () => {
  const env = {
    PATH: process.env.PATH, RAZORPAY_KEY_ID: TEST_KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };
  const attempts = [['--bogus'], ['--reconcile', '--bogus'], ['--limit', 'abc', '--reconcile'], ['--reconcile', '--purge-orphans'], [], ['--limit', '5'], ['stray']];
  for (const args of attempts) {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(result.status, 2, `args ${JSON.stringify(args)}`);
    for (const stream of [result.stdout, result.stderr]) {
      assert.ok(!stream.includes(KEY_SECRET) && !stream.includes(WEBHOOK_SECRET) && !stream.includes(TEST_KEY_ID), `args ${JSON.stringify(args)}`);
    }
  }
});

test('reconcile: orders of the other Razorpay mode are never read from the provider', opts, async t => {
  const app = await startReconcile(t);
  const testOrder = await app.openOrder(await seedWorld(app.fresh.handle.pool, 'mt'));
  const liveWorld = await seedWorld(app.fresh.handle.pool, 'ml');
  await insert(app.fresh.handle.pool, 'policy_slot_payments', {
    id: 'slot-live', household_id: liveWorld.household, adult_id: liveWorld.adult, order_id: 'order_TESTlive', plan_id: 'policy_slot', provider_mode: 'live',
  });
  const result = await app.run('reconcile', 20);
  assert.equal(result.counts.orders, 1);
  assert.deepEqual(app.providerReads(), [testOrder.orderId]);
});
