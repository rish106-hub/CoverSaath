// Slot purchase over HTTP: create is idempotent, verify goes through the shared apply path, and the order status
// lookup is owner only. Real PostgreSQL, real household sessions, the in-memory Razorpay stub (no network, no live key).
// It exists so a double tap can never create two charges, verify and the webhook cannot disagree, and another household can never see or
// change a household's order. Synthetic data only (order_TEST..., pay_TEST..., secrets containing "not-real"). Needs PostgreSQL (TEST_DATABASE_URL).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { testTempRoot as tmpdir } from './support/temp-root.mjs';
import { insert } from './support/postgres-fixtures.mjs';
import { createRazorpayStub } from './support/razorpay-stub.mjs';
import { createApiServer } from '../src/server/server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { createRazorpayClient } from '../src/integrations/index.js';

const opts = postgresTestOptions();
const KEY_SECRET = 'stub-secret-not-real';
const WEBHOOK_SECRET = 'stub-webhook-not-real';
const BOOTSTRAP_TOKEN = 'coversaath-payment-create-bootstrap-token-0001';
// Built from parts at runtime so no committed line looks like a real key id.
const TEST_KEY_ID = ['rzp', 'test', 'SYNTH1'].join('_');
const NOW = new Date('2026-11-27T10:00:00.000Z');
const AMOUNT = 19900;
const OPEN_ORDERS = 'SELECT count(*) AS n FROM policy_slot_payments WHERE household_id = ? AND status_rank = 0 AND superseded_at IS NULL';

async function startApp(t, { env: envOverrides = {} } = {}) {
  const fresh = await freshDatabase(t);
  const { db } = fresh;
  const directory = mkdtempSync(join(tmpdir(), 'coversaath-payment-create-'));
  const serviceEnv = {
    KNOWVIA_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, PAYMENTS_ENABLED: 'true', RAZORPAY_KEY_ID: TEST_KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET, ...envOverrides,
  };
  const stub = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET });
  const razorpayClient = createRazorpayClient({ env: serviceEnv, fetchImpl: stub.fetchImpl });
  const warns = [];
  const services = createBackendServices(db, { env: serviceEnv, clock: () => NOW, razorpayClient, onWarn: event => warns.push(event) });
  const appEnv = {
    KNOWVIA_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, DOCUMENT_STORAGE_PATH: join(directory, 'documents'),
    DOCUMENT_ENCRYPTION_KEY_BASE64: randomBytes(32).toString('base64'), PUBLIC_HOSTS: 'pay.example.invalid',
  };
  const server = createApiServer({
    database: db, env: appEnv, backendServices: services,
    documentScanner: { mode: 'clamd', async scan() { return { status: 'clean' }; }, async ping() { return true; } },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const port = server.address().port;

  const send = (method, path, { token = null, body = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const request = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { ...(payload ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: response.statusCode, json, text });
      });
    });
    request.on('error', reject);
    if (payload) request.write(payload);
    request.end();
  });

  // A real household and owner session. `full` adds two active, unconfirmed policy schedules (a slot is a confirmed holding, and uploads not yet confirmed count against the free slot), so a payment is needed.
  const household = async (name, { full = true } = {}) => {
    const identity = await send('POST', '/api/v1/households', { token: BOOTSTRAP_TOKEN, body: { displayName: `${name} household`, owner: { displayName: `${name} owner` } } });
    assert.equal(identity.status, 201);
    const world = { householdId: identity.json.household.id, adultId: identity.json.owner.id, memberId: identity.json.ownerMember.id, token: identity.json.session.token };
    if (full) {
      const key = `${name}-fill`;
      const pool = fresh.handle.pool;
      await insert(pool, 'consent_grants', { id: `consent-${key}`, household_id: world.householdId, subject_adult_id: world.adultId });
      await insert(pool, 'service_cases', { id: `case-${key}`, household_id: world.householdId, subject_member_id: world.memberId, opened_by_adult_id: world.adultId });
      await insert(pool, 'document_uploads', {
        id: `document-${key}`, household_id: world.householdId, case_id: `case-${key}`, uploaded_by_adult_id: world.adultId, consent_grant_id: `consent-${key}`,
      });
      await insert(pool, 'document_uploads', {
        id: `document-${key}-2`, household_id: world.householdId, case_id: `case-${key}`, uploaded_by_adult_id: world.adultId, consent_grant_id: `consent-${key}`,
      });
    }
    return world;
  };
  const slots = world => `/api/v1/households/${world.householdId}/policy-slots`;
  const create = (world, body = null, headers = {}) => send('POST', `${slots(world)}/orders`, { token: world.token, body, headers });
  const verify = (world, body) => send('POST', `${slots(world)}/verify`, { token: world.token, body });
  const orderCalls = () => stub.calls.filter(call => call.method === 'POST' && call.path === '/v1/orders');
  const count = async (sql, params = []) => Number((await db.one(sql, params)).n);
  // A signed webhook goes out as raw bytes (send() would re-serialise the body and break the signature).
  const webhook = hook => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/v1/payments/razorpay/webhook', headers: hook.headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject);
    request.end(hook.rawBody);
  });
  // One series of the bootstrap-only metrics scrape, or 0 when the series has not been counted yet.
  const metric = async series => {
    const scraped = await send('GET', '/api/v1/metrics', { token: BOOTSTRAP_TOKEN });
    const line = scraped.text.split('\n').find(row => row.startsWith(series));
    return line ? Number(line.split(' ').at(-1)) : 0;
  };
  return { db, pool: fresh.handle.pool, stub, warns, webhook, services, send, household, slots, create, verify, orderCalls, count, metric };
}

