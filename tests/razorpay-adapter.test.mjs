// Razorpay adapter tests: test-key guard, loopback-only base URL, receipt rule, checkout and webhook signatures,
// response allowlist and secret hygiene. Every call goes to the in-memory stub; no network, no live key. Key ids are built from parts at
// runtime so no committed line looks like a real key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRazorpayClient, readRazorpayConfig } from '../src/integrations/index.js';
import { createRazorpayStub } from './support/razorpay-stub.mjs';

const KEY_SECRET = 'stub-secret-not-real';
const WEBHOOK_SECRET = 'stub-webhook-not-real';
const PREVIOUS_WEBHOOK_SECRET = 'stub-previous-not-real';
const testKeyId = ['rzp', 'test', 'SYNTH1'].join('_');
const liveKeyId = ['rzp', 'live', 'SYNTH1'].join('_');
const PREVIOUS_ENV = Object.freeze(Object.fromEntries([['RAZORPAY_WEBHOOK_SECRET_PREVIOUS', PREVIOUS_WEBHOOK_SECRET]]));
const RECEIPT = `sp_${'a'.repeat(32)}`;

const baseEnv = (extra = {}) => ({ RAZORPAY_KEY_ID: testKeyId, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET, ...extra });
const harness = (extraEnv = {}) => {
  const stub = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET });
  const client = createRazorpayClient({ env: baseEnv(extraEnv), fetchImpl: stub.fetchImpl });
  return { stub, client };
};
const sign = (secret, body) => createHmac('sha256', secret).update(body).digest('hex');

test('a live-prefixed key id leaves the adapter unconfigured with liveKeyRefused', async () => {
  let called = false;
  const client = createRazorpayClient({ env: baseEnv({ RAZORPAY_KEY_ID: liveKeyId }), fetchImpl: async () => { called = true; } });
  assert.equal(client.configured, false);
  assert.equal(client.liveKeyRefused, true);
  assert.equal(client.keyId, null);
  await assert.rejects(client.createOrder({ amountPaise: 19900, receipt: RECEIPT }), { code: 'PAYMENTS_NOT_CONFIGURED' });
  assert.equal(called, false);
  assert.equal(readRazorpayConfig(baseEnv({ RAZORPAY_KEY_ID: liveKeyId })), null);
});

test('a test key id configures the adapter and a missing secret does not', () => {
  const { client } = harness();
  assert.equal(client.configured, true);
  assert.equal(client.liveKeyRefused, false);
  assert.equal(client.keyId, testKeyId);
  assert.equal(createRazorpayClient({ env: { RAZORPAY_KEY_ID: testKeyId }, fetchImpl: async () => {} }).configured, false);
  assert.equal(createRazorpayClient({ env: {}, fetchImpl: async () => {} }).configured, false);
});

test('a non-loopback base URL leaves the adapter unconfigured', async () => {
  for (const url of ['https://api.razorpay.com', 'http://example.invalid:4317', 'http://127.0.0.1.evil.test:4317', 'https://127.0.0.1:4317', 'http://127.0.0.1', 'http://127.0.0.1:4317/v1']) {
    let called = false;
    const client = createRazorpayClient({ env: baseEnv({ RAZORPAY_API_BASE_URL: url }), fetchImpl: async () => { called = true; } });
    assert.equal(client.configured, false, url);
    await assert.rejects(client.fetchOrderPayments({ orderId: 'order_x1' }), { code: 'PAYMENTS_NOT_CONFIGURED' });
    assert.equal(called, false, url);
  }
});

test('a loopback base URL is used for the call, an empty one falls back to the default host', async () => {
  const seen = [];
  const record = async url => { seen.push(String(url)); return new Response(JSON.stringify({ id: 'order_a1', amount: 19900, currency: 'INR' }), { status: 200 }); };
  await createRazorpayClient({ env: baseEnv({ RAZORPAY_API_BASE_URL: 'http://127.0.0.1:4317' }), fetchImpl: record }).createOrder({ amountPaise: 19900, receipt: RECEIPT });
  await createRazorpayClient({ env: baseEnv({ RAZORPAY_API_BASE_URL: 'http://localhost:4317' }), fetchImpl: record }).createOrder({ amountPaise: 19900, receipt: RECEIPT });
  await createRazorpayClient({ env: baseEnv({ RAZORPAY_API_BASE_URL: '' }), fetchImpl: record }).createOrder({ amountPaise: 19900, receipt: RECEIPT });
  assert.deepEqual(seen, ['http://127.0.0.1:4317/v1/orders', 'http://localhost:4317/v1/orders', 'https://api.razorpay.com/v1/orders']);
});

