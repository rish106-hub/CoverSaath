// Paid policy slots (migration 067, ADR 0042). Off unless PAYMENTS_ENABLED is exactly "true" (status still answers, with enabled false).
//   GET  /api/v1/households/{id}/policy-slots[?orderId=]  -> 200 { enabled, used, allowed, canAdd, pricePaise, currency, order }
//        order is null, or { orderId, status, paid } for that order of this household (400 PAYMENT_ORDER_ID_INVALID, 404 PAYMENT_ORDER_NOT_FOUND)
//   POST /api/v1/households/{id}/policy-slots/orders      optional { planId } -> 201 { orderId, amountPaise, currency, keyId, planId, reused: false }
//        or 200 with reused: true when the household already has an open order at the current price   (409 POLICY_SLOT_AVAILABLE, 400 PAYMENT_PLAN_UNKNOWN)
//   POST /api/v1/households/{id}/policy-slots/verify      { orderId, paymentId, signature } -> 200 { status, paid, ...slot summary }
// Ownership through the household (write for orders and verify). The key secret never leaves the server; keyId is the public key id.
const STATUS = /^\/api\/v1\/households\/([^/]+)\/policy-slots$/;
const ORDERS = /^\/api\/v1\/households\/([^/]+)\/policy-slots\/orders$/;
const VERIFY = /^\/api\/v1\/households\/([^/]+)\/policy-slots\/verify$/;

/** Resolves a response, or null when the path is not this route. */
export async function handlePolicySlotRoute({ req, url, principal, services, readBody, metrics = null }) {
  let match;
  if (req.method === 'GET' && (match = STATUS.exec(url.pathname))) {
    return { status: 200, body: await services.policySlots.status({ principal, householdId: match[1], orderId: url.searchParams.get('orderId') }) };
  }
  if (req.method === 'POST' && (match = ORDERS.exec(url.pathname))) {
    // The body is optional: a double tap or a plain POST sends none, and that means the default plan.
    const length = req.headers['content-length'];
    const hasBody = req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
    const input = hasBody ? await readBody(req) : {};
    const order = await services.policySlots.createOrder({ principal, householdId: match[1], planId: input.planId });
    return { status: order.reused ? 200 : 201, body: order };
  }
  if (req.method === 'POST' && (match = VERIFY.exec(url.pathname))) {
    const body = await readBody(req);
    return {
      status: 200,
      body: await services.policySlots.verify({
        principal, householdId: match[1], orderId: body?.orderId, paymentId: body?.paymentId, signature: body?.signature,
        onExtraCapture: () => metrics?.recordPaymentExtraCapture?.('checkout'),
      }),
    };
  }
  return null;
}
