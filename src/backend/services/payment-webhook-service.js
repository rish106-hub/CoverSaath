// Signed Razorpay webhook intake.
//
// Why it exists: Razorpay tells us a payment was captured or failed by calling a public URL, with no login. The only credential is the
// HMAC over the raw body, so this service checks that first, before any JSON parse, and then reduces the body to a small allowlisted
// fact (ids, amount, currency, enums). The household is never read from the payload: the shared apply path takes it from the order row,
// so a forged or replayed event cannot attach a payment to another household. Raw bodies, e-mail, contact and VPA are never stored or logged.
//
// Razorpay payload paths, confirmed against the Razorpay webhook docs on 2026-11-27 (fetched with curl, both agree with the code):
//   https://razorpay.com/docs/webhooks/payloads/payments/   payment.authorized / payment.captured / payment.failed:
//                                                           event, payload.payment.entity.{id, order_id, amount, currency, status, error_code}
//   https://razorpay.com/docs/webhooks/payloads/orders/     order.paid: event, payload.order.entity.{id, amount, currency},
//                                                           payload.payment.entity.{id, order_id, amount, currency, status}
//   https://razorpay.com/docs/webhooks/payloads/refunds/   refund.created / .processed / .failed / .speed_changed:
//                                                           event, payload.refund.entity.{id, payment_id, amount, currency, status},
//                                                           payload.payment.entity.{id, order_id, captured}
//   https://razorpay.com/docs/webhooks/payloads/disputes/   payment.dispute.created / .won / .lost / .closed / .under_review / .action_required:
//                                                           event, payload.dispute.entity.{id, payment_id, amount, currency, status},
//                                                           payload.payment.entity.{id, order_id}; payload.evidence is never read or stored
// Refund and dispute events are recorded as facts only (read 2026-12-11). Every other event type answers ignored: the service never starts a refund
// (Amendment A5) and never reads a card, VPA, e-mail or contact field from these payloads.
import { createHash } from 'node:crypto';

const PAYMENT_EVENT_TYPES = Object.freeze(['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid']);
export const REFUND_EVENT_TYPES = Object.freeze(['refund.created', 'refund.processed', 'refund.failed', 'refund.speed_changed']);
export const DISPUTE_EVENT_TYPES = Object.freeze([
  'payment.dispute.created', 'payment.dispute.won', 'payment.dispute.lost', 'payment.dispute.closed', 'payment.dispute.under_review', 'payment.dispute.action_required',
]);
export const SUBSCRIBED_EVENT_TYPES = new Set([...PAYMENT_EVENT_TYPES, ...REFUND_EVENT_TYPES, ...DISPUTE_EVENT_TYPES]);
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

// Refund and dispute payloads carry the money fields on their own entity, so the payment entity is read only for its ids.
function reversalFact(json, eventType, entityName) {
  const payment = json.payload?.payment?.entity;
  const entity = json.payload?.[entityName]?.entity;
  if (!isObject(entity)) throw invalidBody();
  // WHY a dispute may omit the payment entity: Razorpay's dispute notes confirm payload.dispute.entity.payment_id but not payload.payment.entity.
  // Then the order id stays null here and the service finds the order by payment id. A refund always needs the payment entity.
  const paymentMayBeAbsent = entityName === 'dispute' && payment === undefined;
  if (!paymentMayBeAbsent && !isObject(payment)) throw invalidBody();
  const paymentId = paymentMayBeAbsent ? entity.payment_id : payment.id;
  let orderId = null;
  if (!paymentMayBeAbsent) {
    orderId = payment.order_id;
    if (typeof orderId !== 'string' || !PROVIDER_ID.test(orderId)) throw invalidBody();
  }
  if (typeof paymentId !== 'string' || !PROVIDER_ID.test(paymentId)) throw invalidBody();
  // The two halves of the body must describe the same payment, otherwise a forged pairing could attach a refund to someone else's order.
  if (entity.payment_id !== paymentId) throw invalidBody();
  if (typeof entity.id !== 'string' || !PROVIDER_ID.test(entity.id)) throw invalidBody();
  if (!Number.isInteger(entity.amount) || entity.amount < 0 || entity.amount > MAX_AMOUNT_PAISE) throw invalidBody();
  if (typeof entity.currency !== 'string' || !CURRENCY.test(entity.currency)) throw invalidBody();
  let providerStatus = typeof entity.status === 'string' && PROVIDER_STATUS.test(entity.status) ? entity.status : null;
  // A refund of a payment that was never captured (Razorpay auto-refunds these) returned no captured money: keep the fact but mark it so
  // the derivation does not treat it as a refund of a paid slot.
  if (entityName === 'refund' && payment.captured === false) providerStatus = 'uncaptured';
  return {
    eventType, orderId, paymentId, amountPaise: entity.amount, currency: entity.currency, providerStatus, errorCode: null, providerObjectId: entity.id,
  };
}

