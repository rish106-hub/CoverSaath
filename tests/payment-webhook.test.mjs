// Signed Razorpay webhook and the shared apply path, end to end over HTTP against a real
// PostgreSQL database and the in-memory Razorpay stub. Proves: off by default, signature before parse, dedupe on both keys, any arrival
// order gives the same order row, no household from the payload, orphans and erasure, and that no personal field is stored or logged.
// Synthetic data only (order_TEST..., pay_TEST..., secrets containing "not-real"). Needs PostgreSQL (TEST_DATABASE_URL).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { testTempRoot as tmpdir } from './support/temp-root.mjs';
import { seedWorld } from './support/postgres-fixtures.mjs';
import { expectedPaidRetainUntil, expectedUnpaidRetainUntil, seedErasureWorld } from './support/erasure-world.mjs';
import { createRazorpayStub } from './support/razorpay-stub.mjs';
import { createApiServer } from '../src/server/server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { createRazorpayClient } from '../src/integrations/index.js';
import { PolicySlotRepository } from '../src/backend/repositories/policy-slot-repository.js';
import { createPaymentApplier } from '../src/backend/services/payment-apply.js';
import { createPaymentWebhookService, parseRazorpayEvent, SUBSCRIBED_EVENT_TYPES, REFUND_EVENT_TYPES, DISPUTE_EVENT_TYPES } from '../src/backend/services/payment-webhook-service.js';
import { createLogger } from '../src/shared/logging/logger.js';
import { classifyDatabaseError, markDatabaseError } from '../src/backend/database/postgres/errors.js';
import { createServiceEventLogger } from '../src/server/worker.js';

const opts = postgresTestOptions();
const KEY_SECRET = 'stub-secret-not-real';
const WEBHOOK_SECRET = 'stub-webhook-not-real';
const PREVIOUS_WEBHOOK_SECRET = 'stub-previous-not-real';
const BOOTSTRAP_TOKEN = 'coversaath-payment-webhook-bootstrap-token-0001';
// Built from parts at runtime so no committed line looks like a real key id.
const TEST_KEY_ID = ['rzp', 'test', 'SYNTH1'].join('_');
const NOW = new Date('2026-11-27T10:00:00.000Z');
const AMOUNT = 19900;
const CANARY_EMAIL = 'canary-email@example.invalid';
const CANARY_CONTACT = '+910000000099';
const CANARY_VPA = 'canary-vpa@stub';

const countOf = async (db, sql, params = []) => Number((await db.one(sql, params)).n);

// One app: real backend services on a fresh database, the Razorpay client on the in-memory stub, a recording onWarn, a fixed clock.
async function startPaymentApp(t, { env: envOverrides = {}, logger, wrapServices } = {}) {
  const fresh = await freshDatabase(t);
  const { db } = fresh;
  const worldA = await seedWorld(fresh.handle.pool, 'a');
  const worldB = await seedWorld(fresh.handle.pool, 'b');
  const directory = mkdtempSync(join(tmpdir(), 'coversaath-payment-webhook-'));
  const serviceEnv = {
    KNOWVIA_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, PAYMENTS_ENABLED: 'true', RAZORPAY_KEY_ID: TEST_KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    RAZORPAY_WEBHOOK_SECRET_PREVIOUS: PREVIOUS_WEBHOOK_SECRET, ...envOverrides,
  };
  const stub = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET });
  const razorpayClient = createRazorpayClient({ env: serviceEnv, fetchImpl: stub.fetchImpl });
  const warns = [];
  // The same allow-listed path the server uses for service events, so a test can read the real log line.
  const serviceEventLog = logger ? createServiceEventLogger(logger) : null;
  const clock = () => NOW;
  const services = createBackendServices(db, { env: serviceEnv, clock, razorpayClient, onWarn: event => { warns.push(event); serviceEventLog?.(event); } });
  const repository = new PolicySlotRepository(db, { clock });
  const appEnv = {
    KNOWVIA_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, DOCUMENT_STORAGE_PATH: join(directory, 'documents'),
    DOCUMENT_ENCRYPTION_KEY_BASE64: randomBytes(32).toString('base64'), PUBLIC_HOSTS: 'pay.example.invalid',
  };
  const server = createApiServer({
    database: db, env: appEnv, backendServices: wrapServices ? wrapServices({ services, db, repository, razorpayClient, clock, warns }) : services,
    ...(logger ? { logger } : {}), documentScanner: { mode: 'clamd', async scan() { return { status: 'clean' }; }, async ping() { return true; } },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const port = server.address().port;

  // node:http, not fetch: the guard cases need to set Host and Origin freely.
  const send = (method, path, { body = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', ...headers } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON (metrics) */ }
        resolve({ status: response.statusCode, json, text });
      });
    });
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
  const post = (hook, extraHeaders = {}) => send('POST', '/api/v1/payments/razorpay/webhook', { body: hook.rawBody, headers: { ...hook.headers, ...extraHeaders } });
  const metricCount = async result => {
    const scraped = await send('GET', '/api/v1/metrics', { headers: { authorization: `Bearer ${BOOTSTRAP_TOKEN}` } });
    const line = scraped.text.split('\n').find(row => row.startsWith(`payment_webhook_results_total{result="${result}"}`));
    return line ? Number(line.split(' ').at(-1)) : 0;
  };
  const extraCaptureCount = async source => {
    const scraped = await send('GET', '/api/v1/metrics', { headers: { authorization: `Bearer ${BOOTSTRAP_TOKEN}` } });
    const line = scraped.text.split('\n').find(row => row.startsWith(`payment_extra_captures_total{source="${source}"}`));
    return line ? Number(line.split(' ').at(-1)) : 0;
  };
  const reversalCount = async kind => {
    const scraped = await send('GET', '/api/v1/metrics', { headers: { authorization: `Bearer ${BOOTSTRAP_TOKEN}` } });
    const line = scraped.text.split('\n').find(row => row.startsWith(`payment_reversals_total{kind="${kind}"}`));
    return line ? Number(line.split(' ').at(-1)) : 0;
  };
  const slotCounts = world => repository.counts(world.household, 'test');
  const createOrder = (world, key, overrides = {}) => repository.insertOrder({
    householdId: world.household, adultId: world.adult, planId: 'policy_slot', orderId: `order_TEST${key}`, amountPaise: AMOUNT, currency: 'INR', providerMode: 'test', ...overrides,
  }).then(result => result.order);
  const orderRow = orderId => db.one('SELECT status, status_rank, payment_id, paid_at, attempted_at, household_id, refunded_paise, dispute_state, reversed_at FROM policy_slot_payments WHERE order_id = ?', [orderId]);
  const eventRows = () => db.many('SELECT * FROM payment_events ORDER BY received_at, id');
  return { fresh, db, stub, warns, services, repository, worldA, worldB, serviceEnv, send, post, metricCount, extraCaptureCount, reversalCount, slotCounts, createOrder, orderRow, eventRows, clock };
}

const paymentEntity = (orderId, paymentId, status, { amount = AMOUNT, currency = 'INR', extra = {} } = {}) => ({
  id: paymentId, entity: 'payment', amount, currency, status, order_id: orderId, method: 'upi',
  email: CANARY_EMAIL, contact: CANARY_CONTACT, vpa: CANARY_VPA, notes: { note: 'synthetic' },
  error_code: status === 'failed' ? 'BAD_REQUEST_ERROR' : null, error_description: 'synthetic text', ...extra,
});
const paymentHook = (stub, event, orderId, paymentId, status, options = {}) => stub.signedWebhook(
  event, { payment: { entity: paymentEntity(orderId, paymentId, status, options) } }, options.eventId ? { eventId: options.eventId } : {});
