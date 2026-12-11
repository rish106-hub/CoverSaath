// Pure derivation of a payment order's status from stored facts.
//
// Why it exists: the webhook path and the checkout verify path both add facts
// about an order and then need its status. Both call this one function, so they
// can never disagree. Facts are only ever added, and the result depends on the
// set of facts, not on arrival order, so Razorpay redeliveries and reordering
// cannot change the outcome. No database, no clock, no I/O, no imports.
//
// Refunds and disputes are provider-side facts that Knowvia records and never acts on (it never starts a refund). They are read only by
// the reversal derivation below: they never count as captures, never mismatch, and never feed attempted/failed.

export const PAYMENT_STATUS_RANK = Object.freeze({
  created: 0,
  attempted: 0,
  failed: 0,
  paid: 1,
  refunded: 2,
  charged_back: 2,
});

// Ranks never fall. A paid order can only be reversed; both reversed statuses are terminal.
export const ALLOWED_TRANSITIONS = Object.freeze({
  created: Object.freeze(['attempted', 'failed', 'paid']),
  attempted: Object.freeze(['failed', 'paid']),
  failed: Object.freeze(['attempted', 'paid']),
  paid: Object.freeze(['refunded', 'charged_back']),
  refunded: Object.freeze([]),
  charged_back: Object.freeze([]),
});

const MAX_REFUNDED_PAISE = 2_000_000_000; // column is integer; each provider amount is already capped by the webhook parser
const CAPTURE_EVENT_TYPES = new Set(['payment.captured', 'order.paid', 'checkout.verified']);
// Only these fact types describe how a payment id fared at the provider (attempted/failed derivation).
const PAYMENT_PROGRESS_EVENT_TYPES = new Set(['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'checkout.verified']);

// Dispute statuses the derivation understands. Any other status is stored as a fact but never changes slot counting, because the
// Razorpay webhook docs (disputes payloads, read 2026-12-11) list only sample values.
const DISPUTE_OPEN_STATUSES = new Set(['open', 'under_review', 'action_required']);
const DISPUTE_KNOWN_STATUSES = new Set([...DISPUTE_OPEN_STATUSES, 'won', 'lost', 'closed']);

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

const isDisputeFact = fact => typeof fact.eventType === 'string' && fact.eventType.startsWith('payment.dispute.');

// One dispute fact reads as 'open', 'won', 'lost' or 'closed'; null means it is recorded but ignored (unknown status).
function disputeReadingOf(fact) {
  const status = fact.providerStatus ?? null;
  if (status !== null && !DISPUTE_KNOWN_STATUSES.has(status)) return null;
  // A lost status decides the outcome whichever event carried it, so "closed as lost" is a chargeback.
  if (fact.eventType === 'payment.dispute.lost' || status === 'lost') return 'lost';
  if (fact.eventType === 'payment.dispute.won' || status === 'won') return 'won';
  if (fact.eventType === 'payment.dispute.closed' || status === 'closed') return 'closed';
  return 'open';
}

// Order-independent reversal derivation for the payment id that holds the slot. Pure function of the fact set.
function deriveReversal({ facts, paymentId, order }) {
  const noReversal = { refundedPaise: 0, disputeState: null, reversedAt: null, refunded: false, chargedBack: false };
  if (paymentId === null) return noReversal;

  // Distinct refund ids: a redelivery under a new event id must not double count. A refund with no provider id falls back to its event id.
  const refundById = new Map();
  for (const fact of facts) {
    if (fact.eventType !== 'refund.processed' || fact.paymentId !== paymentId) continue;
    if (fact.providerStatus !== null && fact.providerStatus !== undefined && fact.providerStatus !== 'processed') continue;
    if (!Number.isInteger(fact.amountPaise)) continue;
    const key = fact.providerObjectId ?? fact.providerEventId;
    if (!refundById.has(key)) refundById.set(key, fact);
  }
  const refundFacts = [...refundById.values()];
  const refundedPaise = Math.min(refundFacts.reduce((sum, fact) => sum + fact.amountPaise, 0), MAX_REFUNDED_PAISE);

  const readings = facts
    .filter(fact => isDisputeFact(fact) && fact.paymentId === paymentId)
    .map(fact => ({ fact, reading: disputeReadingOf(fact) }))
    .filter(item => item.reading !== null);
  const lostFacts = readings.filter(item => item.reading === 'lost').map(item => item.fact);
  let disputeState = null;
  if (lostFacts.length > 0) disputeState = 'lost';
  else if (readings.some(item => item.reading === 'won')) disputeState = 'won';
  // WHY closed outranks open: every real dispute has a created fact first, so a dispute that closes without a loss must end as closed, not
  // stay open forever and keep the slot out of the count. Closed without a lost outcome keeps the slot.
  else if (readings.some(item => item.reading === 'closed')) disputeState = 'closed';
  else if (readings.length > 0) disputeState = 'open';

  const chargedBack = disputeState === 'lost';
  const refunded = !chargedBack && refundedPaise >= order.amountPaise && refundFacts.length > 0;
  let reversedAt = null;
  if (chargedBack) reversedAt = earliestReceivedAt(lostFacts);
  else if (refunded) reversedAt = earliestReceivedAt(refundFacts);
  return { refundedPaise, disputeState, reversedAt, refunded, chargedBack };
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
  const paymentFacts = facts.filter((fact) => fact.paymentId && PAYMENT_PROGRESS_EVENT_TYPES.has(fact.eventType));
  for (const fact of paymentFacts) {
    seenPaymentIds.add(fact.paymentId);
    if (isFailure(fact)) failedPaymentIds.add(fact.paymentId);
  }
  const hasUnfailedPayment = [...seenPaymentIds].some((id) => !failedPaymentIds.has(id));

  // Reversals only apply to money that was captured; a refund or dispute fact on an unpaid order is stored and read later, once a capture arrives.
  const reversal = isPaid ? deriveReversal({ facts, paymentId, order }) : deriveReversal({ facts, paymentId: null, order });

  let status;
  if (isPaid && reversal.chargedBack) status = 'charged_back';
  else if (isPaid && reversal.refunded) status = 'refunded';
  else if (isPaid) status = 'paid';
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
    refundedPaise: reversal.refundedPaise,
    disputeState: reversal.disputeState,
    reversedAt: reversal.reversedAt,
  };
}
