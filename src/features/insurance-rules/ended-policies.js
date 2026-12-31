// Which policies have ended, which questions keep them, and the sentence that says so (KNO-353), so an ended policy is never shown as current cover.
// Pure; the caller passes today. An end day that is missing, impossible or disputed is unknown and counts as running.

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
const END_DAY_KEYS = Object.freeze(['end_date', 'policy_period']);
const HISTORY_KEYS = Object.freeze(['renewal_date', 'end_date', 'policy_period', 'start_date', 'issue_date']);
const END_WORDS = /\b(?:end|ends|ending|ended|expire|expires|expired|expiring|expiry|lapsed|discontinued|khatam|last\s+year|last\s+policy)\b/;
// WHY a noun within three words: "past illness" and "65 year old mother" are about a person, "my old policy" is about a policy.
const PAST_POLICY = /(?<!\b(?:years?|yrs?|months?)[\s-]+)\b(?:old|older|former|past|previous|earlier|pichl[aei]|puraa?n[aei])(?:[^\p{L}\p{M}\p{N}'\u2019]+[\p{L}\p{M}\p{N}'\u2019]+){0,2}[^\p{L}\p{M}\p{N}'\u2019]+(?:policy|policies|plans?|cover|coverage|insurance|insurer|years?|saal)\b/u;
const EARLIER_LAST = /\bearlier[^\p{L}\p{N}]*$/u;
const LIST_QUESTION = /\b(?:which|what|how\s+many)\s+(?:policy|policies|plan|plans)\s+(?:do|did)\s+(?:i|we)\s+have\b|\b(?:list|show)\s+(?:me\s+)?(?:all\s+)?(?:my|our)\s+(?:policies|plans)\b/;
// WHY the checks around it: "20255" and "2025.50" are not years; "05.03.2025" holds one.
const YEAR = /(?<!\d)(?:199\d|20\d{2})(?!\d)(?![.,]\d)/g;
const MONEY_BEFORE = /(?:\brs\.?|\binr|\u20b9)\s*$/;
const MONEY_AFTER = /^\s*(?:rs\b|inr\b|rupees?\b|lakhs?\b|crores?\b|\/-)/;

const isRealDay = iso => {
  if (typeof iso !== 'string' || !ISO_DAY.test(iso)) return false;
  const day = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === iso;
};

const dayText = (iso) => {
  const [, year, month, day] = ISO_DAY.exec(iso);
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}`;
};

/** Map<holdingId, endIso> of the policies whose known end day is before `todayIso`, in `holdingIds` order. `conflicts`: the open ones only. */
export function endedPolicies({ holdingIds, facts, conflicts, todayIso }) {
  const ended = new Map();
  for (const holdingId of holdingIds) {
    if (conflicts.some(conflict => conflict.holdingId === holdingId && END_DAY_KEYS.includes(conflict.factKey))) continue;
    const valueOf = factKey => facts.find(fact => fact.holdingId === holdingId && fact.factKey === factKey)?.value;
    const read = [valueOf('end_date')?.iso, valueOf('policy_period')?.endIso].filter(iso => iso !== undefined && iso !== null);
    // Two different end days count only when both are past; the later one is named.
    if (read.length === 0 || !read.every(iso => isRealDay(iso) && iso < todayIso)) continue;
    ended.set(holdingId, read.sort().at(-1));
  }
  return ended;
}

const namesAYear = text => [...text.matchAll(YEAR)].some(hit => !MONEY_BEFORE.test(text.slice(0, hit.index)) && !MONEY_AFTER.test(text.slice(hit.index + hit[0].length)));

/** True for a question about the past or about which policies there are: the answer then keeps ended policies and says that they ended. */
export function keepsEndedPolicies({ message, primaryKeys }) {
  if (primaryKeys.some(key => HISTORY_KEYS.includes(key))) return true;
  const text = String(message ?? '').normalize('NFKC').toLowerCase();
  return END_WORDS.test(text) || PAST_POLICY.test(text) || EARLIER_LAST.test(text) || LIST_QUESTION.test(text) || namesAYear(text);
}

/** FOR LEGAL REVIEW: the line for an ended policy the answer does not use. `runningTags`: the policies it is about. */
export const leftOutLine = ({ tag, endIso, runningTags }) => `${tag} is not used in this answer: the document I read says it ended on ${dayText(endIso)}. If you renewed it, add the new policy document. This answer is about ${runningTags.join(' and ')}.`;

/** FOR LEGAL REVIEW: the last line of a code answer that covers only part of the question. `names`: "sum insured", "premium". */
export const answeredOnlyLine = names => `I have answered only the ${names.join(' and ')} here. Please ask the other part as a separate question.`;

/** FOR LEGAL REVIEW: the line for an ended policy the answer does use. */
export const endedLine = ({ tag, endIso }) => `${tag} has ended: the document I read says it ended on ${dayText(endIso)}.`;