const orderPaidHook = (stub, orderId, paymentId, options = {}) => stub.signedWebhook('order.paid', {
  payment: { entity: paymentEntity(orderId, paymentId, 'captured', options) },
  order: { entity: { id: orderId, entity: 'order', amount: options.amount ?? AMOUNT, currency: options.currency ?? 'INR', status: 'paid' } },
}, options.eventId ? { eventId: options.eventId } : {});

test('webhook: off (404 ROUTE_NOT_FOUND) unless PAYMENTS_ENABLED is exactly true and a webhook secret is set', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'off1');
  const hook = () => paymentHook(app.stub, 'payment.captured', 'order_TESToff1', 'pay_TESToff1', 'captured');
  for (const value of [undefined, '', 'TRUE', 'True', '1', 'yes', ' true']) {
    if (value === undefined) delete app.serviceEnv.PAYMENTS_ENABLED; else app.serviceEnv.PAYMENTS_ENABLED = value;
    const refused = await app.post(hook());
    assert.equal(refused.status, 404, `PAYMENTS_ENABLED=${JSON.stringify(value)}`);
    assert.equal(refused.json.error.code, 'ROUTE_NOT_FOUND');
  }
  app.serviceEnv.PAYMENTS_ENABLED = 'true';
  for (const value of [undefined, '', '   ']) {
    if (value === undefined) delete app.serviceEnv.RAZORPAY_WEBHOOK_SECRET; else app.serviceEnv.RAZORPAY_WEBHOOK_SECRET = value;
    const refused = await app.post(hook());
    assert.equal(refused.status, 404, `RAZORPAY_WEBHOOK_SECRET=${JSON.stringify(value)}`);
    assert.equal(refused.json.error.code, 'ROUTE_NOT_FOUND');
  }
  assert.equal((await app.eventRows()).length, 0);
  assert.equal((await app.orderRow('order_TESToff1')).status, 'created');
});

test('bad signature: missing, non-hex, wrong-length and wrong-secret signatures all answer the same 401 WEBHOOK_SIGNATURE_INVALID and store no row', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'sig1');
  const good = paymentHook(app.stub, 'payment.captured', 'order_TESTsig1', 'pay_TESTsig1', 'captured');
  const wrongSecret = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: 'other-secret-not-real' }).signedWebhook(
    'payment.captured', { payment: { entity: paymentEntity('order_TESTsig1', 'pay_TESTsig1', 'captured') } });
  const variants = {
    missing: (() => { const { 'x-razorpay-signature': _omitted, ...rest } = good.headers; return { rawBody: good.rawBody, headers: rest }; })(),
    'non-hex': { rawBody: good.rawBody, headers: { ...good.headers, 'x-razorpay-signature': 'z'.repeat(64) } },
    'wrong length': { rawBody: good.rawBody, headers: { ...good.headers, 'x-razorpay-signature': good.headers['x-razorpay-signature'].slice(0, 62) } },
    'wrong secret': wrongSecret,
  };
  const bodies = new Set();
  for (const [name, hook] of Object.entries(variants)) {
    const refused = await app.post(hook);
    assert.equal(refused.status, 401, name);
    assert.equal(refused.json.error.code, 'WEBHOOK_SIGNATURE_INVALID', name);
    bodies.add(refused.text);
  }
  assert.equal(bodies.size, 1, 'every refusal has the same body');
  assert.equal((await app.eventRows()).length, 0);
  assert.equal((await app.orderRow('order_TESTsig1')).status, 'created');
  assert.equal(await app.metricCount('signature_invalid'), 4);
  assert.equal((await app.post(good)).status, 200);
});

test('bad signature: a re-serialised body with the same fields fails (signature is over the raw bytes)', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'sig2');
  const good = paymentHook(app.stub, 'payment.captured', 'order_TESTsig2', 'pay_TESTsig2', 'captured');
  const reserialised = Buffer.from(JSON.stringify(JSON.parse(good.rawBody.toString('utf8')), null, 2));
  assert.notDeepEqual(reserialised, good.rawBody);
  const refused = await app.post({ rawBody: reserialised, headers: good.headers });
  assert.equal(refused.status, 401);
  assert.equal(refused.json.error.code, 'WEBHOOK_SIGNATURE_INVALID');
  assert.equal((await app.eventRows()).length, 0);
});

test('rotation: a body signed with the previous secret is accepted', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'rot1');
  const previous = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: PREVIOUS_WEBHOOK_SECRET });
  const accepted = await app.post(paymentHook(previous, 'payment.captured', 'order_TESTrot1', 'pay_TESTrot1', 'captured'));
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json, { result: 'applied' });
  assert.equal((await app.orderRow('order_TESTrot1')).status, 'paid');
});

test('duplicate webhook: same event id again answers duplicate; same body under a new event id answers duplicate; one payment_events row; status unchanged', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'dup1');
  const hook = paymentHook(app.stub, 'payment.captured', 'order_TESTdup1', 'pay_TESTdup1', 'captured', { eventId: 'evt_TESTdup1' });
  assert.deepEqual((await app.post(hook)).json, { result: 'applied' });
  const before = await app.orderRow('order_TESTdup1');
  assert.equal(before.status, 'paid');
  assert.deepEqual((await app.post(hook)).json, { result: 'duplicate' });
  const sameBodyNewId = { rawBody: hook.rawBody, headers: { ...hook.headers, 'x-razorpay-event-id': 'evt_TESTdup1_other' } };
  assert.deepEqual((await app.post(sameBodyNewId)).json, { result: 'duplicate' });
  // A different body under the first event id also hits the event-id key.
  const otherBodySameId = paymentHook(app.stub, 'payment.authorized', 'order_TESTdup1', 'pay_TESTdup1', 'authorized', { eventId: 'evt_TESTdup1' });
  assert.deepEqual((await app.post(otherBodySameId)).json, { result: 'duplicate' });
  assert.equal((await app.eventRows()).length, 1);
  assert.deepEqual(await app.orderRow('order_TESTdup1'), before);
  assert.equal(await app.metricCount('applied'), 1);
  assert.equal(await app.metricCount('duplicate'), 3);
});

test('out of order: payment.captured and order.paid in any order end paid with identical order rows', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'ooo1');
  await app.createOrder(app.worldB, 'ooo2');
  const forward = [
    paymentHook(app.stub, 'payment.authorized', 'order_TESTooo1', 'pay_TESTooo1', 'authorized'),
    paymentHook(app.stub, 'payment.captured', 'order_TESTooo1', 'pay_TESTooo1', 'captured'),
    orderPaidHook(app.stub, 'order_TESTooo1', 'pay_TESTooo1'),
  ];
  const reversed = [
    orderPaidHook(app.stub, 'order_TESTooo2', 'pay_TESTooo2'),
    paymentHook(app.stub, 'payment.captured', 'order_TESTooo2', 'pay_TESTooo2', 'captured'),
    paymentHook(app.stub, 'payment.authorized', 'order_TESTooo2', 'pay_TESTooo2', 'authorized'),
  ];
  for (const hook of forward) assert.equal((await app.post(hook)).status, 200);
  for (const hook of reversed) assert.equal((await app.post(hook)).status, 200);
  const first = await app.orderRow('order_TESTooo1');
  const second = await app.orderRow('order_TESTooo2');
  assert.equal(first.status, 'paid');
  assert.equal(first.payment_id, 'pay_TESTooo1');
  assert.equal(second.payment_id, 'pay_TESTooo2');
  const comparable = ({ household_id: _household, payment_id: _payment, ...rest }) => rest;
  assert.deepEqual(comparable(second), comparable(first));
  // No extra capture is counted: every fact names the same payment.
  assert.equal(await app.metricCount('extra_capture'), 0);
});

