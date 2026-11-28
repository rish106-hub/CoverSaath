// Signed Razorpay webhook intake (ADR 0042 D3, D4, Amendment A5, A6).
//
// Why it exists: Razorpay tells us a payment was captured or failed by calling a public URL, with no login. The only credential is the
// HMAC over the raw body, so this service checks that first, before any JSON parse, and then reduces the body to a small allowlisted
// fact (ids, amount, currency, enums). The household is never read from the payload: the shared apply path takes it from the order row,
// so a forged or replayed event cannot attach a payment to another household. Raw bodies, e-mail, contact and VPA are never stored or logged.
//
// Razorpay payload paths (ADR D3), confirmed against the Razorpay webhook docs on 2026-11-27 (fetched with curl, both agree with D3):
//   https://razorpay.com/docs/webhooks/payloads/payments/   payment.authorized / payment.captured / payment.failed:
//                                                           event, payload.payment.entity.{id, order_id, amount, currency, status, error_code}
//   https://razorpay.com/docs/webhooks/payloads/orders/     order.paid: event, payload.order.entity.{id, amount, currency},
//                                                           payload.payment.entity.{id, order_id, amount, currency, status}
// Every other event type (including refund.*) answers ignored: the service never refunds (Amendment A5).
import { createHash } from 'node:crypto';

const SUBSCRIBED_EVENT_TYPES = new Set(['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid']);
const EVENT_ID_HEADER = /^[A-Za-z0-9_]{1,64}$/;
const PROVIDER_ID = /^[A-Za-z0-9_]{1,100}$/;
const CURRENCY = /^[A-Z]{3}$/;
const PROVIDER_STATUS = /^[a-z_]{1,32}$/;
const ERROR_CODE = /^[A-Z_]{1,64}$/;
const SIGNATURE_HEADER = 'x-razorpay-signature';
const EVENT_ID_HEADER_NAME = 'x-razorpay-event-id';
const ORPHAN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ORPHAN_PURGE_LIMIT = 100;
const MAX_AMOUNT_PAISE = 2_000_000_000;

const coded = (code, message, statusCode, metricResult) => Object.assign(new Error(message), { code, statusCode, metricResult });
const invalidBody = () => coded('WEBHOOK_BODY_INVALID', 'The webhook body is not valid.', 400, 'body_invalid');
const invalidSignature = () => coded('WEBHOOK_SIGNATURE_INVALID', 'The webhook signature is not valid.', 401, 'signature_invalid');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function paymentEntity(json) {
  const entity = json.payload?.payment?.entity;
  if (!isObject(entity)) throw invalidBody();
  const { id, order_id: orderId, amount, currency } = entity;
  if (typeof id !== 'string' || !PROVIDER_ID.test(id)) throw invalidBody();
  if (typeof orderId !== 'string' || !PROVIDER_ID.test(orderId)) throw invalidBody();
  if (!Number.isInteger(amount) || amount < 0 || amount > MAX_AMOUNT_PAISE) throw invalidBody();
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) throw invalidBody();
  return {
    paymentId: id,
    orderId,
    amountPaise: amount,
    currency,
    providerStatus: typeof entity.status === 'string' && PROVIDER_STATUS.test(entity.status) ? entity.status : null,
    // Only a shaped code is kept: free text from the provider never reaches a column.
    errorCode: typeof entity.error_code === 'string' && ERROR_CODE.test(entity.error_code) ? entity.error_code : null,
  };
}

/**
 * Pure. Returns `{ ignored: true }` for an event type we do not subscribe to, otherwise the allowlisted fact
 * `{ eventType, orderId, paymentId, amountPaise, currency, providerStatus, errorCode }`. Throws WEBHOOK_BODY_INVALID (400).
 */
export function parseRazorpayEvent(json) {
  if (!isObject(json) || typeof json.event !== 'string') throw invalidBody();
  if (!SUBSCRIBED_EVENT_TYPES.has(json.event)) return { ignored: true, eventType: typeof json.event === 'string' && /^[a-z_.]{1,64}$/.test(json.event) ? json.event : 'unknown' };
  const payment = paymentEntity(json);
  if (json.event === 'order.paid') {
    const order = json.payload?.order?.entity;
    // The order entity must agree with the payment's own order id, otherwise the two halves of the body describe different orders.
    if (!isObject(order) || order.id !== payment.orderId || !Number.isInteger(order.amount)) throw invalidBody();
  }
  return { eventType: json.event, ...payment };
}

export function createPaymentWebhookService({ applier, repository, database, client, env = process.env, clock = () => new Date(), onResult = null, onWarn = null }) {
  if (!applier || !repository || !database || !client) throw new TypeError('createPaymentWebhookService needs applier, repository, database and client.');
  // Telemetry never fails a webhook: a throwing hook must not turn a stored fact into a 500 and a redelivery storm.
  const notify = (hook, ...args) => { try { hook?.(...args); } catch { /* observability only */ } };
  const enabled = () => env.PAYMENTS_ENABLED === 'true' && typeof env.RAZORPAY_WEBHOOK_SECRET === 'string' && env.RAZORPAY_WEBHOOK_SECRET.trim() !== '';

  async function purgeOldOrphans() {
    try {
      const cutoff = new Date(clock().getTime() - ORPHAN_RETENTION_MS).toISOString();
      await database.transaction(async () => repository.purgeOrphans(database, cutoff, ORPHAN_PURGE_LIMIT));
    } catch {
      notify(onWarn, 'PAYMENT_ORPHAN_PURGE_FAILED');
    }
  }

  async function receive({ rawBody, headers = {} }) {
    // The signature is checked over the exact received bytes before anything is parsed: a re-serialised body would not match.
    const signature = headers[SIGNATURE_HEADER];
    if (!Buffer.isBuffer(rawBody) || typeof signature !== 'string' || client.verifyWebhookSignature({ rawBody, signature }) !== true) throw invalidSignature();

    let json;
    try { json = JSON.parse(rawBody.toString('utf8')); } catch { throw invalidBody(); }
    const parsed = parseRazorpayEvent(json);
    if (parsed.ignored) {
      notify(onWarn, 'PAYMENT_EVENT_IGNORED', { eventType: parsed.eventType });
      notify(onResult, 'ignored');
      return { result: 'ignored', extraCapture: false };
    }

    const bodySha256 = createHash('sha256').update(rawBody).digest('hex');
    // The event-id header is not covered by the signature (D4): a replay under a new header still hits the body-hash key.
    const headerEventId = headers[EVENT_ID_HEADER_NAME];
    const providerEventId = typeof headerEventId === 'string' && EVENT_ID_HEADER.test(headerEventId) ? headerEventId : `body:${bodySha256}`;
    const { eventType, orderId, paymentId, amountPaise, currency, providerStatus, errorCode } = parsed;

    // Any database error propagates and is answered 503 by the error mapper, so Razorpay redelivers.
    const applied = await applier.applyFact({
      match: { orderId },
      fact: { providerEventId, bodySha256, eventType, source: 'webhook', orderId, paymentId, amountPaise, currency, providerStatus, errorCode },
    });

    notify(onResult, applied.result);
    if (applied.extraCapture) {
      notify(onResult, 'extra_capture');
      notify(onWarn, 'PAYMENT_EXTRA_CAPTURE', { orderRowId: applied.order.id, paymentId });
    }
    await purgeOldOrphans();
    return { result: applied.result, extraCapture: applied.extraCapture };
  }

  return Object.freeze({ enabled, receive });
}