test('create: double tap answers 201 then 200 reused with the same orderId and one Razorpay call', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('double');
  const first = await app.create(a);
  assert.equal(first.status, 201);
  assert.deepEqual({ ...first.json, orderId: 'x' }, { orderId: 'x', amountPaise: AMOUNT, currency: 'INR', keyId: TEST_KEY_ID, planId: 'policy_slot', reused: false });
  const second = await app.create(a);
  assert.equal(second.status, 200);
  assert.equal(second.json.reused, true);
  assert.equal(second.json.orderId, first.json.orderId);
  assert.equal(app.orderCalls().length, 1);
  assert.equal(await app.count(OPEN_ORDERS, [a.householdId]), 1);
});

test('create: a concurrent create waits past a slow provider answer, reuses the order and never answers 503', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('slow-provider');
  // Longer than the pool's 5 s lock timeout, shorter than the 10 s provider timeout.
  app.stub.delayNext(6000);
  const [one, two] = await Promise.all([app.create(a), app.create(a)]);
  assert.ok([200, 201].includes(one.status) && [200, 201].includes(two.status), `${one.status} ${two.status}`);
  assert.equal(one.json.orderId, two.json.orderId);
  assert.equal(app.orderCalls().length, 1);
  assert.equal(await app.count(OPEN_ORDERS, [a.householdId]), 1);
});

test('create: two concurrent creates leave one open order row and both answers carry the same orderId', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('concurrent');
  const [one, two] = await Promise.all([app.create(a), app.create(a)]);
  assert.ok([200, 201].includes(one.status) && [200, 201].includes(two.status));
  assert.equal(one.json.orderId, two.json.orderId);
  // One tap waits for the other's lock and reuses its order: Razorpay saw exactly one order create.
  assert.equal(app.orderCalls().length, 1);
  assert.equal(one.json.reused === false && two.json.reused === false, false, 'at most one answer is a fresh order');
  assert.equal(await app.count(OPEN_ORDERS, [a.householdId]), 1);
  assert.equal(await app.count('SELECT count(*) AS n FROM policy_slot_payments WHERE household_id = ?', [a.householdId]), 1);
});

test('verify: a second captured payment on a paid order warns PAYMENT_EXTRA_CAPTURE once, and the webhook for it does not warn again', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('extra');
  const { json: { orderId } } = await app.create(a);
  const payA = app.stub.pay(orderId);
  const payB = app.stub.pay(orderId);
  assert.equal((await app.verify(a, { orderId, paymentId: payA.paymentId, signature: payA.signature })).json.paid, true);
  assert.equal(app.warns.filter(entry => entry.code === 'PAYMENT_EXTRA_CAPTURE').length, 0);
  const extra = await app.verify(a, { orderId, paymentId: payB.paymentId, signature: payB.signature });
  assert.equal(extra.status, 200);
  assert.equal(extra.json.paid, true);
  const warned = app.warns.filter(entry => entry.code === 'PAYMENT_EXTRA_CAPTURE');
  assert.equal(warned.length, 1);
  // Ids only: no amount, e-mail or contact.
  assert.deepEqual(Object.keys(warned[0]).sort(), ['code', 'event', 'orderRowId', 'paymentId']);
  assert.equal(warned[0].paymentId, payB.paymentId);
  // The extra capture is counted by where it was seen, so an alert can fire on it.
  assert.equal(await app.metric('payment_extra_captures_total{source="checkout"}'), 1);
  const hook = app.stub.signedWebhook('payment.captured', {
    payment: { entity: { id: payB.paymentId, entity: 'payment', amount: AMOUNT, currency: 'INR', status: 'captured', order_id: orderId } },
  });
  assert.equal((await app.webhook(hook)).status, 200);
  assert.equal(app.warns.filter(entry => entry.code === 'PAYMENT_EXTRA_CAPTURE').length, 1);
  assert.equal(await app.metric('payment_extra_captures_total{source="checkout"}'), 1);
  assert.equal(await app.metric('payment_extra_captures_total{source="webhook"}'), 0, 'the webhook for an extra capture verify already counted is not counted again');
  assert.equal((await app.db.one('SELECT status FROM policy_slot_payments WHERE order_id = ?', [orderId])).status, 'paid');
});

