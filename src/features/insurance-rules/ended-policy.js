// Ended policy (#844): which holdings in scope have a printed policy period that is over on the turn's date, and the words the person is shown.
// It exists because no holding status records an ended policy: the printed end date is the only signal, and code must not give a firm Yes past it.
// Pure: the caller supplies `today` as YYYY-MM-DD.

const SERVED_STATUSES = new Set(['extracted_unverified', 'reviewed_reference', 'user_confirmed']);
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// The round trip rejects dates the calendar does not have (2025-02-30), which Date would otherwise roll forward.
const isCalendarDate = iso => typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)
  && !Number.isNaN(Date.parse(iso)) && new Date(Date.parse(iso)).toISOString().slice(0, 10) === iso;

const printedEnd = fact => (fact.factKey === 'end_date' ? fact.value?.iso : fact.factKey === 'policy_period' ? fact.value?.endIso : null);

/**
 * Map<holdingId, { endIso, fact }> of the holdings whose latest readable end date is before `today`. The latest of several dates counts, so a
 * renewal reading keeps a policy running. An end date equal to today, missing or unreadable leaves the holding out.
 */
export function endedPolicies({ facts = [], holdingIds = [], today }) {
  const latest = new Map();
  for (const fact of facts) {
    const endIso = printedEnd(fact);
    if (!SERVED_STATUSES.has(fact.status) || !isCalendarDate(endIso)) continue;
    // A fact with no holding can only belong to a policy when the turn has exactly one.
    const holdingId = fact.holdingId ?? (holdingIds.length === 1 ? holdingIds[0] : null);
    if (!holdingIds.includes(holdingId) || (latest.has(holdingId) && latest.get(holdingId).endIso >= endIso)) continue;
    latest.set(holdingId, { endIso, fact });
  }
  return new Map([...latest].filter(([, entry]) => entry.endIso < today));
}

/** The end dates and their facts in the shape a rule result carries them, so the answer guard can ground the printed date. */
export function endedEvidence(entries) {
  return { values: entries.map(entry => ({ kind: 'date', iso: entry.endIso })), inputs: entries.map(entry => ({ factId: entry.fact.sourceIds[0], tier: entry.fact.sourceTier, status: entry.fact.status })) };
}

/** FOR LEGAL REVIEW. The notice for one ended policy; `policyName` is given when the answer has to say which policy. */
export function endedPolicySentence({ endIso, policyName = null }) {
  const [year, month, day] = endIso.split('-').map(Number);
  const sentence = `The policy period in your documents ended on ${day} ${MONTH_NAMES[month - 1]} ${year}. If you renewed, there may be a newer schedule that I have not seen.`;
  return policyName ? `${policyName}: ${sentence}` : sentence;
}

/** FOR LEGAL REVIEW. Served in place of a claim amount worked out from an ended policy. */
export const ENDED_NO_AMOUNT_LINE = 'I cannot work out a claim amount from a policy that has ended.';