test('createOrder returns only the allowlisted order fields', async () => {
  const { client, stub } = harness();
  const order = await client.createOrder({ amountPaise: 19900, receipt: RECEIPT });
  assert.deepEqual(Object.keys(order).sort(), ['amountPaise', 'currency', 'orderId']);
  assert.equal(order.amountPaise, 19900);
  assert.equal(order.currency, 'INR');
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].authenticated, true);
  assert.equal(JSON.parse(stub.calls[0].body).receipt, RECEIPT);
});

test('a receipt of 41 characters throws before fetch is called, and 40 is sent whole', async () => {
  const { client, stub } = harness();
  await assert.rejects(client.createOrder({ amountPaise: 19900, receipt: 'r'.repeat(41) }), { code: 'PAYMENT_PROVIDER_ERROR' });
  await assert.rejects(client.createOrder({ amountPaise: 19900, receipt: '' }), { code: 'PAYMENT_PROVIDER_ERROR' });
  assert.equal(stub.calls.length, 0);
  await client.createOrder({ amountPaise: 19900, receipt: 'r'.repeat(40) });
  assert.equal(JSON.parse(stub.calls[0].body).receipt.length, 40);
});

test('createOrder refuses a bad amount and maps provider failures to coded errors', async () => {
  const { client, stub } = harness();
  await assert.rejects(client.createOrder({ amountPaise: 99, receipt: RECEIPT }), { code: 'PAYMENT_AMOUNT_INVALID' });
  await assert.rejects(client.createOrder({ amountPaise: 199.5, receipt: RECEIPT }), { code: 'PAYMENT_AMOUNT_INVALID' });
  assert.equal(stub.calls.length, 0);
  stub.failNext('401');
  await assert.rejects(client.createOrder({ amountPaise: 19900, receipt: RECEIPT }), { code: 'PAYMENT_PROVIDER_AUTH' });
  stub.failNext('500');
  await assert.rejects(client.createOrder({ amountPaise: 19900, receipt: RECEIPT }), { code: 'PAYMENT_PROVIDER_ERROR' });
  stub.failNext('reset-after-send');
  await assert.rejects(client.createOrder({ amountPaise: 19900, receipt: RECEIPT }), { code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
  const calls = stub.calls.length;
  stub.failNext('500');
  await assert.rejects(client.createOrder({ amountPaise: 19900, receipt: RECEIPT }), { code: 'PAYMENT_PROVIDER_ERROR' });
  assert.equal(stub.calls.length, calls + 1, 'createOrder never retries');
});

test('a wrong key secret is refused by the stub as PAYMENT_PROVIDER_AUTH', async () => {
  const stub = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET });
  const client = createRazorpayClient({ env: baseEnv({ RAZORPAY_KEY_SECRET: 'other-secret-not-real' }), fetchImpl: stub.fetchImpl });
  await assert.rejects(client.createOrder({ amountPaise: 19900, receipt: RECEIPT }), { code: 'PAYMENT_PROVIDER_AUTH' });
  assert.equal(stub.calls[0].authenticated, false);
});

test('checkout signature: correct passes, wrong, malformed and swapped ids fail, and the old name is an alias', async () => {
  const { client, stub } = harness();
  const { orderId } = await client.createOrder({ amountPaise: 19900, receipt: RECEIPT });
  const { paymentId, signature } = stub.pay(orderId);
  assert.equal(client.verifyCheckoutSignature({ orderId, paymentId, signature }), true);
  assert.equal(client.verifySignature({ orderId, paymentId, signature }), true);
  assert.equal(client.verifyCheckoutSignature({ orderId, paymentId: 'pay_other1', signature }), false);
  assert.equal(client.verifyCheckoutSignature({ orderId, paymentId, signature: signature.toUpperCase() }), false);
  assert.equal(client.verifyCheckoutSignature({ orderId, paymentId, signature: signature.slice(0, 63) }), false);
  assert.equal(client.verifyCheckoutSignature({ orderId, paymentId, signature: sign('other-secret-not-real', `${orderId}|${paymentId}`) }), false);
  assert.equal(client.verifyCheckoutSignature({ orderId: 'bad id', paymentId, signature }), false);
});