test('create: empty body uses the default plan; unknown planId is 400 PAYMENT_PLAN_UNKNOWN; POLICY_SLOT_PRICE_PAISE set to 100 is ignored', opts, async t => {
  const app = await startApp(t, { env: { POLICY_SLOT_PRICE_PAISE: '100' } });
  const a = await app.household('plan');
  const unknown = await app.create(a, { planId: 'gold_plan' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.error.code, 'PAYMENT_PLAN_UNKNOWN');
  const inherited = await app.create(a, { planId: 'constructor' });
  assert.equal(inherited.json.error.code, 'PAYMENT_PLAN_UNKNOWN');
  assert.equal(app.orderCalls().length, 0);
  const empty = await app.create(a);
  assert.equal(empty.status, 201);
  assert.equal(empty.json.planId, 'policy_slot');
  assert.equal(empty.json.amountPaise, AMOUNT);
  assert.equal(JSON.parse(app.orderCalls()[0].body).amount, AMOUNT);
  const slot = await app.send('GET', app.slots(a), { token: a.token });
  assert.equal(slot.json.pricePaise, AMOUNT);
});

test('create: slot free answers 409 POLICY_SLOT_AVAILABLE with no Razorpay call', opts, async t => {
  const app = await startApp(t);
  const free = await app.household('free', { full: false });
  const refused = await app.create(free);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error.code, 'POLICY_SLOT_AVAILABLE');
  assert.equal(app.orderCalls().length, 0);
  assert.equal(await app.count('SELECT count(*) AS n FROM policy_slot_payments WHERE household_id = ?', [free.householdId]), 0);
});

test('create: the receipt sent equals the local row id (sp_ + 32 hex)', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('receipt');
  const created = await app.create(a);
  const receipt = JSON.parse(app.orderCalls()[0].body).receipt;
  assert.match(receipt, /^sp_[0-9a-f]{32}$/);
  const row = await app.db.one('SELECT id FROM policy_slot_payments WHERE household_id = ? AND order_id = ?', [a.householdId, created.json.orderId]);
  assert.equal(row.id, receipt);
});

test('create: provider timeout answers 502 PAYMENT_PROVIDER_UNAVAILABLE and stores no row', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('timeout');
  // The connection drops after the request is sent, the same outcome the adapter maps for an unanswered request, without a 10 s wait.
  app.stub.failNext('reset-after-send');
  const failed = await app.create(a);
  assert.equal(failed.status, 502);
  assert.equal(failed.json.error.code, 'PAYMENT_PROVIDER_UNAVAILABLE');
  assert.equal(await app.count('SELECT count(*) AS n FROM policy_slot_payments WHERE household_id = ?', [a.householdId]), 0);
  assert.equal((await app.create(a)).status, 201, 'a retry after the failure works');
});

test('create: an orphan fact for the new order id is adopted and the status derived', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('orphan');
  // The provider id of the first stub order is known in advance: the webhook for it "arrives" before the order row exists.
  const orderId = 'order_stub000001';
  const orphan = await app.services.paymentApplier.applyFact({
    match: { orderId },
    fact: { providerEventId: 'evt_TESTorphan1', eventType: 'payment.captured', source: 'webhook', orderId, paymentId: 'pay_TESTorphan1', amountPaise: AMOUNT, currency: 'INR' },
  });
  assert.equal(orphan.result, 'orphan');
  const created = await app.create(a);
  assert.equal(created.json.orderId, orderId);
  const row = await app.db.one('SELECT status, payment_id FROM policy_slot_payments WHERE order_id = ?', [orderId]);
  assert.equal(row.status, 'paid');
  assert.equal(row.payment_id, 'pay_TESTorphan1');
  assert.equal(await app.count('SELECT count(*) AS n FROM payment_events WHERE order_id = ? AND household_id = ? AND order_row_id IS NOT NULL', [orderId, a.householdId]), 1);
  const status = await app.send('GET', `${app.slots(a)}?orderId=${orderId}`, { token: a.token });
  assert.deepEqual(status.json.order, { orderId, status: 'paid', paid: true });
});

