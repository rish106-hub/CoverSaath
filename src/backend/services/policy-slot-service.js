import { createRazorpayClient } from '../../integrations/index.js';
import { DEFAULT_PAYMENT_PLAN_ID, PAYMENT_PLANS, findPaymentPlan } from '../../contracts/payment-plans.js';
import { newOrderRowId } from '../repositories/policy-slot-repository.js';

// Paid policy slots (owner decision 2026-11-15). Off unless PAYMENTS_ENABLED is exactly "true": then no gate and the routes answer 503.
// Deterministic rule: a household may hold 1 + (paid slots) active policy schedules. Adding one more needs a Razorpay payment (test or live mode, see RAZORPAY_MODE) of the
// policy_slot plan price (PAYMENT_PLANS, 19900 paise = Rs 199; no environment override). A slot is paid only after the checkout signature passes
// on the server and the fact goes through the shared apply path, the same one the webhook uses; the client's word never counts.
// Orders and paid slots carry the Razorpay mode that made them; only paid slots of the running mode count, so test payments never buy live slots.
// Money is decided here, never by a model.
const FREE_SLOTS = 1;
const ORDER_ID = /^[A-Za-z0-9_]{1,100}$/;
const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });

export function paymentsEnabled(env = process.env) {
  return env.PAYMENTS_ENABLED === 'true';
}

// The same rule as PolicySlotRepository.counts: a slot counts while the order is paid and no dispute is open or lost.
const holdsSlot = order => order.status === 'paid' && (order.disputeState === null || order.disputeState === undefined || order.disputeState === 'won' || order.disputeState === 'closed');