test('webhook signature: correct, wrong secret, previous secret, uppercase hex, 63 characters, non-Buffer body and re-serialised body', () => {
  const { client } = harness(PREVIOUS_ENV);
  // Pretty-printed on purpose: parse + JSON.stringify would change these bytes.
  const rawBody = Buffer.from('{\n  "event": "payment.captured",\n  "payload": {}\n}');
  const good = sign(WEBHOOK_SECRET, rawBody);
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: good }), true);
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: sign(PREVIOUS_WEBHOOK_SECRET, rawBody) }), true, 'previous secret still accepted');
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: sign('other-secret-not-real', rawBody) }), false);
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: good.toUpperCase() }), false);
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: good.slice(0, 63) }), false);
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: `${good}0` }), false);
  assert.equal(client.verifyWebhookSignature({ rawBody: rawBody.toString('utf8'), signature: good }), false, 'string body');
  assert.equal(client.verifyWebhookSignature({ rawBody: new Uint8Array(rawBody), signature: good }), false, 'typed array body');
  const reserialised = Buffer.from(JSON.stringify(JSON.parse(rawBody.toString('utf8'))));
  assert.equal(client.verifyWebhookSignature({ rawBody: reserialised, signature: good }), false, 're-serialised body');
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: undefined }), false);
  assert.equal(client.verifyWebhookSignature(), false);
});

test('webhook signature: the previous secret is refused once removed, and no webhook secret means false', () => {
  const rawBody = Buffer.from('{"event":"order.paid"}');
  const withoutPrevious = harness().client;
  assert.equal(withoutPrevious.verifyWebhookSignature({ rawBody, signature: sign(PREVIOUS_WEBHOOK_SECRET, rawBody) }), false);
  const noSecret = createRazorpayClient({ env: { RAZORPAY_KEY_ID: testKeyId, RAZORPAY_KEY_SECRET: KEY_SECRET }, fetchImpl: async () => {} });
  assert.equal(noSecret.verifyWebhookSignature({ rawBody, signature: sign('', rawBody) }), false);
  assert.equal(noSecret.verifyWebhookSignature({ rawBody, signature: sign(KEY_SECRET, rawBody) }), false);
});

test('the stub signs webhooks the adapter accepts', () => {
  const { client, stub } = harness();
  const { rawBody, headers } = stub.signedWebhook('payment.captured', { payment: { entity: { id: 'pay_a1' } } }, { eventId: 'evt_fixed1' });
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: headers['x-razorpay-signature'] }), true);
  assert.equal(headers['x-razorpay-event-id'], 'evt_fixed1');
  assert.ok(Buffer.isBuffer(rawBody));
});

test('fetchOrderPayments returns only the four allowlisted fields and drops the email the stub injects', async () => {
  const { client, stub } = harness();
  const { orderId } = await client.createOrder({ amountPaise: 19900, receipt: RECEIPT });
  const { paymentId } = stub.pay(orderId);
  const payments = await client.fetchOrderPayments({ orderId });
  assert.deepEqual(payments, [{ paymentId, status: 'captured', amountPaise: 19900, currency: 'INR' }]);
  const serialised = JSON.stringify(payments);
  for (const leaked of ['email', 'contact', 'vpa', 'card', 'bank', 'synthetic@']) assert.equal(serialised.includes(leaked), false, leaked);
  assert.deepEqual(await createRazorpayClient({ env: baseEnv(), fetchImpl: async () => new Response(JSON.stringify({ entity: 'collection', count: 0, items: [] })) }).fetchOrderPayments({ orderId }), []);
});

test('fetchOrderPayments retries a 500 and a dropped connection twice, never a 401, and rejects a malformed item', async () => {
  const { client, stub } = harness();
  const { orderId } = await client.createOrder({ amountPaise: 19900, receipt: RECEIPT });
  stub.failNext('500');
  assert.deepEqual(await client.fetchOrderPayments({ orderId }), []);
  stub.failNext('reset-after-send');
  assert.deepEqual(await client.fetchOrderPayments({ orderId }), []);
  const before = stub.calls.length;
  stub.failNext('401');
  await assert.rejects(client.fetchOrderPayments({ orderId }), { code: 'PAYMENT_PROVIDER_AUTH' });
  assert.equal(stub.calls.length, before + 1, 'no retry on 401');
  await assert.rejects(client.fetchOrderPayments({ orderId: 'bad id' }), { code: 'PAYMENT_PROVIDER_ERROR' });

  let attempts = 0;
  const alwaysDown = createRazorpayClient({ env: baseEnv(), fetchImpl: async () => { attempts += 1; return new Response('x', { status: 500 }); } });
  await assert.rejects(alwaysDown.fetchOrderPayments({ orderId }), { code: 'PAYMENT_PROVIDER_ERROR' });
  assert.equal(attempts, 3, 'one try and two retries');

  for (const item of [{ id: 'pay_a1', amount: 'x', currency: 'INR', status: 'captured' }, { id: 'pay_a1', amount: 100, currency: 'INR', status: 'weird' }, { id: 'pay_a1', amount: 100, currency: 'INR', status: 'captured', order_id: 'order_other' }]) {
    const bad = createRazorpayClient({ env: baseEnv(), fetchImpl: async () => new Response(JSON.stringify({ items: [item] })) });
    await assert.rejects(bad.fetchOrderPayments({ orderId }), { code: 'PAYMENT_PROVIDER_ERROR' });
  }
});