test('unauthorized household: status, create and verify with household B\'s token on household A answer 403 AUTH_HOUSEHOLD_MISMATCH and change no row', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('ua');
  const b = await app.household('ub');
  const created = await app.create(a);
  const before = await app.count('SELECT count(*) AS n FROM policy_slot_payments');
  const eventsBefore = await app.count('SELECT count(*) AS n FROM payment_events');
  // A household-bound session (JWT principal) is what carries a household id; the bearer principal of the HTTP helper is looked up by adult instead.
  const principal = { adultId: b.adultId, householdId: b.householdId, sessionKind: 'jwt' };
  const paid = app.stub.pay(created.json.orderId);
  const attempts = {
    status: () => app.services.policySlots.status({ principal, householdId: a.householdId }),
    create: () => app.services.policySlots.createOrder({ principal, householdId: a.householdId }),
    verify: () => app.services.policySlots.verify({ principal, householdId: a.householdId, orderId: created.json.orderId, paymentId: paid.paymentId, signature: paid.signature }),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    await assert.rejects(attempt(), { code: 'AUTH_HOUSEHOLD_MISMATCH', statusCode: 403 }, name);
  }
  // Over HTTP a bearer session of B on A's path is refused too (as a missing household), and nothing changes.
  for (const refused of [await app.send('GET', app.slots(a), { token: b.token }), await app.create({ ...a, token: b.token }), await app.verify({ ...a, token: b.token }, { orderId: created.json.orderId, ...paid })]) {
    assert.ok(refused.status === 403 || refused.status === 404, `status ${refused.status}`);
  }
  assert.equal(await app.count('SELECT count(*) AS n FROM policy_slot_payments'), before);
  assert.equal(await app.count('SELECT count(*) AS n FROM payment_events'), eventsBefore);
  assert.equal((await app.db.one('SELECT status FROM policy_slot_payments WHERE order_id = ?', [created.json.orderId])).status, 'created');
});

test('unauthorized household: verify of household B\'s order id through household A\'s path answers 404 PAYMENT_ORDER_NOT_FOUND', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('va');
  const b = await app.household('vb');
  const forB = await app.create(b);
  const paid = app.stub.pay(forB.json.orderId);
  const refused = await app.verify(a, { orderId: forB.json.orderId, paymentId: paid.paymentId, signature: paid.signature });
  assert.equal(refused.status, 404);
  assert.equal(refused.json.error.code, 'PAYMENT_ORDER_NOT_FOUND');
  assert.equal(await app.count('SELECT count(*) AS n FROM payment_events'), 0);
  assert.equal((await app.db.one('SELECT status FROM policy_slot_payments WHERE order_id = ?', [forB.json.orderId])).status, 'created');
});

test('verify: bad signature answers 400 and stores no fact; a repeat verify is a no-op (one checkout fact)', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('verify');
  const created = await app.create(a);
  const orderId = created.json.orderId;
  const paid = app.stub.pay(orderId);

  const bad = await app.verify(a, { orderId, paymentId: paid.paymentId, signature: 'f'.repeat(64) });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'PAYMENT_SIGNATURE_INVALID');
  assert.equal(await app.count('SELECT count(*) AS n FROM payment_events'), 0);

  // The client's amount is never read: the fact carries the stored order's amount.
  const good = await app.verify(a, { orderId, paymentId: paid.paymentId, signature: paid.signature, amountPaise: 1 });
  assert.equal(good.status, 200);
  assert.equal(good.json.paid, true);
  assert.equal(good.json.status, 'paid');
  assert.equal(good.json.allowed, 2);
  const repeat = await app.verify(a, { orderId, paymentId: paid.paymentId, signature: paid.signature });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.json.allowed, 2);
  const facts = await app.db.many("SELECT event_type, amount_paise FROM payment_events WHERE order_id = ? AND event_type = 'checkout.verified'", [orderId]);
  assert.equal(facts.length, 1);
  assert.equal(Number(facts[0].amount_paise), AMOUNT);

  // An order nobody paid reads paid: false, never a literal true.
  const other = await app.household('verify-other');
  const second = await app.create(other);
  const unpaid = await app.services.policySlots.status({ principal: { adultId: other.adultId }, householdId: other.householdId, orderId: second.json.orderId });
  assert.deepEqual(unpaid.order, { orderId: second.json.orderId, status: 'created', paid: false });
});