test('late payment.failed after paid changes nothing', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'late1');
  assert.equal((await app.post(paymentHook(app.stub, 'payment.captured', 'order_TESTlate1', 'pay_TESTlate1', 'captured'))).status, 200);
  const before = await app.orderRow('order_TESTlate1');
  assert.equal(before.status, 'paid');
  for (const paymentId of ['pay_TESTlate1', 'pay_TESTlate2']) {
    const late = await app.post(paymentHook(app.stub, 'payment.failed', 'order_TESTlate1', paymentId, 'failed'));
    assert.equal(late.status, 200);
  }
  assert.deepEqual(await app.orderRow('order_TESTlate1'), before);
  assert.equal((await app.eventRows()).length, 3);
  assert.equal(await app.metricCount('extra_capture'), 0);
});

test('amount mismatch: answers mismatch, fact stored, status unchanged', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'mis1');
  await app.createOrder(app.worldB, 'mis2');
  // A first, correct attempt, so "unchanged" means unchanged from a state a payment already reached.
  assert.equal((await app.post(paymentHook(app.stub, 'payment.authorized', 'order_TESTmis1', 'pay_TESTmis1', 'authorized'))).status, 200);
  const before = await app.orderRow('order_TESTmis1');
  assert.equal(before.status, 'attempted');
  const wrongAmount = await app.post(paymentHook(app.stub, 'payment.captured', 'order_TESTmis1', 'pay_TESTmis1', 'captured', { amount: 100 }));
  assert.equal(wrongAmount.status, 200);
  assert.deepEqual(wrongAmount.json, { result: 'mismatch' });
  const wrongCurrency = await app.post(orderPaidHook(app.stub, 'order_TESTmis2', 'pay_TESTmis2', { currency: 'USD' }));
  assert.deepEqual(wrongCurrency.json, { result: 'mismatch' });
  assert.deepEqual(await app.orderRow('order_TESTmis1'), before);
  const second = await app.orderRow('order_TESTmis2');
  assert.notEqual(second.status, 'paid');
  assert.equal(second.payment_id, null);
  const stored = await app.db.one("SELECT amount_paise, event_type FROM payment_events WHERE event_type = 'payment.captured'");
  assert.deepEqual({ ...stored, amount_paise: Number(stored.amount_paise) }, { amount_paise: 100, event_type: 'payment.captured' });
  assert.equal(await app.metricCount('mismatch'), 2);
});

test('extra capture: second captured payment on a paid order is recorded, counted once as extra_capture and logged with ids only; replay counts nothing; order stays paid', opts, async t => {
  const lines = [];
  const logger = createLogger({ level: 'debug', destination: { write: line => lines.push(String(line)) } });
  const app = await startPaymentApp(t, { logger });
  const order = await app.createOrder(app.worldA, 'ext1');
  assert.equal((await app.post(paymentHook(app.stub, 'payment.captured', 'order_TESText1', 'pay_TESText1', 'captured'))).status, 200);
  const paid = await app.orderRow('order_TESText1');
  const second = paymentHook(app.stub, 'payment.captured', 'order_TESText1', 'pay_TESText2', 'captured');
  assert.deepEqual((await app.post(second)).json, { result: 'applied' });
  assert.equal(await app.metricCount('extra_capture'), 1);
  assert.equal(await app.extraCaptureCount('webhook'), 1);
  const warned = app.warns.filter(entry => entry.code === 'PAYMENT_EXTRA_CAPTURE');
  assert.equal(warned.length, 1);
  assert.deepEqual(Object.keys(warned[0]).sort(), ['code', 'event', 'orderRowId', 'paymentId']);
  assert.equal(warned[0].orderRowId, order.id);
  assert.equal(warned[0].paymentId, 'pay_TESText2');
  // The real logger keeps both ids on the line: nothing is dropped by its field allow-list.
  const logged = lines.map(line => JSON.parse(line)).filter(entry => entry.event === 'payment_extra_capture');
  assert.equal(logged.length, 1);
  // The row id (sp_ + 32 hex) is a long mixed token, so the logger's value scrubber (redact.js) masks it: the key survives, the value does not.
  // The provider payment id is short and survives whole, which is what an operator needs to find the order.
  assert.ok(Object.hasOwn(logged[0], 'orderRowId'));
  assert.notEqual(logged[0].orderRowId, null);
  assert.equal(logged[0].paymentId, 'pay_TESText2');
  assert.equal(logged[0].droppedFields ?? 0, 0);
  // Ids only: no amount, e-mail, contact or VPA on the line.
  assert.deepEqual(Object.keys(logged[0]).filter(key => /amount|email|contact|vpa/i.test(key)), []);
  assert.ok(!lines.join('\n').includes(CANARY_EMAIL));
  // Replay of the same body, and an order.paid for the same extra payment under a new event id: nothing more is counted.
  assert.deepEqual((await app.post(second)).json, { result: 'duplicate' });
  assert.equal((await app.post(orderPaidHook(app.stub, 'order_TESText1', 'pay_TESText2'))).status, 200);
  assert.equal(await app.metricCount('extra_capture'), 1);
  assert.equal(app.warns.filter(entry => entry.code === 'PAYMENT_EXTRA_CAPTURE').length, 1);
  assert.deepEqual(await app.orderRow('order_TESText1'), paid);
  assert.equal(await countOf(app.db, "SELECT count(*) AS n FROM payment_events WHERE payment_id = 'pay_TESText2'"), 2);
});

test('replay after erasure: the retained fact makes the same signed body a duplicate, and an orphan older than 30 days is still purged', opts, async t => {
  const app = await startPaymentApp(t);
  const erasable = await seedErasureWorld(app.fresh.handle.pool, app.fresh.services, 'z');
  const order = await app.createOrder({ household: erasable.household, adult: erasable.adult }, 'era1');
  await app.fresh.handle.pool.query(
    "INSERT INTO payment_events (id, provider_event_id, event_type, source, order_id, received_at) VALUES ('pe-old-orphan', 'evt_TESTold', 'order.paid', 'webhook', 'order_TESTghost', '2026-01-01T00:00:00.000Z')");
  const hook = paymentHook(app.stub, 'payment.captured', 'order_TESTera1', 'pay_TESTera1', 'captured');
  assert.deepEqual((await app.post(hook)).json, { result: 'applied' });
  // The first webhook already purged the old orphan (it runs after every apply).
  assert.equal(await countOf(app.db, "SELECT count(*) AS n FROM payment_events WHERE id = 'pe-old-orphan'"), 0);
  await app.services.erasure.eraseHousehold({ householdId: erasable.household, actor: { type: 'adult_user', id: erasable.adult }, reason: 'data_subject_request' });
  // Migration 093: erasure keeps the order and its facts (detached from the adult) for the retention period.
  const kept = await app.db.one('SELECT household_id, adult_id, erased_at, retain_until FROM policy_slot_payments WHERE id = ?', [order.id]);
  assert.equal(kept.household_id, erasable.household);
  assert.equal(kept.adult_id, null);
  assert.ok(kept.erased_at);
  assert.equal(await countOf(app.db, 'SELECT count(*) AS n FROM payment_events WHERE order_id = ?', ['order_TESTera1']), 1);
  assert.deepEqual((await app.post(hook)).json, { result: 'duplicate' });
  assert.equal(await countOf(app.db, 'SELECT count(*) AS n FROM payment_events WHERE order_id = ?', ['order_TESTera1']), 1);
  // An orphan older than 30 days is purged by the next accepted webhook (the trigger agrees: its age is checked against the database clock).
  await app.fresh.handle.pool.query(
    "INSERT INTO payment_events (id, provider_event_id, event_type, source, order_id, received_at) VALUES ('pe-old-orphan2', 'evt_TESTold2', 'order.paid', 'webhook', 'order_TESTghost2', '2026-01-02T00:00:00.000Z')");
  await app.createOrder(app.worldA, 'era2');
  assert.equal((await app.post(paymentHook(app.stub, 'payment.authorized', 'order_TESTera2', 'pay_TESTera2', 'authorized'))).status, 200);
  assert.equal(await countOf(app.db, "SELECT count(*) AS n FROM payment_events WHERE id = 'pe-old-orphan2'"), 0);
  assert.equal(await countOf(app.db, "SELECT count(*) AS n FROM payment_events WHERE order_id = 'order_TESTera1'"), 1);
});