export function createPolicySlotService({ repository, access, env = process.env, client = null, applier = null, database = null, onWarn = null }) {
  if (!repository || !access) throw new TypeError('createPolicySlotService needs repository and access.');
  let built = client;
  const razorpay = () => { built ??= createRazorpayClient({ env }); return built; };
  const requireEnabled = () => { if (!paymentsEnabled(env)) throw coded('PAYMENTS_DISABLED', 'Payments are not available.', 503); };
  const summary = async householdId => {
    const { paid, used } = await repository.counts(householdId, razorpay().mode);
    const allowed = FREE_SLOTS + paid;
    const plan = PAYMENT_PLANS[DEFAULT_PAYMENT_PLAN_ID];
    return { enabled: paymentsEnabled(env), used, allowed, canAdd: used < allowed, pricePaise: plan.amountPaise, currency: plan.currency };
  };
  const orderAnswer = (order, planId, reused) => ({
    orderId: order.orderId, amountPaise: order.amountPaise, currency: order.currency, keyId: razorpay().keyId, planId, reused,
  });

  return Object.freeze({
    enabled: () => paymentsEnabled(env),

    /** Slot summary plus, when an orderId is named, that order of this household only (another household's id is a 404). */
    async status({ principal, householdId, orderId = null }) {
      await access.requireHousehold(principal, householdId);
      const base = await summary(householdId);
      if (orderId === null || orderId === undefined) return { ...base, order: null };
      if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) throw coded('PAYMENT_ORDER_ID_INVALID', 'The order id is not valid.', 400);
      const order = await repository.findOrder(householdId, orderId);
      if (!order) throw coded('PAYMENT_ORDER_NOT_FOUND', 'That order was not found.', 404);
      return { ...base, order: { orderId: order.orderId, status: order.status, paid: holdsSlot(order) } };
    },

    async createOrder({ principal, householdId, planId }) {
      requireEnabled();
      await access.requireHousehold(principal, householdId, { write: true });
      const plan = findPaymentPlan(planId ?? DEFAULT_PAYMENT_PLAN_ID);
      if (!plan) throw coded('PAYMENT_PLAN_UNKNOWN', 'That plan is not available.', 400);
      const now = await summary(householdId);
      if (now.canAdd) throw coded('POLICY_SLOT_AVAILABLE', 'You can add a policy without paying.', 409);

      // WHY reuse before create: a double tap or a retry must never mint a second Razorpay order or charge. An open order at the current
      // price is handed back as it is; one at an old price is superseded so the household never pays a stale amount.
      // WHY the lock spans the provider call: it is held across the one Razorpay create (10 s timeout, no retry), so a second tap waits and
      // then reuses the open order instead of minting a second Razorpay order. Without a database handle (unit use) there is no lock.
      // WHY minted once per call: database.transaction retries the whole callback on a serialization failure or deadlock (db.js). The
      // provider order and its receipt id are kept across those retries, so a retry saves the same Razorpay order instead of minting a
      // second unused one.
      const mode = razorpay().mode;
      let minted = null;
      const place = async () => {
        const open = await repository.findOpenOrder(householdId, plan.id);
        if (open) {
          // WHY mode check: an open order minted in the other mode belongs to another Razorpay account and cannot be paid here.
          if (open.providerMode === mode && open.amountPaise === plan.amountPaise) return { answer: orderAnswer(open, plan.id, true), adopt: null };
          await repository.supersede(householdId, open.id);
        }
        // The receipt is the local row id, so a provider order can always be matched back to its row.
        if (!minted) {
          const receipt = newOrderRowId();
          minted = { id: receipt, created: await razorpay().createOrder({ amountPaise: plan.amountPaise, receipt }) };
        }
        const { id, created } = minted;
        const { order, inserted } = await repository.insertOrder({
          id, householdId, adultId: principal.adultId, planId: plan.id, orderId: created.orderId, amountPaise: created.amountPaise, currency: created.currency, providerMode: mode,
        });
        // A concurrent create won the open-order slot: answer with its order. Our provider order stays unused and unpaid.
        if (!inserted) {
          if (!order) throw coded('PAYMENT_PROVIDER_UNAVAILABLE', 'The order could not be saved. Try again.', 502);
          return { answer: orderAnswer(order, plan.id, true), adopt: null };
        }
        return { answer: orderAnswer(order, plan.id, false), adopt: { householdId, orderRowId: id, orderId: created.orderId } };
      };
      const placed = database
        ? await database.transaction(async () => {
          // WHY 15 s, transaction-local: the lock holder calls the provider inside this transaction (10 s provider timeout), but the pool's
          // lock_timeout is 5 s, so a waiting tap would fail with 503 while the first create is still in flight. 15 s is above the 10 s
          // provider timeout and below the pool's 30 s idle-in-transaction timeout.
          await database.one("SELECT set_config('lock_timeout', '15000', true)");
          await database.lock('payment_order_create', `${householdId}:${plan.id}`);
          return place();
        })
        : await place();
      if (placed.adopt) await applier?.adoptOrphansFor(placed.adopt);
      return placed.answer;
    },

    /** `onExtraCapture` (optional) is called once when this verify finds a second captured payment on an already paid order (the route counts it). */
    async verify({ principal, householdId, orderId, paymentId, signature, onExtraCapture = null }) {
      requireEnabled();
      await access.requireHousehold(principal, householdId, { write: true });
      if (![orderId, paymentId, signature].every(v => typeof v === 'string' && v.length > 0)) throw coded('PAYMENT_FIELDS_REQUIRED', 'Order, payment and signature are required.', 400);
      const order = await repository.findOrder(householdId, orderId);
      if (!order) throw coded('PAYMENT_ORDER_NOT_FOUND', 'That order was not found.', 404);
      if (!razorpay().verifySignature({ orderId, paymentId, signature })) throw coded('PAYMENT_SIGNATURE_INVALID', 'The payment could not be verified.', 400);
      // The amount is the stored order's, never the client's. A repeat of the same payment is a duplicate fact and changes nothing.
      const applied = await applier.applyFact({
        match: { orderId }, householdId,
        fact: {
          providerEventId: `checkout:${paymentId}`, eventType: 'checkout.verified', source: 'checkout', orderId, paymentId,
          amountPaise: order.amountPaise, currency: order.currency,
        },
      });
      // A second captured payment on an already paid order is an extra charge the operator must see; telemetry never fails the call.
      if (applied.extraCapture) {
        try { onWarn?.('PAYMENT_EXTRA_CAPTURE', { orderRowId: applied.order.id, paymentId }); } catch { /* observability only */ }
        try { onExtraCapture?.(); } catch { /* observability only */ }
      }
      const current = await repository.findOrder(householdId, orderId);
      return { status: current.status, paid: holdsSlot(current), ...(await summary(householdId)) };
    },

    /** Upload gate for a policy schedule. A repeat of a schedule already held is not a new policy. Throws 402 when no slot is free. */
    async assertCanAddSchedule({ householdId, contentSha256 }) {
      if (!paymentsEnabled(env)) return;
      if (contentSha256 && await repository.hasSchedule(householdId, contentSha256)) return;
      const now = await summary(householdId);
      if (!now.canAdd) throw Object.assign(coded('PAYMENT_REQUIRED', 'Adding another policy needs a payment.', 402), { pricePaise: now.pricePaise });
    },
  });
}