/**
 * Pure. Returns `{ ignored: true }` for an event type we do not subscribe to, otherwise the allowlisted fact
 * `{ eventType, orderId, paymentId, amountPaise, currency, providerStatus, errorCode }` (refund and dispute facts add `providerObjectId`). Throws WEBHOOK_BODY_INVALID (400).
 */
export function parseRazorpayEvent(json) {
  if (!isObject(json) || typeof json.event !== 'string') throw invalidBody();
  if (!SUBSCRIBED_EVENT_TYPES.has(json.event)) return { ignored: true, eventType: typeof json.event === 'string' && /^[a-z_.]{1,64}$/.test(json.event) ? json.event : 'unknown' };
  if (REFUND_EVENT_TYPES.includes(json.event)) return reversalFact(json, json.event, 'refund');
  if (DISPUTE_EVENT_TYPES.includes(json.event)) return reversalFact(json, json.event, 'dispute');
  const payment = paymentEntity(json);
  if (json.event === 'order.paid') {
    const order = json.payload?.order?.entity;
    // The order entity must agree with the payment's own order id, otherwise the two halves of the body describe different orders.
    if (!isObject(order) || order.id !== payment.orderId || !Number.isInteger(order.amount)) throw invalidBody();
  }
  return { eventType: json.event, ...payment };
}

const REVERSAL_WARN_CODES = Object.freeze({ refund: 'PAYMENT_REFUND_RECORDED', dispute_open: 'PAYMENT_DISPUTE_OPENED', dispute_lost: 'PAYMENT_DISPUTE_LOST' });

// Which operator signal (if any) a parsed reversal fact raises. Unknown statuses raise none.
function reversalKindOf(parsed) {
  if (parsed.eventType === 'refund.processed') return parsed.providerStatus === 'uncaptured' ? null : 'refund';
  if (parsed.eventType === 'payment.dispute.created') return 'dispute_open';
  if (parsed.eventType === 'payment.dispute.lost' || (DISPUTE_EVENT_TYPES.includes(parsed.eventType) && parsed.providerStatus === 'lost')) return 'dispute_lost';
  return null;
}

const disputeKindOf = parsed => {
  const kind = reversalKindOf(parsed);
  return kind === 'dispute_open' || kind === 'dispute_lost' ? kind : null;
};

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
    const { eventType, orderId, paymentId, amountPaise, currency, providerStatus, errorCode, providerObjectId = null } = parsed;

    // A dispute body without a payment entity names only the payment id: the order is found from what we already stored for that payment.
    let matchOrderId = orderId;
    if (matchOrderId === null) {
      matchOrderId = await repository.findOrderIdByPaymentId(database, paymentId);
      if (matchOrderId === null) {
        // Nothing to attach it to and no order id to store it under. 200 so Razorpay does not retry a fact we can never place.
        // A dispute for a payment we cannot place still needs a person (the deadline runs at Razorpay), so it raises the dispute signal.
        notify(onResult, 'orphan');
        const orphanDispute = disputeKindOf(parsed);
        if (orphanDispute) notify(onWarn, REVERSAL_WARN_CODES[orphanDispute], { paymentId });
        return { result: 'orphan', extraCapture: false, reversal: orphanDispute };
      }
    }

    // Any database error propagates and is answered 503 by the error mapper, so Razorpay redelivers.
    const applied = await applier.applyFact({
      match: { orderId: matchOrderId },
      fact: { providerEventId, bodySha256, eventType, source: 'webhook', orderId: matchOrderId, paymentId, amountPaise, currency, providerStatus, errorCode, providerObjectId },
    });

    notify(onResult, applied.result);
    if (applied.extraCapture) {
      notify(onResult, 'extra_capture');
      notify(onWarn, 'PAYMENT_EXTRA_CAPTURE', { orderRowId: applied.order.id, paymentId });
    }
    // A recorded reversal is an operator signal. Only a fact applied to a known order is announced (orphans and redeliveries are not).
    // A dispute stored as an orphan (unknown order, payment entity present) pages too; an orphan refund does not.
    const reversal = applied.result === 'applied' ? reversalKindOf(parsed) : applied.result === 'orphan' ? disputeKindOf(parsed) : null;
    if (reversal) {
      notify(onWarn, REVERSAL_WARN_CODES[reversal], applied.order ? { orderRowId: applied.order.id, paymentId } : { paymentId });
    }
    await purgeOldOrphans();
    return { result: applied.result, extraCapture: applied.extraCapture, reversal };
  }

  return Object.freeze({ enabled, receive });
}