test('capture after erasure: a late payment.captured on an erased unpaid order is applied and extends retention to the financial year end plus 8 years', opts, async t => {
  const app = await startPaymentApp(t);
  const erasable = await seedErasureWorld(app.fresh.handle.pool, app.fresh.services, 'y');
  const order = await app.createOrder({ household: erasable.household, adult: erasable.adult }, 'lateera');
  await app.services.erasure.eraseHousehold({ householdId: erasable.household, actor: { type: 'adult_user', id: erasable.adult }, reason: 'data_subject_request' });
  const erased = await app.db.one('SELECT status, erased_at, retain_until FROM policy_slot_payments WHERE id = ?', [order.id]);
  assert.equal(erased.status, 'created');
  assert.equal(erased.retain_until, expectedUnpaidRetainUntil(erased.erased_at), 'an unpaid erased order is kept 30 days');
  assert.deepEqual((await app.post(paymentHook(app.stub, 'payment.captured', 'order_TESTlateera', 'pay_TESTlateera', 'captured'))).json, { result: 'applied' });
  const paid = await app.db.one('SELECT status, paid_at, paid_recorded_at, erased_at, retain_until, adult_id FROM policy_slot_payments WHERE id = ?', [order.id]);
  assert.equal(paid.status, 'paid');
  assert.equal(paid.adult_id, null);
  assert.equal(paid.erased_at, erased.erased_at, 'erased_at never moves');
  assert.equal(paid.retain_until, expectedPaidRetainUntil(paid.paid_at, paid.paid_recorded_at, paid.erased_at));
  assert.ok(paid.retain_until > erased.retain_until, 'retention only grows');
});

test("unauthorized household: a webhook can never attach a payment to a household other than the order row's (payload notes naming household B are ignored)", opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'hh1');
  await app.createOrder(app.worldB, 'hh2');
  const hook = app.stub.signedWebhook('payment.captured', {
    payment: { entity: paymentEntity('order_TESThh1', 'pay_TESThh1', 'captured', { extra: {
      notes: { household_id: app.worldB.household, householdId: app.worldB.household, order_id: 'order_TESThh2' }, household_id: app.worldB.household,
    } }) },
  });
  assert.deepEqual((await app.post(hook)).json, { result: 'applied' });
  const orderA = await app.orderRow('order_TESThh1');
  assert.equal(orderA.status, 'paid');
  assert.equal(orderA.household_id, app.worldA.household);
  assert.equal((await app.orderRow('order_TESThh2')).status, 'created');
  const events = await app.eventRows();
  assert.equal(events.length, 1);
  assert.equal(events[0].household_id, app.worldA.household);
  assert.equal(await countOf(app.db, 'SELECT count(*) AS n FROM payment_events WHERE household_id = ?', [app.worldB.household]), 0);
});

test('guard: a foreign browser Origin is 403; no Origin with a PUBLIC_HOSTS host is accepted', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'grd1');
  const hook = paymentHook(app.stub, 'payment.captured', 'order_TESTgrd1', 'pay_TESTgrd1', 'captured');
  const foreign = await app.post(hook, { origin: 'https://evil.example.invalid' });
  assert.equal(foreign.status, 403);
  assert.equal((await app.eventRows()).length, 0);
  const unknownHost = await app.post(hook, { host: 'other.example.invalid' });
  assert.equal(unknownHost.status, 403);
  const accepted = await app.post(hook, { host: 'pay.example.invalid' });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json, { result: 'applied' });
});