test('status: ?orderId= returns order {orderId, status, paid}; malformed is 400; another household\'s is 404', opts, async t => {
  const app = await startApp(t);
  const a = await app.household('sa');
  const b = await app.household('sb');
  const created = await app.create(a);
  const withOrder = await app.send('GET', `${app.slots(a)}?orderId=${created.json.orderId}`, { token: a.token });
  assert.equal(withOrder.status, 200);
  assert.deepEqual(withOrder.json.order, { orderId: created.json.orderId, status: 'created', paid: false });
  assert.equal(withOrder.json.pricePaise, AMOUNT);
  const without = await app.send('GET', app.slots(a), { token: a.token });
  assert.equal(without.json.order, null);
  const malformed = await app.send('GET', `${app.slots(a)}?orderId=bad%20id!`, { token: a.token });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'PAYMENT_ORDER_ID_INVALID');
  const foreign = await app.send('GET', `${app.slots(b)}?orderId=${created.json.orderId}`, { token: b.token });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.json.error.code, 'PAYMENT_ORDER_NOT_FOUND');
});

// Provider mode: a row minted or paid in test mode must never act as a live order or a live slot.
const LIVE_KEY_ID = ['rzp', 'live', 'SYNTH1'].join('_');
const LIVE_ENV = { RAZORPAY_MODE: 'live', RAZORPAY_KEY_ID: LIVE_KEY_ID };
const slotRow = (world, id, extra = {}) => ({
  id, household_id: world.householdId, adult_id: world.adultId, order_id: `order_TEST${id}`, plan_id: 'policy_slot', amount_paise: AMOUNT, ...extra,
});

test('create: an open test-mode order is superseded and a new live order is minted when the backend runs live', opts, async t => {
  const app = await startApp(t, { env: LIVE_ENV });
  const a = await app.household('modeswitch');
  await insert(app.pool, 'policy_slot_payments', slotRow(a, 'oldtest', { provider_mode: 'test' }));
  const created = await app.create(a);
  assert.equal(created.status, 201);
  assert.equal(created.json.reused, false);
  assert.notEqual(created.json.orderId, 'order_TESToldtest');
  assert.equal(app.orderCalls().length, 1);
  const old = await app.db.one('SELECT superseded_at FROM policy_slot_payments WHERE id = ?', ['oldtest']);
  assert.notEqual(old.superseded_at, null);
  const fresh = await app.db.one('SELECT provider_mode, superseded_at FROM policy_slot_payments WHERE order_id = ?', [created.json.orderId]);
  assert.deepEqual({ ...fresh }, { provider_mode: 'live', superseded_at: null });
});

test('create: a paid test-mode slot does not count as a slot in live mode, and a paid live slot does', opts, async t => {
  const app = await startApp(t, { env: LIVE_ENV });
  const a = await app.household('paidmode');
  await insert(app.pool, 'policy_slot_payments', slotRow(a, 'paidtest', { status: 'paid', payment_id: 'pay_TESTpaidtest', paid_at: '2026-11-27T09:00:00.000Z', provider_mode: 'test' }));
  assert.equal((await app.create(a)).status, 201, 'a test payment leaves the household needing a live payment');
  await insert(app.pool, 'policy_slot_payments', slotRow(a, 'paidlive', { plan_id: 'policy_slot_b', status: 'paid', payment_id: 'pay_TESTpaidlive', paid_at: '2026-11-27T09:00:00.000Z', provider_mode: 'live' }));
  const second = await app.create(a);
  assert.equal(second.status, 409);
  assert.equal(second.json.error.code, 'POLICY_SLOT_AVAILABLE');
});

test('status: a live backend with an incomplete live config still ignores paid test-mode slots', opts, async t => {
  const app = await startApp(t, { env: { ...LIVE_ENV, RAZORPAY_WEBHOOK_SECRET: '' } });
  const a = await app.household('incomplete');
  await insert(app.pool, 'policy_slot_payments', slotRow(a, 'paidtest2', { status: 'paid', payment_id: 'pay_TESTpaidtest2', paid_at: '2026-11-27T09:00:00.000Z', provider_mode: 'test' }));
  const summary = await app.services.policySlots.status({ principal: { adultId: a.adultId }, householdId: a.householdId });
  assert.equal(summary.allowed, 1);
  assert.equal(summary.canAdd, false);
});
