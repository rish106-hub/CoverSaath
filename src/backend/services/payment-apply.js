// The one shared apply path for payment facts (ADR 0042 D4, D5, D6).
//
// Why it exists: the signed webhook, the checkout verify route and the reconcile script all learn something about a Razorpay order
// and must end with the same order state. Each of them hands one fact to applyFact; this module appends it under a lock, re-derives
// the status from every stored fact with derivePaymentStatus, and writes the result. No path decides a status on its own, so they
// cannot disagree, and an old or replayed fact cannot lower a status (the derivation is monotonic and writeDerived is rank-guarded).
//
// Everything here happens inside one database transaction and has no effect outside the database (no network, no logging, no metric).
// Callers publish results after the commit.
import { derivePaymentStatus } from './payment-state.js';

const CAPTURE_EVENT_TYPES = new Set(['payment.captured', 'order.paid', 'checkout.verified']);

// listFacts returns snake_case columns; derivePaymentStatus reads camelCase facts.
const factOf = row => ({
  providerEventId: row.provider_event_id,
  eventType: row.event_type,
  source: row.source,
  orderId: row.order_id,
  paymentId: row.payment_id,
  amountPaise: row.amount_paise === null || row.amount_paise === undefined ? null : Number(row.amount_paise),
  currency: row.currency,
  providerStatus: row.provider_status,
  errorCode: row.error_code,
  receivedAt: row.received_at,
});

export function createPaymentApplier({ database, repository, clock = () => new Date() }) {
  if (!database || !repository) throw new TypeError('createPaymentApplier needs database and repository.');

  // Re-derives from every stored fact of the order and writes the result. The caller holds the order lock.
  async function deriveAndWrite(order) {
    const rows = await repository.listFacts(database, order.householdId, order.id);
    const facts = rows.map(factOf);
    const derived = derivePaymentStatus({ order, facts });
    await repository.writeDerived(database, {
      id: order.id, householdId: order.householdId, status: derived.status, rank: derived.rank,
      paymentId: derived.paymentId, paidAt: derived.paidAt, attemptedAt: derived.attemptedAt,
    });
    return { derived, facts };
  }

  async function applyFact({ match, fact, householdId = null }) {
    const lockKey = match?.orderId ?? match?.paymentId;
    if (typeof lockKey !== 'string' || lockKey === '') throw new TypeError('applyFact needs match.orderId or match.paymentId.');
    return database.transaction(async () => {
      // WHY lock first, then read the order, then insert: two events for one order (for example payment.captured and order.paid
      // arriving together) must be applied one after the other, so the second derivation sees the first fact. The advisory lock
      // is taken before any row exists, so it also serialises an orphan insert against the order being created and adopting its
      // orphans (adoptOrphansFor takes the same key). The row lock (FOR UPDATE) then protects the order row itself.
      await database.lock('payment_order', lockKey);
      const found = match.orderId !== undefined && match.orderId !== null
        ? await repository.lockOrderByProviderId(database, match.orderId)
        : await repository.lockOrderByPaymentId(database, match.paymentId);
      // A row of another household counts as not found: the verify path passes its household, the webhook path does not.
      const order = found && (householdId === null || found.householdId === householdId) ? found : null;
      const receivedAt = fact.receivedAt ?? clock().toISOString();

      const stored = {
        providerEventId: fact.providerEventId, bodySha256: fact.bodySha256 ?? null, eventType: fact.eventType, source: fact.source,
        orderId: fact.orderId ?? null, paymentId: fact.paymentId ?? null, amountPaise: fact.amountPaise ?? null, currency: fact.currency ?? null,
        providerStatus: fact.providerStatus ?? null, errorCode: fact.errorCode ?? null, receivedAt,
      };

      if (!order) {
        // Unknown order: keep the bare fact with no household so it can be adopted when the order row appears (or purged by age).
        const outcome = await repository.insertEvent(database, { ...stored, householdId: null, orderRowId: null });
        return { result: outcome === 'duplicate' ? 'duplicate' : 'orphan', order: null, derived: null, extraCapture: false };
      }

      const outcome = await repository.insertEvent(database, { ...stored, householdId: order.householdId, orderRowId: order.id });
      if (outcome === 'duplicate') return { result: 'duplicate', order, derived: null, extraCapture: false };

      const { derived, facts } = await deriveAndWrite(order);
      const isCapture = CAPTURE_EVENT_TYPES.has(fact.eventType);
      const differsFromOrder = fact.amountPaise !== null && fact.amountPaise !== undefined
        && (fact.amountPaise !== order.amountPaise || fact.currency !== order.currency);
      // An extra capture is counted once: only when no earlier fact already captured the same payment id (a payment.captured and an
      // order.paid for the same extra payment are one extra capture, not two).
      const extraCapture = isCapture && !differsFromOrder && derived.extraCaptures.some(extra => extra.paymentId === fact.paymentId)
        && !facts.some(other => other.providerEventId !== fact.providerEventId && CAPTURE_EVENT_TYPES.has(other.eventType) && other.paymentId === fact.paymentId);
      const fresh = await repository.lockOrderByProviderId(database, order.orderId);
      return { result: differsFromOrder ? 'mismatch' : 'applied', order: fresh ?? order, derived, extraCapture };
    });
  }

  // Called once an order row exists (P6 create): attaches facts that arrived first and re-derives, under the same lock key as applyFact.
  async function adoptOrphansFor({ householdId, orderRowId, orderId }) {
    return database.transaction(async () => {
      await database.lock('payment_order', orderId);
      const order = await repository.lockOrderByProviderId(database, orderId);
      if (!order || order.id !== orderRowId || order.householdId !== householdId) return { adopted: 0, order: null, derived: null };
      const adopted = await repository.adoptOrphans(database, { orderId, householdId, orderRowId });
      if (adopted === 0) return { adopted, order, derived: null };
      const { derived } = await deriveAndWrite(order);
      return { adopted, order: await repository.lockOrderByProviderId(database, orderId), derived };
    });
  }

  return Object.freeze({ applyFact, adoptOrphansFor });
}
