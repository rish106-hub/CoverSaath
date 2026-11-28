// Payment plan catalogue (ADR 0042 D1). The server, never the client, decides what a plan costs: a request names at most a plan id and
// the amount charged comes from this frozen module. Changing a price is a reviewed code change, not an environment setting.
// FOR LEGAL REVIEW: the price and any wording that shows it to a person.

export const PAYMENT_PLANS = Object.freeze({
  policy_slot: Object.freeze({ id: 'policy_slot', amountPaise: 19900, currency: 'INR', grants: 'policy_slot' }),
});

export const DEFAULT_PAYMENT_PLAN_ID = 'policy_slot';

/** The plan for an id, or null for an unknown id (own properties only, so inherited names never match). */
export function findPaymentPlan(planId) {
  return typeof planId === 'string' && Object.hasOwn(PAYMENT_PLANS, planId) ? PAYMENT_PLANS[planId] : null;
}