test('body: signed body without order_id answers 400 WEBHOOK_BODY_INVALID; an event type outside the subscribed set answers ignored, stores no row and calls onWarn PAYMENT_EVENT_IGNORED with the event type only', opts, async t => {
  const lines = [];
  const logger = createLogger({ level: 'debug', destination: { write: line => lines.push(String(line)) } });
  const app = await startPaymentApp(t, { logger });
  await app.createOrder(app.worldA, 'bod1');
  const withoutOrder = paymentEntity('order_TESTbod1', 'pay_TESTbod1', 'captured');
  delete withoutOrder.order_id;
  const invalid = await app.post(app.stub.signedWebhook('payment.captured', { payment: { entity: withoutOrder } }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, 'WEBHOOK_BODY_INVALID');
  // Signed but not JSON, and signed JSON with a bad amount: the same refusal.
  const signedText = app.stub.signedWebhook('x', {});
  const notJson = Buffer.from('not json at all');
  const { createHmac } = await import('node:crypto');
  const notJsonHook = { rawBody: notJson, headers: { ...signedText.headers, 'x-razorpay-signature': createHmac('sha256', WEBHOOK_SECRET).update(notJson).digest('hex') } };
  assert.equal((await app.post(notJsonHook)).json.error.code, 'WEBHOOK_BODY_INVALID');
  const badAmount = await app.post(paymentHook(app.stub, 'payment.captured', 'order_TESTbod1', 'pay_TESTbod1', 'captured', { amount: 12.5 }));
  assert.equal(badAmount.json.error.code, 'WEBHOOK_BODY_INVALID');
  assert.equal(await app.metricCount('body_invalid'), 3);
  assert.equal((await app.eventRows()).length, 0);

  const ignored = await app.post(app.stub.signedWebhook('payment.downtime.started', { payment: { downtime: { entity: { id: 'down_TEST1', method: 'upi' } } } }));
  assert.equal(ignored.status, 200);
  assert.deepEqual(ignored.json, { result: 'ignored' });
  assert.equal((await app.eventRows()).length, 0);
  const warned = app.warns.filter(entry => entry.code === 'PAYMENT_EVENT_IGNORED');
  assert.equal(warned.length, 1);
  assert.deepEqual(Object.keys(warned[0]).sort(), ['code', 'eventType', 'event'].sort());
  assert.equal(warned[0].eventType, 'payment.downtime.started');
  assert.equal(await app.metricCount('ignored'), 1);
  // The real logger keeps the event type on the ignored line; a value outside the shape is dropped, not written.
  const ignoredLines = lines.map(line => JSON.parse(line)).filter(entry => entry.event === 'payment_event_ignored');
  assert.equal(ignoredLines.length, 1);
  assert.equal(ignoredLines[0].eventType, 'payment.downtime.started');
  logger.log('info', 'payment_event_ignored', { eventType: 'Bad Event!' });
  const badLine = lines.map(line => JSON.parse(line)).filter(entry => entry.event === 'payment_event_ignored').at(-1);
  assert.ok(badLine.eventType === undefined || badLine.eventType === null);
  assert.ok(!lines.at(-1).includes('Bad Event!'));
  assert.deepEqual(parseRazorpayEvent({ event: 'payment.downtime.started' }), { ignored: true, eventType: 'payment.downtime.started' });
});

test('privacy: email, contact and vpa canaries in the body appear in no stored column and no log line', opts, async t => {
  const lines = [];
  const logger = createLogger({ level: 'debug', destination: { write: line => lines.push(String(line)) } });
  const app = await startPaymentApp(t, { logger });
  await app.createOrder(app.worldA, 'prv1');
  for (const hook of [
    paymentHook(app.stub, 'payment.authorized', 'order_TESTprv1', 'pay_TESTprv1', 'authorized'),
    paymentHook(app.stub, 'payment.failed', 'order_TESTprv1', 'pay_TESTprv0', 'failed'),
    orderPaidHook(app.stub, 'order_TESTprv1', 'pay_TESTprv1'),
    paymentHook(app.stub, 'payment.captured', 'order_TESTprv1', 'pay_TESTprv2', 'captured'),
    // S13: refund and dispute bodies that carry the personal canaries (payer detail on the payment, free text and evidence on the dispute).
    app.stub.signedWebhook('refund.processed', {
      refund: { entity: { id: 'rfnd_TESTprv1', payment_id: 'pay_TESTprv1', amount: 100, currency: 'INR', status: 'processed', notes: { email: CANARY_EMAIL }, receipt: CANARY_CONTACT } },
      payment: { entity: paymentEntity('order_TESTprv1', 'pay_TESTprv1', 'captured') },
    }),
    app.stub.signedWebhook('payment.dispute.created', {
      dispute: { entity: { id: 'disp_TESTprv1', payment_id: 'pay_TESTprv1', amount: AMOUNT, currency: 'INR', status: 'open', phase: 'chargeback', reason_code: CANARY_EMAIL, comments: CANARY_CONTACT } },
      payment: { entity: paymentEntity('order_TESTprv1', 'pay_TESTprv1', 'captured') },
      evidence: { summary: CANARY_VPA, supporting_documents: [{ id: 'doc_canary', url: 'https://canary-evidence.invalid/x' }] },
    }),
  ]) assert.equal((await app.post(hook)).status, 200);
  // Refused requests are logged too: a bad signature and a bad body.
  const forged = paymentHook(app.stub, 'payment.captured', 'order_TESTprv1', 'pay_TESTprv3', 'captured');
  await app.post({ rawBody: forged.rawBody, headers: { ...forged.headers, 'x-razorpay-signature': 'a'.repeat(64) } });
  const canaries = [CANARY_EMAIL, CANARY_CONTACT, CANARY_VPA, '0000000099', 'canary-', 'doc_canary'];
  const stored = JSON.stringify([await app.eventRows(), await app.db.many('SELECT * FROM policy_slot_payments')]);
  const logged = [...lines, JSON.stringify(app.warns)].join('\n');
  assert.ok(lines.length > 0, 'the logger saw the requests');
  for (const canary of canaries) {
    assert.ok(!stored.includes(canary), `stored column holds ${canary}`);
    assert.ok(!logged.includes(canary), `log line holds ${canary}`);
  }
});

test('concurrency: two different events for one order delivered at once both apply and the final status is correct', opts, async t => {
  const app = await startPaymentApp(t);
  for (let round = 1; round <= 4; round += 1) {
    const orderId = `order_TESTcon${round}`;
    await app.createOrder(round % 2 ? app.worldA : app.worldB, `con${round}`, { planId: `plan_con${round}` });
    const paymentId = `pay_TESTcon${round}`;
    const [captured, orderPaid] = await Promise.all([
      app.post(paymentHook(app.stub, 'payment.captured', orderId, paymentId, 'captured')),
      app.post(orderPaidHook(app.stub, orderId, paymentId)),
    ]);
    assert.deepEqual([captured.json, orderPaid.json], [{ result: 'applied' }, { result: 'applied' }], `round ${round}`);
    const row = await app.orderRow(orderId);
    assert.equal(row.status, 'paid');
    assert.equal(row.payment_id, paymentId);
    assert.equal(await countOf(app.db, 'SELECT count(*) AS n FROM payment_events WHERE order_id = ?', [orderId]), 2);
  }
  // A capture racing a failure on the same order: the capture always wins.
  await app.createOrder(app.worldA, 'conmix', { planId: 'plan_conmix' });
  const [failed, captured] = await Promise.all([
    app.post(paymentHook(app.stub, 'payment.failed', 'order_TESTconmix', 'pay_TESTconmix0', 'failed')),
    app.post(paymentHook(app.stub, 'payment.captured', 'order_TESTconmix', 'pay_TESTconmix1', 'captured')),
  ]);
  assert.equal(failed.status, 200);
  assert.equal(captured.status, 200);
  assert.equal((await app.orderRow('order_TESTconmix')).status, 'paid');
  assert.equal(await app.metricCount('extra_capture'), 0);
});

test('database down: insertEvent failing with DATABASE_UNAVAILABLE answers 503', opts, async t => {
  let failing = true;
  const app = await startPaymentApp(t, {
    wrapServices: ({ services, db, repository, razorpayClient, clock, warns }) => {
      const broken = Object.create(repository);
      broken.insertEvent = async (...args) => {
        // The error the database layer really throws on a refused connection: the driver error, marked by db.js and classified by errors.js.
        if (failing) throw classifyDatabaseError(markDatabaseError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })));
        return repository.insertEvent(...args);
      };
      const applier = createPaymentApplier({ database: db, repository: broken, clock });
      const paymentWebhook = createPaymentWebhookService({
        applier, repository: broken, database: db, client: razorpayClient, env: { PAYMENTS_ENABLED: 'true', RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET }, clock,
        onWarn: (code, fields = {}) => warns.push({ code, ...fields }),
      });
      return { ...services, paymentWebhook };
    },
  });
  await app.createOrder(app.worldA, 'dbd1');
  const hook = paymentHook(app.stub, 'payment.captured', 'order_TESTdbd1', 'pay_TESTdbd1', 'captured');
  const down = await app.post(hook);
  assert.equal(down.status, 503);
  assert.equal(down.json.error.code, 'DATABASE_UNAVAILABLE');
  assert.equal((await app.eventRows()).length, 0);
  assert.equal((await app.orderRow('order_TESTdbd1')).status, 'created');
  // Razorpay redelivers the same body: once the database is back it applies.
  failing = false;
  assert.deepEqual((await app.post(hook)).json, { result: 'applied' });
  assert.equal((await app.orderRow('order_TESTdbd1')).status, 'paid');
});

// ---- Refund, dispute and chargeback facts (migration 094): recorded, never acted on ----

const refundHook = (app, event, key, overrides = {}) => app.stub.signedRefundWebhook(event, {
  orderId: `order_TEST${key}`, paymentId: `pay_TEST${key}`, refundId: `rfnd_TEST${key}`, amountPaise: AMOUNT, ...overrides }, overrides.eventId ? { eventId: overrides.eventId } : {});
const disputeHook = (app, event, key, overrides = {}) => app.stub.signedDisputeWebhook(event, {
  orderId: `order_TEST${key}`, paymentId: `pay_TEST${key}`, disputeId: `disp_TEST${key}`, amountPaise: AMOUNT, ...overrides }, overrides.eventId ? { eventId: overrides.eventId } : {});
async function paidOrder(app, key, world = app.worldA) {
  await app.createOrder(world, key);
  assert.deepEqual((await app.post(paymentHook(app.stub, 'payment.captured', `order_TEST${key}`, `pay_TEST${key}`, 'captured'))).json, { result: 'applied' });
  return world;
}

