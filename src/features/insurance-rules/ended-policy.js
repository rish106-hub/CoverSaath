// Ended policy (#844): which holdings in scope have a printed policy period that is over on the turn's date, and the words the person is shown.
// It exists because no holding status records an ended policy: the printed end date is the only signal, and code must not give a firm Yes past it.
// An end date is believed only when the reading is clearly this policy's own period (#844 R1): a schedule also prints dates of earlier
// policies, instalments and cards. Pure: the caller supplies `today` as YYYY-MM-DD.

const SERVED_STATUSES = new Set(['extracted_unverified', 'reviewed_reference', 'user_confirmed']);
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// The round trip rejects dates the calendar does not have (2025-02-30), which Date would otherwise roll forward.
const isCalendarDate = iso => typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)
  && !Number.isNaN(Date.parse(iso)) && new Date(Date.parse(iso)).toISOString().slice(0, 10) === iso;

// The words that make a printed `end_date` row trusted. `opening` must start the quote; `never` anywhere in it cancels, because the row then
// names another date (an earlier policy, an instalment, a card). A bare "Expiry Date" is left out on purpose.
const END_DATE_LABEL_WORDS = Object.freeze({
  opening: /^(?:(?:(?:policy|cover|coverage|insurance|risk) )?end date|policy expiry date|policy expires on|cover ends on|policy valid (?:till|upto|up to|until)|period of insurance to)\b/i,
  never: /\b(?:previous|prior|last|expiring|old|rider|card|emi|instalment|premium|due|proposal|quotation|renewal)\b/i,
  // A start row with one of these words is a first-ever, multi-year or other item's start and cannot vouch for a bare "End Date" (Q3).
  notTermStart: /\b(?:inception|first|since|original|continuous|earliest|joining|rider|card|emi|instalment|premium)\b/i,
});
// Document text is read only up to this length.
const QUOTE_READ_LIMIT = 200;
const PERIOD_KEYS = new Set(['end_date', 'policy_period', 'start_date']);
// A row that opens "End Date" names no policy, cover or insurance, so a rider, card or instalment block prints the same words.
const BARE_END_DATE = /^end date\b/i;
const DAY_MS = 86_400_000;

// A health policy runs one, two or three years; the end is the anniversary of the start or a day either side of it.
const isWholeTerm = (startIso, endIso) => [1, 2, 3].some(years => {
  const anniversary = new Date(Date.parse(startIso));
  anniversary.setUTCFullYear(anniversary.getUTCFullYear() + years);
  return Math.abs(Date.parse(endIso) - anniversary.getTime()) <= DAY_MS;
});

function trustedEnd(fact, places) {
  // A part-year "period" is an instalment, rider or short item, never the policy's own term (Q2).
  if (fact.factKey === 'policy_period') return isWholeTerm(fact.value?.startIso, fact.value?.endIso) ? fact.value.endIso : null;
  if (fact.factKey !== 'end_date') return null;
  const quote = String(places.get(fact.sourceIds?.[0])?.quote ?? '').slice(0, QUOTE_READ_LIMIT).normalize('NFKC').replace(/\s+/g, ' ').trim();
  return END_DATE_LABEL_WORDS.opening.test(quote) && !END_DATE_LABEL_WORDS.never.test(quote) ? fact.value?.iso : null;
}

const isBareEndRow = (fact, places) => fact.factKey === 'end_date' && BARE_END_DATE.test(String(places.get(fact.sourceIds?.[0])?.quote ?? '').slice(0, QUOTE_READ_LIMIT).trim().replace(/\s+/g, ' '));

const endOf = fact => (fact.factKey === 'end_date' ? fact.value?.iso : fact.factKey === 'policy_period' ? fact.value?.endIso : null);

const startOf = fact => (fact.factKey === 'start_date' ? fact.value?.iso : fact.factKey === 'policy_period' ? fact.value?.startIso : null);

/**
 * Map<holdingId, { endIso, fact }> of the holdings whose latest trusted end date is before `today`. The latest of several dates counts, so a
 * renewal reading keeps a policy running. A holding is left out when its end date is today or later, missing, unreadable or untrusted, when a
 * start date of it is later than that end, or when its period readings are in open conflict. Any stored end date of it that is today or later, whatever its label,
 * also leaves it out.
 */
export function endedPolicies({ facts = [], holdingIds = [], today, places = new Map(), conflicts = [] }) {
  // A fact or conflict with no holding can only belong to a policy when the turn has exactly one.
  const holdingOf = item => item.holdingId ?? (holdingIds.length === 1 ? holdingIds[0] : null);
  const disputed = new Set(conflicts.filter(item => PERIOD_KEYS.has(item.factKey)).map(holdingOf));
  const stillRunning = new Set(facts.filter(fact => isCalendarDate(endOf(fact)) && endOf(fact) >= today).map(holdingOf));
  const served = facts.filter(fact => SERVED_STATUSES.has(fact.status));
  const startsOf = holdingId => served.filter(fact => holdingOf(fact) === holdingId && isCalendarDate(startOf(fact)));
  const isTermStart = fact => !END_DATE_LABEL_WORDS.notTermStart.test(String(places.get(fact.sourceIds?.[0])?.quote ?? '').slice(0, QUOTE_READ_LIMIT));
  // A bare "End Date" is this policy's only when a start date of a term is read and the two close a whole term: a rider, card or instalment
  // block prints the same words. A lost notice is accepted; a running policy called ended is not.
  const believable = (fact, holdingId, endIso) => !isBareEndRow(fact, places)
    || startsOf(holdingId).some(start => isTermStart(start) && isWholeTerm(startOf(start), endIso));
  const latest = new Map();
  for (const fact of served) {
    const endIso = trustedEnd(fact, places);
    const holdingId = holdingOf(fact);
    if (!isCalendarDate(endIso) || !holdingIds.includes(holdingId) || disputed.has(holdingId) || stillRunning.has(holdingId) || !believable(fact, holdingId, endIso) || (latest.has(holdingId) && latest.get(holdingId).endIso >= endIso)) continue;
    latest.set(holdingId, { endIso, fact });
  }
  const startsAfter = (holdingId, endIso) => startsOf(holdingId).some(fact => startOf(fact) > endIso);
  return new Map([...latest].filter(([holdingId, entry]) => entry.endIso < today && !startsAfter(holdingId, entry.endIso)));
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
