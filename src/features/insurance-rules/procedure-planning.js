// Procedure-planning arithmetic for chat (complete.md 3.3, intent procedure_planning). Pure integer arithmetic over resolved facts:
// the waiting period against the policy start, the sub-limit, the sum insured, the room-rent cap and the co-payment. Code owns every number; a model
// only words them. Every figure is an ESTIMATE from the terms on record, not an approval or a promise of payment (FOR LEGAL REVIEW).
//
// facts: { [factKey]: { id, status, value } } for facts that are user_confirmed or reviewed_reference (the caller filters).
// procedure: { name?, plannedDate? 'YYYY-MM-DD', estimatedCostMinor?, roomRentPerDayMinor?, stayDays? } (all validated by the caller).
// Money is integer paise. Resolves { checks, summary, missingInputs, factIds }. A check is { id, status, detail, factIds, values }
// with status ok | attention | info | unknown.

import { addWait, waitText } from './ped-waiting.js';

export const PLANNING_VERSION = 'procedure-planning.1';
const DAY_MS = 86_400_000;

// never a verdict: planning reads only reviewed_reference and user_confirmed facts. An extracted_unverified fact of any
// tier (an own-PDF reading, or an unchecked insurer reading from ida_wording) never reaches planProcedure, a computed check or a rule.
const PLANNING_STATUSES = new Set(['reviewed_reference', 'user_confirmed']);
export const procedureInputFacts = facts => (Array.isArray(facts) ? facts : []).filter(fact => PLANNING_STATUSES.has(fact?.status));