test('S1: a processed full refund makes the order refunded and the household loses the slot', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'rf1');
  assert.equal((await app.slotCounts(world)).paid, 1);
  const refunded = await app.post(refundHook(app, 'refund.processed', 'rf1'));
  assert.deepEqual(refunded.json, { result: 'applied' });
  const row = await app.orderRow('order_TESTrf1');
  assert.equal(row.status, 'refunded');
  assert.equal(row.status_rank, 2);
  assert.equal(row.refunded_paise, AMOUNT);
  assert.ok(row.reversed_at);
  assert.equal((await app.slotCounts(world)).paid, 0);
  assert.equal(await app.reversalCount('refund'), 1);
  assert.equal(app.warns.filter(entry => entry.code === 'PAYMENT_REFUND_RECORDED').length, 1);
});

test('S2: a partial refund answers applied (not mismatch), keeps the order paid and the slot, and records the amount', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'rf2');
  const partial = await app.post(refundHook(app, 'refund.processed', 'rf2', { amountPaise: 9900 }));
  assert.deepEqual(partial.json, { result: 'applied' });
  const row = await app.orderRow('order_TESTrf2');
  assert.equal(row.status, 'paid');
  assert.equal(row.refunded_paise, 9900);
  assert.equal(row.reversed_at, null);
  assert.equal((await app.slotCounts(world)).paid, 1);
  assert.equal(await app.metricCount('mismatch'), 0);
  assert.equal(await app.metricCount('extra_capture'), 0);
});

test('S3: a refund of another payment id on a paid order leaves it paid and the slot counted', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'rf3');
  assert.deepEqual((await app.post(paymentHook(app.stub, 'payment.captured', 'order_TESTrf3', 'pay_TESTrf3x', 'captured'))).json, { result: 'applied' });
  await app.post(refundHook(app, 'refund.processed', 'rf3', { paymentId: 'pay_TESTrf3x', paymentIdOnRefund: 'pay_TESTrf3x', refundId: 'rfnd_TESTrf3x' }));
  const row = await app.orderRow('order_TESTrf3');
  assert.equal(row.status, 'paid');
  assert.equal(row.refunded_paise, 0);
  assert.equal((await app.slotCounts(world)).paid, 1);
});

test('S4: dispute.created excludes the slot while open; dispute.won counts it again and the status stays paid', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'ds4');
  assert.deepEqual((await app.post(disputeHook(app, 'payment.dispute.created', 'ds4'))).json, { result: 'applied' });
  let row = await app.orderRow('order_TESTds4');
  assert.equal(row.status, 'paid');
  assert.equal(row.dispute_state, 'open');
  assert.equal((await app.slotCounts(world)).paid, 0, 'an open dispute takes the slot out of the count');
  assert.equal(await app.reversalCount('dispute_open'), 1);
  assert.equal(app.warns.filter(entry => entry.code === 'PAYMENT_DISPUTE_OPENED').length, 1);
  assert.deepEqual((await app.post(disputeHook(app, 'payment.dispute.won', 'ds4', { status: 'won' }))).json, { result: 'applied' });
  row = await app.orderRow('order_TESTds4');
  assert.equal(row.status, 'paid');
  assert.equal(row.dispute_state, 'won');
  assert.equal((await app.slotCounts(world)).paid, 1);
});

test('a dispute that closes without a loss ends closed and the slot counts again; closed with a lost status is a chargeback', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'cl1');
  await app.post(disputeHook(app, 'payment.dispute.created', 'cl1'));
  assert.equal((await app.slotCounts(world)).paid, 0);
  await app.post(disputeHook(app, 'payment.dispute.closed', 'cl1', { status: 'closed' }));
  const row = await app.orderRow('order_TESTcl1');
  assert.equal(row.status, 'paid');
  assert.equal(row.dispute_state, 'closed');
  assert.equal((await app.slotCounts(world)).paid, 1);
  const worldB = await paidOrder(app, 'cl2', app.worldB);
  await app.post(disputeHook(app, 'payment.dispute.created', 'cl2'));
  await app.post(disputeHook(app, 'payment.dispute.closed', 'cl2', { status: 'lost' }));
  const lost = await app.orderRow('order_TESTcl2');
  assert.equal(lost.status, 'charged_back');
  assert.equal(lost.dispute_state, 'lost');
  assert.equal((await app.slotCounts(worldB)).paid, 0);
});

test('operator log lines: refund and dispute facts reach the real logger with order row id and payment id only', opts, async t => {
  const lines = [];
  const logger = createLogger({ level: 'debug', destination: { write: line => lines.push(String(line)) } });
  const app = await startPaymentApp(t, { logger });
  await paidOrder(app, 'lg1');
  await app.post(refundHook(app, 'refund.processed', 'lg1', { amountPaise: 100 }));
  await app.post(disputeHook(app, 'payment.dispute.created', 'lg1'));
  await app.post(disputeHook(app, 'payment.dispute.lost', 'lg1', { status: 'lost' }));
  const parsed = lines.map(line => JSON.parse(line));
  for (const event of ['payment_refund_recorded', 'payment_dispute_opened', 'payment_dispute_lost']) {
    const found = parsed.filter(entry => entry.event === event);
    assert.equal(found.length, 1, event);
    // As for payment_extra_capture: the logger's value scrubber masks the long row id (the key survives); the short payment id stays whole.
    assert.ok(Object.hasOwn(found[0], 'orderRowId'), event);
    assert.equal(found[0].paymentId, 'pay_TESTlg1', event);
    assert.equal(found[0].droppedFields ?? 0, 0, event);
    assert.deepEqual(Object.keys(found[0]).filter(key => /amount|email|contact|vpa|evidence/i.test(key)), [], event);
  }
});

test('S5: dispute created then lost, and lost then created, end on the same charged_back row', opts, async t => {
  const app = await startPaymentApp(t);
  const worldOne = await paidOrder(app, 'ds5a');
  await paidOrder(app, 'ds5b', app.worldB);
  await app.post(disputeHook(app, 'payment.dispute.created', 'ds5a'));
  await app.post(disputeHook(app, 'payment.dispute.lost', 'ds5a', { status: 'lost' }));
  await app.post(disputeHook(app, 'payment.dispute.lost', 'ds5b', { status: 'lost' }));
  await app.post(disputeHook(app, 'payment.dispute.created', 'ds5b'));
  const [one, two] = [await app.orderRow('order_TESTds5a'), await app.orderRow('order_TESTds5b')];
  for (const row of [one, two]) {
    assert.equal(row.status, 'charged_back');
    assert.equal(row.status_rank, 2);
    assert.equal(row.dispute_state, 'lost');
  }
  assert.equal((await app.slotCounts(worldOne)).paid, 0);
  assert.equal(await app.reversalCount('dispute_lost'), 2);
});

test('S6: a redelivered refund is a duplicate and changes nothing; two refunds of 9950 each make the order refunded', opts, async t => {
  const app = await startPaymentApp(t);
  await paidOrder(app, 'rf6');
  const first = refundHook(app, 'refund.processed', 'rf6', { amountPaise: 9950, eventId: 'evt_TESTrf6' });
  assert.deepEqual((await app.post(first)).json, { result: 'applied' });
  assert.deepEqual((await app.post(first)).json, { result: 'duplicate' });
  // Same body under a new event id still hits the body hash key.
  assert.deepEqual((await app.post({ rawBody: first.rawBody, headers: { ...first.headers, 'x-razorpay-event-id': 'evt_TESTrf6new' } })).json, { result: 'duplicate' });
  let row = await app.orderRow('order_TESTrf6');
  assert.equal(row.status, 'paid');
  assert.equal(row.refunded_paise, 9950);
  assert.deepEqual((await app.post(refundHook(app, 'refund.processed', 'rf6', { amountPaise: 9950, refundId: 'rfnd_TESTrf6b' }))).json, { result: 'applied' });
  row = await app.orderRow('order_TESTrf6');
  assert.equal(row.status, 'refunded');
  assert.equal(row.refunded_paise, 19900);
  assert.equal(await app.reversalCount('refund'), 2, 'a duplicate is not announced again');
});

