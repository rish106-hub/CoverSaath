// In-memory stand-in for the Razorpay test-mode API, shaped like tests/support/fss-stub.mjs: an injected fetchImpl that records
// calls and fails on demand. It exists so payment code can be built and tested with no network and no live key. It serves POST /v1/orders and
// GET /v1/orders/{id}/payments only (no refund routes, Amendment A4). Payment items carry email, contact and vpa fields on purpose, as the real
// API does, so tests can prove the adapter drops them. The call log never holds the Authorization header, only whether it was accepted.
// Synthetic data only; secrets are passed in by the caller and look like 'stub-secret-not-real'.
import { createHmac } from 'node:crypto';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const FAIL_KINDS = new Set(['401', '500', 'timeout', 'reset-after-send']);

/** `failNext(kind)` makes the next request fail once: '401', '500', 'timeout' (never answers until aborted) or 'reset-after-send'
 * (the request is recorded and served, then the connection drops before the caller sees a reply). */
export function createRazorpayStub({ keySecret, webhookSecret } = {}) {
  const calls = [];
  const orders = new Map();
  const paymentsByOrder = new Map();
  let nextOrder = 1;
  let nextPayment = 1;
  let nextEvent = 1;
  let pendingFailure = null;
  let pendingOrderDelayMs = 0;

  const authenticated = headers => {
    const raw = String(headers?.authorization ?? '');
    if (!raw.startsWith('Basic ')) return false;
    const [, secret = ''] = Buffer.from(raw.slice(6), 'base64').toString('utf8').split(/:(.*)/s);
    return Boolean(keySecret) && secret === keySecret;
  };

  const paymentItem = (payment, order) => ({
    id: payment.id,
    entity: 'payment',
    amount: order.amount,
    currency: order.currency,
    status: payment.status,
    order_id: order.id,
    method: 'upi',
    captured: payment.status === 'captured',
    vpa: 'synthetic@stub',
    email: 'synthetic@example.invalid',
    contact: '+910000000000',
    card_id: null,
    bank: null,
    error_code: payment.status === 'failed' ? 'BAD_REQUEST_ERROR' : null,
  });

  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    const method = String(init.method ?? 'GET').toUpperCase();
    const ok = authenticated(init.headers);
    calls.push({ method, path: target.pathname, authenticated: ok, body: typeof init.body === 'string' ? init.body : null });

    const failure = pendingFailure;
    pendingFailure = null;
    if (failure === 'timeout') {
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    if (failure === '401') return json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } }, 401);
    if (failure === '500') return json({ error: { code: 'SERVER_ERROR', description: 'Stub failure' } }, 500);

    let response;
    if (!ok) {
      response = json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } }, 401);
    } else if (method === 'POST' && target.pathname === '/v1/orders') {
      let body;
      try { body = JSON.parse(init.body); } catch { body = null; }
      if (!body || !Number.isInteger(body.amount) || body.amount < 100 || typeof body.currency !== 'string' || typeof body.receipt !== 'string' || body.receipt.length > 40) {
        response = json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Invalid order' } }, 400);
      } else {
        const delayMs = pendingOrderDelayMs;
        pendingOrderDelayMs = 0;
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        const order = { id: `order_stub${String(nextOrder++).padStart(6, '0')}`, entity: 'order', amount: body.amount, currency: body.currency, receipt: body.receipt, status: 'created' };
        orders.set(order.id, order);
        paymentsByOrder.set(order.id, []);
        response = json(order);
      }
    } else if (method === 'GET' && /^\/v1\/orders\/[A-Za-z0-9_]+\/payments$/.test(target.pathname)) {
      const order = orders.get(target.pathname.split('/')[3]);
      response = order
        ? json({ entity: 'collection', count: paymentsByOrder.get(order.id).length, items: paymentsByOrder.get(order.id).map(payment => paymentItem(payment, order)) })
        : json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Order not found' } }, 400);
    } else {
      response = json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Not found' } }, 404);
    }
    if (failure === 'reset-after-send') throw new Error('socket hang up');
    return response;
  };

  return {
    fetchImpl,
    calls,
    failNext(kind) {
      if (!FAIL_KINDS.has(kind)) throw new Error(`Unknown stub failure kind: ${kind}`);
      pendingFailure = kind;
    },
    /** Delays the answer to the next POST /v1/orders by `ms`, then answers normally (a slow provider, not a failure). */
    delayNext(ms) {
      pendingOrderDelayMs = Number(ms);
    },
    /** A captured payment on an existing order, with the checkout signature the browser would hand back. */
    pay(orderId) {
      const order = orders.get(orderId);
      if (!order) throw new Error('Unknown stub order.');
      const payment = { id: `pay_stub${String(nextPayment++).padStart(6, '0')}`, status: 'captured' };
      paymentsByOrder.get(orderId).push(payment);
      const signature = createHmac('sha256', keySecret).update(`${orderId}|${payment.id}`).digest('hex');
      return { paymentId: payment.id, signature };
    },
    /** Sets the provider-side status of an existing stub payment ('authorized', 'captured', 'refunded', ...), as Razorpay would report it. */
    setPaymentStatus(paymentId, status) {
      for (const list of paymentsByOrder.values()) {
        const payment = list.find(item => item.id === paymentId);
        if (payment) { payment.status = status; return; }
      }
      throw new Error('Unknown stub payment.');
    },
    /** A webhook as Razorpay would send it: raw body bytes, HMAC over those exact bytes, event id header. */
    signedWebhook(event, payload, { eventId } = {}) {
      const rawBody = Buffer.from(JSON.stringify({ entity: 'event', event, payload, created_at: 1_700_000_000 }));
      const signature = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
      return {
        rawBody,
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': signature,
          'x-razorpay-event-id': eventId ?? `evt_stub${String(nextEvent++).padStart(6, '0')}`,
        },
      };
    },
    /** A refund webhook (payload paths from the Razorpay refunds docs). `captured: false` models an auto-refund of an uncaptured payment. */
    signedRefundWebhook(event, { orderId, paymentId, refundId, amountPaise, currency = 'INR', status = 'processed', captured = true, paymentIdOnRefund = paymentId }, options) {
      return this.signedWebhook(event, {
        refund: { entity: { id: refundId, entity: 'refund', payment_id: paymentIdOnRefund, amount: amountPaise, currency, status } },
        payment: { entity: { id: paymentId, order_id: orderId, amount: amountPaise, currency, captured, status: captured ? 'captured' : 'authorized' } },
      }, options);
    },
    /** A dispute webhook (payload paths from the Razorpay disputes docs). Evidence, if any, sits at payload.evidence and is never read. */
    signedDisputeWebhook(event, { orderId, paymentId, disputeId, amountPaise, currency = 'INR', status = 'open', phase = 'chargeback' }, options) {
      return this.signedWebhook(event, {
        dispute: { entity: { id: disputeId, entity: 'dispute', payment_id: paymentId, amount: amountPaise, currency, status, phase, reason_code: 'unknown' } },
        payment: { entity: { id: paymentId, order_id: orderId, amount: amountPaise, currency, captured: true, status: 'captured' } },
      }, options);
    },
  };
}