const inr = minor => `INR ${(minor / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const isoOf = ms => new Date(ms).toISOString().slice(0, 10);
const parseDay = iso => {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(ms) && isoOf(ms) === iso ? ms : null;
};
const money = fact => (Number.isSafeInteger(fact?.value?.amountMinor) && fact.value.amountMinor >= 0 ? fact.value.amountMinor : null);
const days = fact => (Number.isInteger(fact?.value?.days) && fact.value.days >= 0 ? fact.value.days : null);
const bp = fact => (Number.isInteger(fact?.value?.bp) && fact.value.bp >= 0 && fact.value.bp <= 10_000 ? fact.value.bp : null);

function policyStartMs(facts) {
  if (facts.start_date?.value?.iso) return { ms: parseDay(facts.start_date.value.iso), fact: facts.start_date };
  if (facts.policy_period?.value?.startIso) return { ms: parseDay(facts.policy_period.value.startIso), fact: facts.policy_period };
  return { ms: null, fact: null };
}

/**
 * One plan per policy, joined for the card and the `computed` field: every check says whose terms it used. A split of the bill belongs to one
 * policy, so `summary` stays only when there is one plan. `plans` and `tags`: Map<holdingId, plan | plan tag>.
 */
export function joinPlans(plans, tags) {
  const list = [...plans.values()];
  return Object.freeze({
    version: PLANNING_VERSION, checks: Object.freeze([...plans].flatMap(([id, plan]) => plan.checks.map(check => ({ ...check, detail: `${tags.get(id)}: ${check.detail}` })))),
    summary: list.length === 1 ? list[0].summary : null, missingInputs: Object.freeze([...new Set(list.flatMap(plan => plan.missingInputs))]), factIds: Object.freeze([...new Set(list.flatMap(plan => plan.factIds))]),
  });
}

// insuredSince: { date } the member's printed continuous-cover date. Like the PED rule (ped-waiting.js), only the pre-existing wait counts from it;
// the initial and procedure-specific waits always count from the policy start.
export function planProcedure({ facts = {}, procedure = {}, insuredSince = null } = {}) {
  const checks = [];
  const missing = new Set();
  const used = new Set();
  const cite = (...list) => list.filter(Boolean).forEach(fact => used.add(fact.id));
  const plannedMs = parseDay(procedure.plannedDate);
  const estimate = Number.isSafeInteger(procedure.estimatedCostMinor) && procedure.estimatedCostMinor >= 0 ? procedure.estimatedCostMinor : null;

  // 1. Waiting periods against the policy start.
  const policyStart = policyStartMs(facts);
  const continuityMs = parseDay(insuredSince?.date);
  for (const [id, label] of [['waiting_initial', 'initial waiting period'], ['waiting_specific', 'waiting period for this procedure'], ['waiting_ped', 'waiting period for pre-existing conditions']]) {
    const waiting = days(facts[id]);
    if (waiting === null) continue;
    const { ms: startMs, fact: startFact } = id === 'waiting_ped' && continuityMs !== null ? { ms: continuityMs, fact: null } : policyStart;
    const wait = { days: waiting, original: facts[id]?.value?.original };
    const length = waitText(wait) ?? `${waiting} days`;
    const waitFactIds = [facts[id].id, startFact?.id].filter(Boolean);
    cite(facts[id], startFact);
    if (startMs === null) { checks.push({ id: `waiting:${id}`, status: 'unknown', detail: `The ${label} is ${length}, but the policy start date is not on record.`, factIds: [facts[id].id], values: { waitingDays: waiting } }); missing.add('policy_start_date'); continue; }
    // Calendar months/years when the policy printed them (#737), the same date the PED answer gives.
    const eligibleIso = addWait(isoOf(startMs), wait);
    const eligible = parseDay(eligibleIso);
    const values = { waitingDays: waiting, policyStart: isoOf(startMs), eligibleFrom: eligibleIso };
    // The pre-existing waiting period only applies when the condition is pre-existing, so it is information, not a block.
    if (plannedMs === null) { checks.push({ id: `waiting:${id}`, status: 'unknown', detail: `The ${label} of ${length} ends on ${values.eligibleFrom}. Tell me the planned date to compare.`, factIds: waitFactIds, values }); missing.add('planned_date'); continue; }
    const over = plannedMs >= eligible;
    const applies = id === 'waiting_ped' ? ' (this applies only if the condition is pre-existing)' : '';
    checks.push({
      id: `waiting:${id}`, status: over ? 'ok' : (id === 'waiting_ped' ? 'info' : 'attention'),
      detail: over ? `The ${label} of ${length} ended on ${values.eligibleFrom}, before the planned date ${procedure.plannedDate}${applies}.`
        : `The ${label} of ${length} ends on ${values.eligibleFrom}, after the planned date ${procedure.plannedDate}${applies}.`,
      factIds: waitFactIds, values: { ...values, plannedDate: procedure.plannedDate, daysShort: over ? 0 : Math.ceil((eligible - plannedMs) / DAY_MS) },
    });
  }

  // 2. Sub-limit.
  const subLimit = money(facts.sub_limit);
  let claimable = estimate;
  if (subLimit !== null) {
    cite(facts.sub_limit);
    if (estimate === null) { checks.push({ id: 'sub_limit', status: 'unknown', detail: `The sub-limit on record is ${inr(subLimit)}. Tell me the estimated cost to compare.`, factIds: [facts.sub_limit.id], values: { subLimitMinor: subLimit } }); missing.add('estimated_cost'); }
    else {
      const over = estimate > subLimit;
      claimable = Math.min(estimate, subLimit);
      checks.push({ id: 'sub_limit', status: over ? 'attention' : 'ok', detail: over ? `The estimate ${inr(estimate)} is above the sub-limit ${inr(subLimit)} by ${inr(estimate - subLimit)}.` : `The estimate ${inr(estimate)} is within the sub-limit ${inr(subLimit)}.`, factIds: [facts.sub_limit.id], values: { subLimitMinor: subLimit, estimateMinor: estimate, overMinor: Math.max(0, estimate - subLimit) } });
    }
  }

  // 2b. Sum insured against the estimate (a confirmed sum insured only; the caller already dropped unconfirmed facts). Does not change the claimable amount.
  const sumInsured = money(facts.sum_insured);
  if (sumInsured !== null) {
    cite(facts.sum_insured);
    if (estimate === null) { checks.push({ id: 'sum_insured', status: 'unknown', detail: `The sum insured on record is ${inr(sumInsured)}. Tell me the estimated cost to compare.`, factIds: [facts.sum_insured.id], values: { sumInsuredMinor: sumInsured } }); missing.add('estimated_cost'); }
    else {
      const over = estimate > sumInsured;
      checks.push({
        id: 'sum_insured', status: over ? 'attention' : 'ok',
        detail: over ? `The estimate ${inr(estimate)} is above the sum insured ${inr(sumInsured)} by ${inr(estimate - sumInsured)}.` : `The estimate ${inr(estimate)} is within the sum insured ${inr(sumInsured)}.`,
        factIds: [facts.sum_insured.id], values: { sumInsuredMinor: sumInsured, estimateMinor: estimate, overMinor: Math.max(0, estimate - sumInsured) },
      });
    }
  }

  // 3. Room-rent cap.
  const cap = money(facts.room_rent_limit);
  let roomExcess = 0;
  if (cap !== null) {
    cite(facts.room_rent_limit);
    const rent = Number.isSafeInteger(procedure.roomRentPerDayMinor) && procedure.roomRentPerDayMinor >= 0 ? procedure.roomRentPerDayMinor : null;
    const stay = Number.isInteger(procedure.stayDays) && procedure.stayDays >= 0 && procedure.stayDays <= 365 ? procedure.stayDays : null;
    if (rent === null) { checks.push({ id: 'room_rent', status: 'unknown', detail: `The room rent limit on record is ${inr(cap)} per day. Tell me the room rent per day to compare.`, factIds: [facts.room_rent_limit.id], values: { capMinor: cap } }); missing.add('room_rent_per_day'); }
    else {
      const over = rent > cap;
      const proportionBp = over && rent > 0 ? Math.floor((cap * 10_000) / rent) : 10_000;
      roomExcess = over && stay !== null ? (rent - cap) * stay : 0;
      checks.push({
        id: 'room_rent', status: over ? 'attention' : 'ok',
        detail: over ? `The room costs ${inr(rent)} per day, above the limit ${inr(cap)} by ${inr(rent - cap)} per day${stay !== null ? ` (${inr(roomExcess)} over ${stay} days)` : ''}. Some insurers also reduce other charges in the same proportion (${proportionBp / 100}%).`
          : `The room costs ${inr(rent)} per day, within the limit ${inr(cap)}.`,
        factIds: [facts.room_rent_limit.id], values: { capMinor: cap, rentMinor: rent, proportionBp, excessPerDayMinor: Math.max(0, rent - cap), excessTotalMinor: roomExcess },
      });
      if (over && stay === null) missing.add('stay_days');
    }
  }

  // 4. Co-payment on the claimable amount.
  const copay = bp(facts.copay_percent);
  let copayMinor = null;
  if (copay !== null) {
    cite(facts.copay_percent);
    if (claimable === null) { checks.push({ id: 'copay', status: 'unknown', detail: `The co-payment on record is ${copay / 100}% of each claim. Tell me the estimated cost to work out your share.`, factIds: [facts.copay_percent.id], values: { copayBp: copay } }); missing.add('estimated_cost'); }
    else {
      copayMinor = Math.ceil((claimable * copay) / 10_000);
      checks.push({ id: 'copay', status: copay > 0 ? 'info' : 'ok', detail: `A co-payment of ${copay / 100}% on ${inr(claimable)} is ${inr(copayMinor)}, paid by you.`, factIds: [facts.copay_percent.id], values: { copayBp: copay, copayMinor, onMinor: claimable } });
    }
  }

  // 5. Approval and network terms (information only).
  for (const [id, text] of [['pre_authorisation_required', 'Approval before a planned admission'], ['cashless_non_network', 'Cashless outside the network']]) {
    const fact = facts[id];
    if (typeof fact?.value?.value !== 'boolean') continue;
    cite(fact);
    checks.push({ id, status: 'info', detail: `${text}: ${fact.value.value ? 'yes' : 'no'} (from the terms on record).`, factIds: [fact.id], values: { value: fact.value.value } });
  }

  let summary = null;
  // WHY no split without the room figures: the room excess would count as zero, so the insurer share would read higher than the terms allow.
  const roomUnpriced = missing.has('room_rent_per_day') || missing.has('stay_days');
  if (!roomUnpriced && estimate !== null && claimable !== null && (subLimit !== null || copay !== null || cap !== null)) {
    const insurerShare = Math.max(0, claimable - (copayMinor ?? 0) - roomExcess);
    summary = { estimateMinor: estimate, insurerShareMinor: insurerShare, youPayMinor: estimate - insurerShare, basis: 'estimate_from_terms_on_record' };
  }
  return Object.freeze({ version: PLANNING_VERSION, checks: Object.freeze(checks), summary, missingInputs: Object.freeze([...missing]), factIds: Object.freeze([...used]) });
}