test('the stub timeout kind never answers until the caller aborts', async () => {
  const { stub } = harness();
  stub.failNext('timeout');
  const controller = new AbortController();
  const pending = stub.fetchImpl('http://127.0.0.1:4317/v1/orders/order_x1/payments', { method: 'GET', headers: {}, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /aborted/);
  assert.throws(() => stub.failNext('418'), /Unknown stub failure kind/);
});

test('the stub serves only the order create and order payments routes', async () => {
  const { stub } = harness();
  const authorization = `Basic ${Buffer.from(`${testKeyId}:${KEY_SECRET}`).toString('base64')}`;
  for (const [method, path] of [['POST', '/v1/payments/pay_a1/capture'], ['GET', '/v1/orders'], ['DELETE', '/v1/orders/order_x1/payments']]) {
    const res = await stub.fetchImpl(`http://127.0.0.1:4317${path}`, { method, headers: { authorization }, body: method === 'POST' ? '{}' : undefined });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
});

test('no thrown error message and no recorded call log holds the key secret or the webhook secret', async () => {
  const { client, stub } = harness(PREVIOUS_ENV);
  const secrets = [KEY_SECRET, WEBHOOK_SECRET, PREVIOUS_WEBHOOK_SECRET, Buffer.from(`${testKeyId}:${KEY_SECRET}`).toString('base64')];
  const messages = [];
  const attempt = async fn => { try { await fn(); } catch (error) { messages.push(`${error.code} ${error.message}`, String(error.stack ?? '')); } };
  const { orderId } = await client.createOrder({ amountPaise: 19900, receipt: RECEIPT });
  for (const kind of ['401', '500', 'reset-after-send']) {
    stub.failNext(kind);
    await attempt(() => client.createOrder({ amountPaise: 19900, receipt: RECEIPT }));
    stub.failNext(kind);
    await attempt(() => client.fetchOrderPayments({ orderId }));
  }
  await attempt(() => client.createOrder({ amountPaise: 19900, receipt: 'r'.repeat(41) }));
  await attempt(() => client.createOrder({ amountPaise: 1, receipt: RECEIPT }));
  await attempt(() => createRazorpayClient({ env: {}, fetchImpl: stub.fetchImpl }).createOrder({ amountPaise: 19900, receipt: RECEIPT }));
  const log = JSON.stringify(stub.calls);
  const errors = messages.join('\n');
  assert.ok(messages.length > 0);
  for (const secret of secrets) {
    assert.equal(log.includes(secret), false, 'call log');
    assert.equal(errors.includes(secret), false, 'error text');
  }
});

test('the client is frozen and exposes no refund operation', () => {
  const { client } = harness();
  assert.equal(Object.isFrozen(client), true);
  assert.deepEqual(Object.keys(client).sort(), ['configured', 'createOrder', 'fetchOrderPayments', 'keyId', 'liveKeyRefused', 'mode', 'notConfiguredReason', 'verifyCheckoutSignature', 'verifySignature', 'verifyWebhookSignature']);
});

const liveEnv = (extra = {}) => baseEnv({ RAZORPAY_MODE: 'live', RAZORPAY_KEY_ID: liveKeyId, ...extra });

test('live mode with a live key, secret and webhook secret configures the client on the Razorpay API', () => {
  const config = readRazorpayConfig(liveEnv());
  assert.equal(config.baseUrl, 'https://api.razorpay.com');
  const client = createRazorpayClient({ env: liveEnv(), fetchImpl: async () => {} });
  assert.equal(client.configured, true);
  assert.equal(client.mode, 'live');
  assert.equal(client.liveKeyRefused, false);
  assert.equal(client.keyId, liveKeyId);
});

test('live mode without a webhook secret stays unconfigured', () => {
  const env = liveEnv({ RAZORPAY_WEBHOOK_SECRET: '' });
  assert.equal(readRazorpayConfig(env), null);
  assert.equal(createRazorpayClient({ env, fetchImpl: async () => {} }).configured, false);
});

test('live mode refuses any base URL override, loopback included', () => {
  for (const url of ['http://127.0.0.1:4010', 'https://evil.example.com', 'https://api.razorpay.com']) {
    assert.equal(readRazorpayConfig(liveEnv({ RAZORPAY_API_BASE_URL: url })), null, url);
  }
});

test('live mode with a test key id stays unconfigured', () => {
  const env = liveEnv({ RAZORPAY_KEY_ID: testKeyId });
  assert.equal(readRazorpayConfig(env), null);
  assert.equal(createRazorpayClient({ env, fetchImpl: async () => {} }).configured, false);
});

test('test mode with a live key stays unconfigured and flags liveKeyRefused', () => {
  for (const mode of [undefined, 'test']) {
    const env = baseEnv({ RAZORPAY_KEY_ID: liveKeyId, ...(mode ? { RAZORPAY_MODE: mode } : {}) });
    const client = createRazorpayClient({ env, fetchImpl: async () => {} });
    assert.equal(client.configured, false);
    assert.equal(client.liveKeyRefused, true);
    assert.equal(client.mode, 'test');
  }
});

test('any RAZORPAY_MODE other than exact "live" behaves as test mode', () => {
  for (const mode of ['LIVE', 'prod', ' live ', 'Live', '']) {
    const env = baseEnv({ RAZORPAY_MODE: mode, RAZORPAY_KEY_ID: liveKeyId });
    assert.equal(readRazorpayConfig(env), null, mode);
    assert.equal(createRazorpayClient({ env, fetchImpl: async () => {} }).liveKeyRefused, true, mode);
  }
  assert.equal(harness({ RAZORPAY_MODE: 'prod' }).client.mode, 'test');
});

test('live mode: createOrder and fetchOrderPayments go only to the Razorpay API host with Basic auth', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), authorization: init.headers.authorization });
    return new Response(JSON.stringify(init.method === 'POST' ? { id: 'order_LIVE1', amount: 19900, currency: 'INR' } : { entity: 'collection', count: 0, items: [] }), { status: 200 });
  };
  const client = createRazorpayClient({ env: liveEnv(), fetchImpl });
  await client.createOrder({ amountPaise: 19900, receipt: RECEIPT });
  await client.fetchOrderPayments({ orderId: 'order_LIVE1' });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(call.url.startsWith('https://api.razorpay.com/v1/'), call.url);
    assert.equal(call.authorization, `Basic ${Buffer.from(`${liveKeyId}:${KEY_SECRET}`).toString('base64')}`);
  }
});