test('S7: refund and dispute facts on an unpaid order are stored, change nothing and never make it failed', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'un7');
  assert.deepEqual((await app.post(paymentHook(app.stub, 'payment.authorized', 'order_TESTun7', 'pay_TESTun7', 'authorized'))).json, { result: 'applied' });
  const before = await app.orderRow('order_TESTun7');
  assert.equal(before.status, 'attempted');
  await app.post(refundHook(app, 'refund.processed', 'un7', { status: 'failed' }));
  await app.post(disputeHook(app, 'payment.dispute.created', 'un7', { status: 'failed' }));
  await app.post(disputeHook(app, 'payment.dispute.lost', 'un7', { status: 'lost' }));
  const after = await app.orderRow('order_TESTun7');
  assert.equal(after.status, 'attempted');
  assert.equal(after.attempted_at, before.attempted_at);
  assert.equal(after.refunded_paise, 0);
  assert.equal(after.dispute_state, null);
  assert.equal((await app.eventRows()).filter(row => row.event_type.startsWith('refund.') || row.event_type.startsWith('payment.dispute.')).length, 3);
  // A fresh created order with only reversal facts stays created.
  await app.createOrder(app.worldB, 'un7b');
  await app.post(refundHook(app, 'refund.processed', 'un7b', { status: 'failed' }));
  assert.equal((await app.orderRow('order_TESTun7b')).status, 'created');
});

test('S8: a refund fact that arrives before the capture gives the same final state as in order', opts, async t => {
  const app = await startPaymentApp(t);
  await app.createOrder(app.worldA, 'ro8');
  await app.post(refundHook(app, 'refund.processed', 'ro8'));
  assert.equal((await app.orderRow('order_TESTro8')).status, 'created');
  await app.post(paymentHook(app.stub, 'payment.captured', 'order_TESTro8', 'pay_TESTro8', 'captured'));
  const row = await app.orderRow('order_TESTro8');
  assert.equal(row.status, 'refunded');
  assert.equal(row.refunded_paise, AMOUNT);
  assert.equal((await app.slotCounts(app.worldA)).paid, 0);
});

test('S9: a refund or dispute whose entity payment id differs from the payment entity answers 400 WEBHOOK_BODY_INVALID and stores nothing', opts, async t => {
  const app = await startPaymentApp(t);
  await paidOrder(app, 'bad9');
  const before = (await app.eventRows()).length;
  for (const hook of [
    refundHook(app, 'refund.processed', 'bad9', { paymentIdOnRefund: 'pay_TESTother' }),
    app.stub.signedWebhook('payment.dispute.created', {
      dispute: { entity: { id: 'disp_TESTbad9', payment_id: 'pay_TESTother', amount: AMOUNT, currency: 'INR', status: 'open' } },
      payment: { entity: paymentEntity('order_TESTbad9', 'pay_TESTbad9', 'captured') },
    }),
  ]) {
    const refused = await app.post(hook);
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error.code, 'WEBHOOK_BODY_INVALID');
  }
  assert.equal((await app.eventRows()).length, before);
  assert.equal((await app.orderRow('order_TESTbad9')).status, 'paid');
});

test('S10: an unrelated event type is still ignored', opts, async t => {
  const app = await startPaymentApp(t);
  const ignored = await app.post(app.stub.signedWebhook('payment.downtime.started', { payment: { downtime: { entity: { id: 'down_TEST1' } } } }));
  assert.deepEqual(ignored.json, { result: 'ignored' });
  assert.equal((await app.eventRows()).length, 0);
});

test('every refund and dispute event name from the Razorpay docs is stored as a fact; only the deciding ones change the order', opts, async t => {
  const app = await startPaymentApp(t);
  const names = [...REFUND_EVENT_TYPES, ...DISPUTE_EVENT_TYPES];
  assert.deepEqual([...names].sort(), [
    'payment.dispute.action_required', 'payment.dispute.closed', 'payment.dispute.created', 'payment.dispute.lost', 'payment.dispute.under_review', 'payment.dispute.won',
    'refund.created', 'refund.failed', 'refund.processed', 'refund.speed_changed',
  ]);
  for (const [index, eventName] of names.entries()) {
    const key = `nm${index}`;
    await paidOrder(app, key, index % 2 ? app.worldB : app.worldA);
    const hook = eventName.startsWith('refund.') ? refundHook(app, eventName, key, { amountPaise: 100 }) : disputeHook(app, eventName, key, { status: 'open' });
    const result = await app.post(hook);
    assert.equal(result.status, 200, eventName);
    assert.ok((await app.eventRows()).some(row => row.event_type === eventName && row.order_id === `order_TEST${key}`), `${eventName} stored`);
    assert.notEqual((await app.orderRow(`order_TEST${key}`)).status, 'failed', eventName);
  }
});

test('S14: parseRazorpayEvent accepts every subscribed type from the exported set and never throws on a valid body', () => {
  const payment = { id: 'pay_TEST1', order_id: 'order_TEST1', amount: AMOUNT, currency: 'INR', status: 'captured', captured: true };
  for (const eventType of SUBSCRIBED_EVENT_TYPES) {
    const payload = eventType.startsWith('refund.')
      ? { refund: { entity: { id: 'rfnd_TEST1', payment_id: 'pay_TEST1', amount: 100, currency: 'INR', status: 'processed' } }, payment: { entity: payment } }
      : eventType.startsWith('payment.dispute.')
        ? { dispute: { entity: { id: 'disp_TEST1', payment_id: 'pay_TEST1', amount: AMOUNT, currency: 'INR', status: 'open', phase: 'chargeback' } }, payment: { entity: payment } }
        : { payment: { entity: payment }, order: { entity: { id: 'order_TEST1', amount: AMOUNT, currency: 'INR' } } };
    const parsed = parseRazorpayEvent({ event: eventType, payload });
    assert.equal(parsed.ignored, undefined, eventType);
    assert.equal(parsed.eventType, eventType);
    assert.equal(parsed.orderId, 'order_TEST1');
    assert.equal(parsed.paymentId, 'pay_TEST1');
    if (eventType.startsWith('refund.')) assert.equal(parsed.providerObjectId, 'rfnd_TEST1');
    if (eventType.startsWith('payment.dispute.')) assert.equal(parsed.providerObjectId, 'disp_TEST1');
  }
  // Only the allowlisted keys come out: no evidence, reason text, e-mail, contact or VPA.
  const parsed = parseRazorpayEvent({ event: 'payment.dispute.created', payload: {
    dispute: { entity: { id: 'disp_TEST1', payment_id: 'pay_TEST1', amount: 1, currency: 'INR', status: 'open', reason_code: CANARY_EMAIL } },
    payment: { entity: { ...payment, email: CANARY_EMAIL, contact: CANARY_CONTACT, vpa: CANARY_VPA } }, evidence: { summary: CANARY_VPA } } });
  assert.deepEqual(Object.keys(parsed).sort(), ['amountPaise', 'currency', 'errorCode', 'eventType', 'orderId', 'paymentId', 'providerObjectId', 'providerStatus']);
  assert.ok(!JSON.stringify(parsed).includes('canary'));
  // A refund of a payment that was never captured is kept as a fact but marked so it cannot count.
  const auto = parseRazorpayEvent({ event: 'refund.processed', payload: {
    refund: { entity: { id: 'rfnd_TEST1', payment_id: 'pay_TEST1', amount: AMOUNT, currency: 'INR', status: 'processed' } }, payment: { entity: { ...payment, captured: false } } } });
  assert.equal(auto.providerStatus, 'uncaptured');
});

