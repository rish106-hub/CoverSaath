// Which policies have ended, which questions keep them, and the sentence that says so (KNO-353), so an ended policy is never shown as current cover.
// Pure; the caller passes today. An end day that is missing, impossible or disputed is unknown and counts as running.

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
const END_DAY_KEYS = Object.freeze(['end_date', 'policy_period']);
const HISTORY_KEYS = Object.freeze(['renewal_date', 'end_date', 'policy_period', 'start_date', 'issue_date']);
// WHY a noun within three words: "past illness" and "65 year old mother" are about a person, "my old policy" is about a policy.
const PAST_POLICY = /(?<!\b(?:years?|yrs?|months?)[\s-]+)\b(?:old|older|former|past|previous|earlier|ended|expired|expiring|expiry|lapsed|discontinued|pichl[aei]|puraa?n[aei])(?:[^\p{L}\p{M}\p{N}'\u2019]+[\p{L}\p{M}\p{N}'\u2019]+){0,2}[^\p{L}\p{M}\p{N}'\u2019]+(?:policy|policies|plans?|cover|coverage|insurance|insurer|years?|saal)\b/u;
// WHY a policy noun just before: "my policy ends", "policy kab khatam hoga" are about the policy; "my waiting period expires" and "cover end-stage renal disease" are not.
const POLICY_ENDS = /\b(?:policy|policies|plans?|cover|coverage|insurance)(?:[^\p{L}\p{M}\p{N}]+[\p{L}\p{M}\p{N}]+){0,2}[^\p{L}\p{M}\p{N}]+(?:end(?=\s*(?:[?.,!]|$)|\s+(?:if|on|in|when|date|hoga|this|next|soon)\b)|ends|ending|ended|expire|expires|expired|expiring|expiry|lapse|lapses|lapsed|discontinued|khatam)\b|\blast\s+(?:year|policy|plan)\b/u;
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

// A year counts only when an ended policy ran in it: 2000 in "a 2000 per day room" is no year of this household's. With no start day read, the year before the end counts too.
const namesAnEndedYear = (text, periods) => [...text.matchAll(YEAR)].some(hit => !MONEY_BEFORE.test(text.slice(0, hit.index)) && !MONEY_AFTER.test(text.slice(hit.index + hit[0].length))
  && periods.some(({ startIso, endIso }) => Number(hit[0]) <= Number(endIso.slice(0, 4)) && Number(hit[0]) >= (isRealDay(startIso) ? Number(startIso.slice(0, 4)) : Number(endIso.slice(0, 4)) - 1)));

/** True for a question about the past or about which policies there are: the answer then keeps ended policies and says that they ended. */
export function keepsEndedPolicies({ message, primaryKeys, periods = [] }) {
  if (primaryKeys.some(key => HISTORY_KEYS.includes(key))) return true;
  const text = String(message ?? '').normalize('NFKC').toLowerCase();
  return POLICY_ENDS.test(text) || PAST_POLICY.test(text) || EARLIER_LAST.test(text) || LIST_QUESTION.test(text) || namesAnEndedYear(text, periods);
}

/** FOR LEGAL REVIEW: the line for an ended policy the answer does not use. `runningTags`: the policies it is about. */
export const leftOutLine = ({ tag, endIso, runningTags }) => `${tag} is not used in this answer: the document I read says it ended on ${dayText(endIso)}. If you renewed it, add the new policy document. This answer is about ${runningTags.join(' and ')}.`;

/** FOR LEGAL REVIEW: the last line of a code answer that covers only part of the question. `names`: "sum insured", "premium". */
export const answeredOnlyLine = (names, { found = false } = {}) => `I have answered only the ${names.join(' and ')} here.${found ? '' : ' I did not find a line that answers the rest of your question.'}`;

/** FOR LEGAL REVIEW: the line for an ended policy the answer does use. */
export const endedLine = ({ tag, endIso }) => `${tag} has ended: the document I read says it ended on ${dayText(endIso)}.`;

/** FOR LEGAL REVIEW: after a not-found answer, when a file of the case that belongs to no policy prints a line on the topic. */
export const NOT_SEARCHED_LINE = 'A document you uploaded with these policies has a line about this. I did not use it, because it is not linked to any policy and I cannot tell which one it belongs to.';

/** FOR LEGAL REVIEW: beside own-document clauses of the other policies in scope. */
export const noClauseLine = tag => `- ${tag}: I have not read a line on this in the documents for this policy yet.`;

/** FOR LEGAL REVIEW: a search of a policy's documents failed while another worked. */
export const notSearchedLine = tags => `I could not search the documents for ${tags.join(' and ')} just now, so this answer may miss a line there. Please ask again in a few minutes.`;

/** FOR LEGAL REVIEW: a planning question never works out a date or a cost from a policy that has ended. */
export const endedPlanLine = tag => `${tag}: I have not compared your plan with this policy, because it has ended.`;

const HISTORY_SEARCH_WORDS = /(?<![\p{L}\p{N}])(?:old|older|former|past|previous|earlier|expired|lapsed|ended|discontinued|pichl[aei]|puraa?n[aei]|last\s+(?:year|policy|plan)|(?:in\s+)?(?:199\d|20\d{2}))(?![\p{L}\p{N}])/giu;
/** The question without the words that only say which policy is meant. For search in a turn that already keeps ended policies; never shown. */
export const withoutHistoryWords = text => String(text ?? '').replace(HISTORY_SEARCH_WORDS, ' ').replace(/\s+/g, ' ').trim();
