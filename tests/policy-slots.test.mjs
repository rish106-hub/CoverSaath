import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRazorpayClient } from '../src/integrations/index.js';
import { createPolicySlotService } from '../src/backend/services/policy-slot-service.js';

// Synthetic test credentials only: never a real key.
// Built from parts so no committed line looks like a real key id.
const testKeyId = ['rzp', 'test', 'synthetic'].join('_');
const env = { PAYMENTS_ENABLED: 'true', RAZORPAY_KEY_ID: testKeyId, RAZORPAY_KEY_SECRET: 'stub-secret-not-real' };
const sign = (orderId, paymentId, secret = env.RAZORPAY_KEY_SECRET) => createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
const principal = { adultId: 'a1' };
const access = { requireHousehold: async () => undefined };

// In-memory stand-in for the slot repository and the payment apply path: enough to prove the service rules without a database
// (the database behaviour is proven in tests/payment-create-order.test.mjs).
function memoryRepo({ used = 0, paid = 0 } = {}) {
  const rows = new Map();
  const state = { used, paid, unconfirmed: 0, schedules: new Set(), applied: [] };
  const open = () => [...rows.values()].find(row => row.status === 'created' && !row.supersededAt) ?? null;
  const repository = {
    counts: async () => ({ used: state.used, paid: state.paid }),
    unconfirmedCount: async () => state.unconfirmed,
    confirmedCount: async () => state.used,
    hasSchedule: async (_h, sha) => state.schedules.has(sha),
    findOrder: async (_h, orderId) => rows.get(orderId) ?? null,
    findOpenOrder: async () => open(),
    supersede: async (_h, id) => { for (const row of rows.values()) if (row.id === id) row.supersededAt = 'now'; return true; },
    insertOrder: async ({ id, orderId, amountPaise, currency, providerMode }) => {
      const winner = open();
      if (winner) return { order: winner, inserted: false };
      const order = { id, orderId, amountPaise, currency, status: 'created', paymentId: null, supersededAt: null, providerMode };
      rows.set(orderId, order);
      return { order, inserted: true };
    },
  };
  const applier = {
    adoptOrphansFor: async () => ({ adopted: 0 }),
    applyFact: async ({ match, fact }) => {
      state.applied.push(fact);
      const order = rows.get(match.orderId);
      if (order.status !== 'paid') { order.status = 'paid'; order.paymentId = fact.paymentId; state.paid++; }
      return { result: 'applied', order };
    },
  };
  return { ...repository, state, rows, applier };
}