test('an auto-refund of an uncaptured payment is a fact only: the order and the slot are unchanged', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'un9');
  const auto = await app.post(refundHook(app, 'refund.processed', 'un9', { captured: false }));
  assert.deepEqual(auto.json, { result: 'applied' });
  const row = await app.orderRow('order_TESTun9');
  assert.equal(row.status, 'paid');
  assert.equal(row.refunded_paise, 0);
  assert.equal((await app.slotCounts(world)).paid, 1);
  assert.equal(await app.reversalCount('refund'), 0, 'an uncaptured auto-refund is not an operator signal');
});

test('an unknown dispute status is stored but never changes slot counting', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'uk1');
  assert.deepEqual((await app.post(disputeHook(app, 'payment.dispute.created', 'uk1', { status: 'brand_new_status' }))).json, { result: 'applied' });
  const row = await app.orderRow('order_TESTuk1');
  assert.equal(row.status, 'paid');
  assert.equal(row.dispute_state, null);
  assert.equal((await app.slotCounts(world)).paid, 1);
  assert.equal((await app.eventRows()).filter(entry => entry.event_type === 'payment.dispute.created').length, 1);
});

test('a refund for an unknown order is kept as an orphan and announces nothing; a dispute for an unknown order is kept and pages', opts, async t => {
  const app = await startPaymentApp(t);
  assert.deepEqual((await app.post(refundHook(app, 'refund.processed', 'orph1'))).json, { result: 'orphan' });
  assert.equal(await app.reversalCount('refund'), 0);
  assert.equal(app.warns.filter(entry => String(entry.code).startsWith('PAYMENT_REFUND')).length, 0);
  // Dispute with a payment entity but an unknown order: stored as an orphan, metric and warn raised.
  assert.deepEqual((await app.post(disputeHook(app, 'payment.dispute.created', 'orph2'))).json, { result: 'orphan' });
  assert.equal(await app.reversalCount('dispute_open'), 1);
  assert.equal(app.warns.filter(entry => entry.code === 'PAYMENT_DISPUTE_OPENED' && entry.paymentId === 'pay_TESTorph2').length, 1);
  assert.deepEqual((await app.post(disputeHook(app, 'payment.dispute.lost', 'orph2', { status: 'lost' }))).json, { result: 'orphan' });
  assert.equal(await app.reversalCount('dispute_lost'), 1);
  // A redelivery is a duplicate and pages nothing more.
  const again = disputeHook(app, 'payment.dispute.created', 'orph3');
  await app.post(again);
  assert.deepEqual((await app.post(again)).json, { result: 'duplicate' });
  assert.equal(await app.reversalCount('dispute_open'), 2);
});

test('the service never calls Razorpay for a refund or dispute: no outgoing request is made while facts are recorded', opts, async t => {
  const app = await startPaymentApp(t);
  await paidOrder(app, 'nc1');
  const callsBefore = app.stub.calls.length;
  await app.post(refundHook(app, 'refund.processed', 'nc1'));
  await app.post(disputeHook(app, 'payment.dispute.created', 'nc1'));
  assert.equal(app.stub.calls.length, callsBefore);
});

test('a dispute body without a payment entity is matched to its order by payment id and recorded; a payment id that disagrees is still 400', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'np1');
  const bare = (event, status, paymentId = 'pay_TESTnp1', disputeId = 'disp_TESTnp1') => app.stub.signedWebhook(event, {
    dispute: { entity: { id: disputeId, entity: 'dispute', payment_id: paymentId, amount: AMOUNT, currency: 'INR', status, phase: 'chargeback' } },
  });
  assert.deepEqual((await app.post(bare('payment.dispute.created', 'open'))).json, { result: 'applied' });
  assert.equal((await app.orderRow('order_TESTnp1')).dispute_state, 'open');
  assert.equal((await app.slotCounts(world)).paid, 0);
  assert.equal(await app.reversalCount('dispute_open'), 1);
  assert.deepEqual((await app.post(bare('payment.dispute.lost', 'lost'))).json, { result: 'applied' });
  assert.equal((await app.orderRow('order_TESTnp1')).status, 'charged_back');
  // The stored fact carries the order id found from the payment id.
  assert.ok((await app.eventRows()).some(row => row.event_type === 'payment.dispute.created' && row.order_id === 'order_TESTnp1'));
  // A payment id nobody knows: nothing to attach to, answered orphan, nothing stored.
  const before = (await app.eventRows()).length;
  const openedBefore = await app.reversalCount('dispute_open');
  assert.deepEqual((await app.post(bare('payment.dispute.created', 'open', 'pay_TESTunknown', 'disp_TESTnp2'))).json, { result: 'orphan' });
  assert.equal((await app.eventRows()).length, before);
  assert.equal(await app.reversalCount('dispute_open'), openedBefore + 1, 'an unplaceable dispute still pages');
  assert.equal(app.warns.filter(entry => entry.code === 'PAYMENT_DISPUTE_OPENED' && entry.paymentId === 'pay_TESTunknown').length, 1);
  assert.equal(app.warns.filter(entry => entry.code === 'PAYMENT_EVENT_IGNORED').length, 0);
  // A payment entity that disagrees with the dispute's payment id stays 400.
  const mismatch = await app.post(app.stub.signedWebhook('payment.dispute.created', {
    dispute: { entity: { id: 'disp_TESTnp3', payment_id: 'pay_TESTother', amount: AMOUNT, currency: 'INR', status: 'open' } },
    payment: { entity: paymentEntity('order_TESTnp1', 'pay_TESTnp1', 'captured') },
  }));
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json.error.code, 'WEBHOOK_BODY_INVALID');
  // A refund still needs its payment entity.
  const refundWithout = await app.post(app.stub.signedWebhook('refund.processed', { refund: { entity: { id: 'rfnd_TESTnp1', payment_id: 'pay_TESTnp1', amount: 100, currency: 'INR', status: 'processed' } } }));
  assert.equal(refundWithout.status, 400);
});

test('two disputes on one payment: the slot stays out while the second is open, even after the first was won (HTTP path)', opts, async t => {
  const app = await startPaymentApp(t);
  const world = await paidOrder(app, 'md1');
  await app.post(disputeHook(app, 'payment.dispute.created', 'md1', { disputeId: 'disp_TESTmd1a' }));
  await app.post(disputeHook(app, 'payment.dispute.won', 'md1', { disputeId: 'disp_TESTmd1a', status: 'won' }));
  assert.equal((await app.slotCounts(world)).paid, 1);
  await app.post(disputeHook(app, 'payment.dispute.created', 'md1', { disputeId: 'disp_TESTmd1b' }));
  assert.equal((await app.orderRow('order_TESTmd1')).dispute_state, 'open');
  assert.equal((await app.slotCounts(world)).paid, 0);
  await app.post(disputeHook(app, 'payment.dispute.lost', 'md1', { disputeId: 'disp_TESTmd1b', status: 'lost_final' }));
  assert.equal((await app.orderRow('order_TESTmd1')).status, 'charged_back');
});
