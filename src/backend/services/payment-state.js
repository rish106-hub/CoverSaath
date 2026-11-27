// Pure derivation of a payment order's status from stored facts (ADR 0042 D5).
//
// Why it exists: the webhook path and the checkout verify path both add facts
// about an order and then need its status. Both call this one function, so they
// can never disagree. Facts are only ever added, and the result depends on the
// set of facts, not on arrival order, so Razorpay redeliveries and reordering
// cannot change the outcome. No database, no clock, no I/O, no imports.

export const PAYMENT_STATUS_RANK = Object.freeze({
  created: 0,
  attempted: 0,
  failed: 0,
  paid: 1,
});

// ADR 0042 D5 table. A paid order is terminal; ranks never fall.
export const ALLOWED_TRANSITIONS = Object.freeze({
  created: Object.freeze(['attempted', 'failed', 'paid']),
  attempted: Object.freeze(['failed', 'paid']),
  failed: Object.freeze(['attempted', 'paid']),
  paid: Object.freeze([]),
});

const CAPTURE_EVENT_TYPES = new Set(['payment.captured', 'order.paid', 'checkout.verified']);

function isCapture(fact) {
  return CAPTURE_EVENT_TYPES.has(fact.eventType);
}

function isFailure(fact) {
  return fact.eventType === 'payment.failed' || fact.providerStatus === 'failed';
}

function receivedAtMillis(fact) {
  const millis = Date.parse(fact.receivedAt);
  return Number.isNaN(millis) ? Number.POSITIVE_INFINITY : millis;
}

// Earliest first; ties broken by payment id so every permutation sorts the same way.
function compareCaptures(left, right) {
  const leftMillis = receivedAtMillis(left);
  const rightMillis = receivedAtMillis(right);
  if (leftMillis < rightMillis) return -1;
  if (leftMillis > rightMillis) return 1;
  if (left.paymentId < right.paymentId) return -1;
  if (left.paymentId > right.paymentId) return 1;
  return 0;
}

function earliestReceivedAt(facts) {
  let earliest = null;
  for (const fact of facts) {
    if (earliest === null || receivedAtMillis(fact) < receivedAtMillis(earliest)) earliest = fact;
  }
  return earliest ? earliest.receivedAt : null;
}

export function derivePaymentStatus({ order, facts }) {
  const matching = [];
  const mismatched = [];
  for (const fact of facts) {
    if (!isCapture(fact)) continue;
    const sameMoney = fact.amountPaise === order.amountPaise && fact.currency === order.currency;
    (sameMoney ? matching : mismatched).push(fact);
  }

  // Earliest-capture tie-break: the paid payment id must not depend on the order in
  // which events arrive. Picking "first seen" would let a redelivery or a reordered
  // webhook swap the id, so we pick by receivedAt and then by paymentId.
  const sortedCaptures = [...matching].sort(compareCaptures);
  const paymentId = order.paymentId ?? (sortedCaptures[0] ? sortedCaptures[0].paymentId : null);

  const extraByPaymentId = new Map();
  for (const capture of sortedCaptures) {
    if (capture.paymentId === paymentId || extraByPaymentId.has(capture.paymentId)) continue;
    extraByPaymentId.set(capture.paymentId, { paymentId: capture.paymentId, amountPaise: capture.amountPaise });
  }
  const extraCaptures = [...extraByPaymentId.values()].sort((left, right) => {
    if (left.paymentId < right.paymentId) return -1;
    if (left.paymentId > right.paymentId) return 1;
    return 0;
  });

  const isPaid = paymentId !== null || order.paidAt != null;

  // A payment id counts as failed when it has a failure fact; the order is failed
  // only when every seen payment failed and none is captured.
  const seenPaymentIds = new Set();
  const failedPaymentIds = new Set();
  const paymentFacts = facts.filter((fact) => fact.paymentId);
  for (const fact of paymentFacts) {
    seenPaymentIds.add(fact.paymentId);
    if (isFailure(fact)) failedPaymentIds.add(fact.paymentId);
  }
  const hasUnfailedPayment = [...seenPaymentIds].some((id) => !failedPaymentIds.has(id));

  let status;
  if (isPaid) status = 'paid';
  else if (seenPaymentIds.size === 0) status = order.attemptedAt != null ? 'attempted' : 'created';
  else status = hasUnfailedPayment ? 'attempted' : 'failed';

  let paidAt = order.paidAt ?? null;
  if (isPaid && paidAt === null) {
    paidAt = earliestReceivedAt(sortedCaptures.filter((capture) => capture.paymentId === paymentId));
  }
  const attemptedAt = order.attemptedAt ?? earliestReceivedAt(paymentFacts);

  return {
    status,
    rank: PAYMENT_STATUS_RANK[status],
    paymentId,
    paidAt,
    attemptedAt,
    extraCaptures,
    mismatched,
  };
}