test('razorpay: order POST uses basic auth and the paise amount; never sends the secret in the body', async () => {
  const calls = [];
  const client = createRazorpayClient({ env, fetchImpl: async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: 'order_ABC123', amount: 19900, currency: 'INR' }), { status: 200 }); } });
  const order = await client.createOrder({ amountPaise: 19900, receipt: 'slot-1' });
  assert.deepEqual(order, { orderId: 'order_ABC123', amountPaise: 19900, currency: 'INR' });
  assert.equal(calls[0].url, 'https://api.razorpay.com/v1/orders');
  assert.equal(calls[0].init.headers.authorization, `Basic ${Buffer.from(`${testKeyId}:stub-secret-not-real`).toString('base64')}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { amount: 19900, currency: 'INR', receipt: 'slot-1' });
  await assert.rejects(client.createOrder({ amountPaise: 99, receipt: 'x' }), { code: 'PAYMENT_AMOUNT_INVALID' });
});

test('razorpay: a refused key and a provider error are coded, not thrown raw', async () => {
  const at = status => createRazorpayClient({ env, fetchImpl: async () => new Response('{}', { status }) });
  await assert.rejects(at(401).createOrder({ amountPaise: 19900, receipt: 'r' }), { code: 'PAYMENT_PROVIDER_AUTH' });
  await assert.rejects(at(500).createOrder({ amountPaise: 19900, receipt: 'r' }), { code: 'PAYMENT_PROVIDER_ERROR' });
  await assert.rejects(createRazorpayClient({ env: {} }).createOrder({ amountPaise: 19900, receipt: 'r' }), { code: 'PAYMENTS_NOT_CONFIGURED' });
});

test('razorpay: signature is HMAC-SHA256 of order|payment; a wrong or malformed one fails', () => {
  const client = createRazorpayClient({ env });
  assert.equal(client.verifySignature({ orderId: 'order_A', paymentId: 'pay_B', signature: sign('order_A', 'pay_B') }), true);
  assert.equal(client.verifySignature({ orderId: 'order_A', paymentId: 'pay_C', signature: sign('order_A', 'pay_B') }), false);
  assert.equal(client.verifySignature({ orderId: 'order_A', paymentId: 'pay_B', signature: sign('order_A', 'pay_B', 'other') }), false);
  assert.equal(client.verifySignature({ orderId: 'order_A', paymentId: 'pay_B', signature: 'not-hex' }), false);
});

test('slots: first policy is free; a second needs a verified payment; a repeat of a held schedule is not a new policy', async () => {
  const repo = memoryRepo();
  const razorpay = createRazorpayClient({ env, fetchImpl: async () => new Response(JSON.stringify({ id: 'order_X1', amount: 19900, currency: 'INR' }), { status: 200 }) });
  const slots = createPolicySlotService({ repository: repo, access, env, client: razorpay, applier: repo.applier });
  await slots.assertCanAddSchedule({ householdId: 'h1', contentSha256: 'a'.repeat(64) });
  await assert.rejects(slots.createOrder({ principal, householdId: 'h1' }), { code: 'POLICY_SLOT_AVAILABLE', statusCode: 409 });
  repo.state.used = 1; repo.state.schedules.add('a'.repeat(64));
  await slots.assertCanAddSchedule({ householdId: 'h1', contentSha256: 'a'.repeat(64) });
  await assert.rejects(slots.assertCanAddSchedule({ householdId: 'h1', contentSha256: 'b'.repeat(64) }), { code: 'PAYMENT_REQUIRED', statusCode: 402 });

  const order = await slots.createOrder({ principal, householdId: 'h1' });
  assert.deepEqual(order, { orderId: 'order_X1', amountPaise: 19900, currency: 'INR', keyId: testKeyId, planId: 'policy_slot', reused: false });
  await assert.rejects(slots.verify({ principal, householdId: 'h1', orderId: 'order_X1', paymentId: 'pay_1', signature: sign('order_X1', 'pay_2') }), { code: 'PAYMENT_SIGNATURE_INVALID', statusCode: 400 });
  await assert.rejects(slots.verify({ principal, householdId: 'h1', orderId: 'order_X1', paymentId: '', signature: 'x' }), { code: 'PAYMENT_FIELDS_REQUIRED' });
  await assert.rejects(slots.verify({ principal, householdId: 'h1', orderId: 'order_NOPE', paymentId: 'pay_1', signature: sign('order_NOPE', 'pay_1') }), { code: 'PAYMENT_ORDER_NOT_FOUND' });
  assert.equal(repo.state.applied.length, 0, 'a refused verify applies no fact');
  const ok = await slots.verify({ principal, householdId: 'h1', orderId: 'order_X1', paymentId: 'pay_1', signature: sign('order_X1', 'pay_1') });
  assert.equal(ok.paid, true);
  assert.equal(ok.status, 'paid');
  assert.equal(ok.allowed, 2);
  assert.deepEqual(repo.state.applied[0], {
    providerEventId: 'checkout:pay_1', eventType: 'checkout.verified', source: 'checkout', orderId: 'order_X1', paymentId: 'pay_1', amountPaise: 19900, currency: 'INR',
  });
  await slots.assertCanAddSchedule({ householdId: 'h1', contentSha256: 'b'.repeat(64) });
  // A replay of the same verified payment is accepted once more and does not add a slot.
  assert.equal((await slots.verify({ principal, householdId: 'h1', orderId: 'order_X1', paymentId: 'pay_1', signature: sign('order_X1', 'pay_1') })).allowed, 2);
});

test('slots: off unless PAYMENTS_ENABLED is exactly true (no gate, order routes 503)', async () => {
  const slots = createPolicySlotService({ repository: memoryRepo({ used: 5 }), access, env: { ...env, PAYMENTS_ENABLED: 'yes' } });
  await slots.assertCanAddSchedule({ householdId: 'h1', contentSha256: 'c'.repeat(64) });
  await assert.rejects(slots.createOrder({ principal, householdId: 'h1' }), { code: 'PAYMENTS_DISABLED', statusCode: 503 });
});

test('slots: a transaction retry (serialization failure or deadlock) saves the same Razorpay order instead of minting a second one', async () => {
  const repo = memoryRepo({ used: 1 });
  const inserted = [];
  const insertOrder = repo.insertOrder;
  repo.insertOrder = async row => { inserted.push(row); return insertOrder(row); };
  let creates = 0;
  const razorpay = createRazorpayClient({ env, fetchImpl: async () => { creates += 1; return new Response(JSON.stringify({ id: `order_R${creates}`, amount: 19900, currency: 'INR' }), { status: 200 }); } });
  // Stand-in for db.transaction: the first attempt runs, is rolled back (its row is discarded) and the whole callback runs again,
  // as db.js does on 40001 or 40P01.
  const database = {
    async one() { return null; },
    async lock() {},
    async transaction(fn) {
      await fn();
      repo.rows.clear();
      return fn();
    },
  };
  const slots = createPolicySlotService({ repository: repo, access, env, client: razorpay, applier: repo.applier, database });
  const order = await slots.createOrder({ principal, householdId: 'h1' });
  assert.equal(creates, 1, 'one Razorpay order across both attempts');
  assert.equal(order.orderId, 'order_R1');
  assert.equal(order.reused, false);
  assert.equal(inserted.length, 2);
  assert.equal(inserted[0].id, inserted[1].id, 'the receipt row id is kept across the retry');
  assert.equal(inserted[1].orderId, 'order_R1');
});

test('slots: when another tap saved an open order between attempts, the retry answers that order as reused and saves nothing new', async () => {
  const repo = memoryRepo({ used: 1 });
  let creates = 0;
  const razorpay = createRazorpayClient({ env, fetchImpl: async () => { creates += 1; return new Response(JSON.stringify({ id: `order_M${creates}`, amount: 19900, currency: 'INR' }), { status: 200 }); } });
  const database = {
    async one() { return null; },
    async lock() {},
    async transaction(fn) {
      await fn();
      // The first attempt is rolled back; meanwhile another tap committed its own open order at the current price.
      repo.rows.clear();
      repo.rows.set('order_OTHER', { id: 'row-other', orderId: 'order_OTHER', amountPaise: 19900, currency: 'INR', status: 'created', paymentId: null, supersededAt: null, providerMode: 'test' });
      return fn();
    },
  };
  const slots = createPolicySlotService({ repository: repo, access, env, client: razorpay, applier: repo.applier, database });
  const order = await slots.createOrder({ principal, householdId: 'h1' });
  assert.equal(creates, 1);
  assert.equal(order.orderId, 'order_OTHER');
  assert.equal(order.reused, true);
  assert.deepEqual([...repo.rows.keys()], ['order_OTHER']);
});

test('slots: status answer paid follows the counting rule (paid and no open or lost dispute); refunded and charged_back are not paid', async () => {
  const repo = memoryRepo();
  const razorpay = createRazorpayClient({ env, fetchImpl: async () => new Response('{}', { status: 200 }) });
  const slots = createPolicySlotService({ repository: repo, access, env, client: razorpay, applier: repo.applier });
  const answers = [];
  for (const [status, disputeState, expected] of [
    ['paid', null, true], ['paid', 'won', true], ['paid', 'closed', true], ['paid', 'open', false], ['paid', 'lost', false],
    ['refunded', null, false], ['charged_back', 'lost', false], ['created', null, false], ['failed', null, false], ['attempted', null, false],
  ]) {
    repo.rows.set('order_S', { id: 'sp_1', orderId: 'order_S', amountPaise: 19900, currency: 'INR', status, disputeState, paymentId: null });
    const answer = await slots.status({ principal, householdId: 'h1', orderId: 'order_S' });
    answers.push([status, disputeState, answer.order.paid]);
    assert.equal(answer.order.status, status);
    assert.equal(answer.order.paid, expected, `${status}/${disputeState}`);
  }
  assert.equal(answers.length, 10);
  // An order row from before migration 094 has no dispute state at all and still counts when paid.
  repo.rows.set('order_S', { id: 'sp_1', orderId: 'order_S', amountPaise: 19900, currency: 'INR', status: 'paid', paymentId: 'pay_1' });
  assert.equal((await slots.status({ principal, householdId: 'h1', orderId: 'order_S' })).order.paid, true);
});

test('slots: canAdd is false once a refund or lost dispute takes the paid slot away (used = allowed)', async () => {
  const repo = memoryRepo({ used: 2, paid: 1 });
  const razorpay = createRazorpayClient({ env, fetchImpl: async () => new Response('{}', { status: 200 }) });
  const slots = createPolicySlotService({ repository: repo, access, env, client: razorpay, applier: repo.applier });
  assert.equal((await slots.status({ principal, householdId: 'h1' })).canAdd, false);
  repo.state.paid = 0;
  const reduced = await slots.status({ principal, householdId: 'h1' });
  assert.equal(reduced.allowed, 1);
  assert.equal(reduced.canAdd, false);
  await assert.rejects(slots.assertCanAddSchedule({ householdId: 'h1', contentSha256: 'c'.repeat(64) }), { code: 'PAYMENT_REQUIRED', statusCode: 402 });
});