test('live mode: webhook and checkout signatures verify under the live secrets, and a wrong secret fails', () => {
  const client = createRazorpayClient({ env: liveEnv(), fetchImpl: async () => {} });
  const rawBody = Buffer.from('{"event":"payment.captured"}');
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: sign(WEBHOOK_SECRET, rawBody) }), true);
  assert.equal(client.verifyWebhookSignature({ rawBody, signature: sign('other-secret-not-real', rawBody) }), false);
  assert.equal(client.verifyCheckoutSignature({ orderId: 'order_LIVE1', paymentId: 'pay_LIVE1', signature: sign(KEY_SECRET, 'order_LIVE1|pay_LIVE1') }), true);
});

test('notConfiguredReason is a fixed string per cause and null when configured', () => {
  const reason = env => createRazorpayClient({ env, fetchImpl: async () => {} }).notConfiguredReason;
  assert.equal(reason(baseEnv()), null);
  assert.equal(reason(liveEnv()), null);
  assert.equal(reason({}), 'missing_key');
  assert.equal(reason(baseEnv({ RAZORPAY_KEY_ID: 'not-a-key' })), 'missing_key');
  assert.equal(reason(baseEnv({ RAZORPAY_KEY_SECRET: '' })), 'missing_secret');
  assert.equal(reason(liveEnv({ RAZORPAY_WEBHOOK_SECRET: '' })), 'missing_webhook_secret');
  assert.equal(reason(baseEnv({ RAZORPAY_API_BASE_URL: 'https://evil.example.com' })), 'base_url_override');
  assert.equal(reason(liveEnv({ RAZORPAY_API_BASE_URL: 'http://127.0.0.1:4010' })), 'base_url_override');
  assert.equal(reason(baseEnv({ RAZORPAY_KEY_ID: liveKeyId })), 'live_key_in_test_mode');
  assert.equal(reason(liveEnv({ RAZORPAY_KEY_ID: testKeyId })), 'test_key_in_live_mode');
});

test('live mode with an incomplete config is unconfigured but still reports mode live', () => {
  const client = createRazorpayClient({ env: liveEnv({ RAZORPAY_WEBHOOK_SECRET: '' }), fetchImpl: async () => {} });
  assert.equal(client.configured, false);
  assert.equal(client.mode, 'live');
  assert.equal(client.notConfiguredReason, 'missing_webhook_secret');
});
