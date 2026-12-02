// Code-owned verdict for a coverage yes/no question, derived from the household's stored facts (ADR 0045 D1, D3, D4). Pure: no model, no database, no clock
// (today is passed in). The model never decides a verdict. This module is the ONLY producer of a `fact_verdict:` rule result and of the `as_printed` basis that
// guard check C9 (src/features/chat-answer-guard/index.js) accepts, so its tier gate mirrors C9: a Yes or No is returned only when every input fact is
// confirmed, reviewed, or read from the household's own schedule with a page and a printed quote that holds the value. Anything else is `depends`, with the
// same reason and a source sentence from the real tier. Every string here is FOR LEGAL REVIEW.
//
// Output: null (no decision, the normal answer path runs) or { ruleResult, text, factsUsed }. `text` is "<reason>. <source sentence>." with no lead:
// the lead ("Yes." / "No." / "Depends - check with your insurer.") is added by the card builder from the final verdict.

import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { DAY_ONE_QUESTION } from './fact-answer-phrases.js';
import { addCalendarDays } from './ped-waiting.js';
import { quoteHoldsValue } from './quote-holds-value.js';
import { FULL_ASK, isVerdictQuestion } from './verdict-question.js';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SERVED_STATUSES = new Set(['user_confirmed', 'reviewed_reference', 'extracted_unverified']);
const VERIFIED_STATUSES = new Set(['user_confirmed', 'reviewed_reference']);

const ROOM = Object.freeze({ cap: 'room_rent_limit', text: 'room_rent_text', category: 'room_category', keys: ['room_rent_limit', 'room_rent_text', 'room_category'] });
const ICU = Object.freeze({ cap: 'icu_limit', text: 'icu_limit_text', category: null, keys: ['icu_limit', 'icu_limit_text'] });
// Per-day limits share one rule; only the words differ (FOR LEGAL REVIEW).
// #393 F2: the room label is refused when an ICU-type word sits earlier in the same cell (cells end at ; | or a line break), or right before it
// across one line break. Fails safe: such a row answers Depends, never covered.
const PER_DAY_WORDS = Object.freeze({
  room: { actuals: 'Your room rent is covered at actuals, so there is no per-day cap on the room', noCap: 'Your policy schedule prints no per-day cap on room rent', limit: 'Your room rent limit is', subject: 'Your room rent is', printed: 'the room rent limit', label: '(?<!(?<![a-z])(?:(?:(?:[a-z]{0,4}|neuro)i[\\s.\\-/_\\u2010-\\u2015]{0,2}c[\\s.\\-/_\\u2010-\\u2015]{0,2}(?:c[\\s.\\-/_\\u2010-\\u2015]{0,2})?u|c[\\s.\\-/_\\u2010-\\u2015]{0,2}c[\\s.\\-/_\\u2010-\\u2015]{0,2}u|h[\\s.\\-/_\\u2010-\\u2015]{0,2}d[\\s.\\-/_\\u2010-\\u2015]{0,2}u|i[\\s.\\-/_\\u2010-\\u2015]{0,2}t[\\s.\\-/_\\u2010-\\u2015]{0,2}u)(?:\\x27?s)?(?!(?!room)[a-z])|(?:intensive[\\s\\-]*(?:care|therapy)|critical[\\s\\-]*care)(?:[\\s\\-]*unit)?)(?:[^;|\\n]*|[\\s()/\\-:,.&*]*(?:and\\s*)?))room\\s*rent(?:\\s+(?:limit|cap|eligibility))?' },
  icu: { actuals: 'Your ICU charges are covered at actuals, so there is no per-day cap on ICU charges', noCap: 'Your policy schedule prints no per-day cap on ICU charges', limit: 'Your ICU charge limit is', subject: 'Your ICU charges are', printed: 'the ICU charge limit', label: '(?:icu|intensive\\s+care(?:\\s+unit)?)(?:\\s+(?:charges?|rent|limit|room(?:\\s+rent)?))?' },
});
// Whole value of a text fact (lower-cased, punctuation stripped) that means "no per-day cap".
const ACTUALS_FORMS = new Set(['at actuals', 'actuals', 'actual', 'at actual', 'covered at actuals']);
const NO_CAP_FORMS = new Set([...ACTUALS_FORMS, 'no limit', 'no cap', 'no capping', 'no sub limit', 'any room', 'up to sum insured', 'upto sum insured']);

const BOOL_TOPICS = Object.freeze({
  maternity_covered: { topic: 'maternity', stem: /maternity|delivery/i },
  day_care_covered: { topic: 'day-care procedures', stem: /day\s*-?\s*care/i },
  mental_health_covered: { topic: 'mental health treatment', stem: /mental/i },
  restoration_available: { topic: 'restoring the sum insured after it is used up', stem: /restor|recharge|reinstat|refill/i },
  cashless_non_network: { topic: 'cashless treatment at non-network hospitals', stem: /cashless/i },
});
// Priority when a day-one question names several waiting periods: the most specific wait that is held answers it.
const WAIT_PRIORITY = Object.freeze(['waiting_maternity', 'waiting_specific', 'waiting_ped', 'waiting_initial']);
const WAIT_TOPICS = Object.freeze({
  waiting_ped: 'pre-existing diseases', waiting_initial: 'the first days of cover', waiting_specific: 'the named diseases and procedures', waiting_maternity: 'maternity',
});
const DAYS_PER_YEAR = 365;

const normalise = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}%]+/gu, ' ').trim();
const isoOf = (text, ...keys) => keys.map(key => text?.[key]).find(item => typeof item === 'string') ?? null;
const monthDay = iso => { const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? ''); return match && MONTH_NAMES[+match[2] - 1] ? `${+match[3]} ${MONTH_NAMES[+match[2] - 1]} ${match[1]}` : null; };
const inr = minor => `INR ${Math.trunc(minor / 100).toLocaleString('en-IN')}${minor % 100 ? `.${String(minor % 100).padStart(2, '0')}` : ''}`;
const percentText = bp => `${bp / 100}%`;
const clip = (text, limit) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  return (space > limit / 2 ? cut.slice(0, space) : cut).trim();
};

/**
 * The per-day amount a question names ("Rs 9,000/day", "9000 a day"), in paise, or null when it names none or two different ones. "2 days" is not an amount.
 */
export function askedPerDayAmountMinor(question) {
  const found = new Set();
  for (const match of String(question ?? '').normalize('NFKC').matchAll(/(?:rs\.?|₹|inr)?\s*(\d[\d,]*)\s*(?:\/-)?\s*(?:\/|per|a|an|each|every|prati)\s*(?:day|din|night)\b/gi)) {
    const rupees = Number(match[1].replace(/,/g, ''));
    if (Number.isFinite(rupees) && rupees >= 100) found.add(rupees * 100);
  }
  return found.size === 1 ? [...found][0] : null;
}

/** The one amount of money a question names ("Rs 4,000", "Rs 1.2 lakh"), in paise, or null for none or two different ones. */
export function askedEventAmountMinor(question) {
  const found = new Set();
  for (const match of String(question ?? '').normalize('NFKC').matchAll(/(?:rs\.?|₹|inr)\s*(\d[\d,]*(?:\.\d+)?)\s*(lakh|lac|k)?\b/gi)) {
    const unit = (match[2] ?? '').toLowerCase();
    const rupees = Number(match[1].replace(/,/g, '')) * (unit === 'lakh' || unit === 'lac' ? 100_000 : unit === 'k' ? 1000 : 1);
    if (Number.isFinite(rupees) && rupees > 0) found.add(Math.round(rupees * 100));
  }
  return found.size === 1 ? [...found][0] : null;
}

// A bool reading holds only when the token sits right after the label in the quote: "<stem>...: <token>". WHY: a token anywhere in the quote can belong to
// another figure ("Maternity: Rs 50,000 limit, no waiting for newborn" holds "no" but does not say maternity is not covered). "Not covered" starts with "not", so
// the positive pattern never matches it.
const POSITIVE_TOKEN = '(?:covered|yes|available|included)';
// A bare "no" that starts a phrase ("No waiting period", "No co-pay", "No sub-limit") is not a negative reading.
const NEGATIVE_TOKEN = '(?:not\\s+covered|not\\s+available|no(?!\\s+(?:waiting|co-?pay|sub-?limit|limit|cap|deductible|claim))|nil|excluded)';
// The gap between the label and its colon stays inside one label: no separator, and no other topic's label word ("Maternity benefit Day Care: No").
const OTHER_LABELS = stem => Object.values(BOOL_TOPICS).map(topic => topic.stem.source).filter(source => source !== stem.source).concat(['room', 'icu', 'co-?pay', 'waiting']).join('|');
const boolQuoteHolds = (flag, stem) => {
  const labelled = new RegExp(`(?:${stem.source})(?:(?!${OTHER_LABELS(stem)})[^:;,\\n]){0,40}:\\s*${flag ? POSITIVE_TOKEN : NEGATIVE_TOKEN}\\b`, 'i');
  return quote => labelled.test(String(quote ?? ''));
};

const typeOf = fact => fact.entry?.type ?? getPolicyFactKey(fact.factKey)?.type ?? null;

// `memberHoldingIds`: undefined when the question is not about one named member; otherwise the Set of holdings that member is listed on (null when unknown).
export function factVerdict({ question, topicGroups = [], facts = [], conflictKeys = new Set(), places = new Map(), today = null, beyondFacts = false, memberHoldingIds } = {}) {
  if (!isVerdictQuestion(question) || !Array.isArray(topicGroups) || topicGroups.length === 0) return null;
  const groupKeys = [...new Set(topicGroups.flatMap(group => group.keys ?? []))];
  if (groupKeys.some(key => conflictKeys.has(key))) return null;

  const usable = (Array.isArray(facts) ? facts : []).filter(fact => SERVED_STATUSES.has(fact?.status) && Array.isArray(fact.sourceIds) && typeof fact.sourceIds[0] === 'string');
  const held = key => usable.find(fact => fact.factKey === key) ?? null;
  // The same key read with a different value on two holdings: code does not pick a side.
  const clashing = key => usable.filter(fact => fact.factKey === key).some(fact => JSON.stringify(fact.value) !== JSON.stringify(held(key)?.value));
  const place = fact => places.get(fact.sourceIds[0]) ?? null;
  const factId = fact => fact.sourceIds[0];
  const todayIso = typeof today === 'string' ? today : null;

  // What each input must show to back a Yes or No: a function over the printed quote. Filled by the deriving code below.
  const inputs = [];
  const needs = (fact, holds) => { if (!inputs.some(item => item.fact === fact)) inputs.push({ fact, holds }); };
  const values = [];
  const addValue = fact => {
    const type = typeOf(fact);
    if (type === 'money' && Number.isInteger(fact.value?.amountMinor)) values.push({ kind: 'money', amountMinor: fact.value.amountMinor });
    else if (type === 'duration' && Number.isInteger(fact.value?.days)) values.push({ kind: 'duration', days: fact.value.days });
    else if (type === 'percent' && Number.isInteger(fact.value?.bp)) values.push({ kind: 'percent_bps', value: fact.value.bp });
  };
  const holdsValue = fact => quote => quoteHoldsValue(typeOf(fact), fact.value, quote);
  const decided = (verdict, reason) => ({ verdict, reason });

  // Policy start for "counted from the policy start", from a held start_date or the policy period.
  const startOf = () => {
    const startFact = held('start_date');
    const iso = isoOf(startFact?.value, 'iso') ?? isoOf(held('policy_period')?.value, 'startIso');
    if (!iso) return null;
    const fact = isoOf(startFact?.value, 'iso') ? startFact : held('policy_period');
    return { iso, fact };
  };
  const waitEnd = days => { const start = startOf(); const endIso = start ? addCalendarDays(start.iso, days) : null; return endIso ? { start, endIso } : null; };
  const endsClause = days => {
    const end = waitEnd(days);
    const written = end ? monthDay(end.endIso) : null;
    if (!written) return '';
    values.push({ kind: 'date', iso: end.endIso });
    return `; counted from the policy start on your schedule, it ${todayIso !== null && end.endIso <= todayIso ? 'ended' : 'ends'} on ${written}`;
  };
  const waitEnded = days => { const end = waitEnd(days); return end !== null && todayIso !== null && end.endIso <= todayIso; };
  const daysOf = fact => (Number.isInteger(fact?.value?.days) ? fact.value.days : 0);

  const years = days => (days > 0 && days % DAYS_PER_YEAR === 0 ? days / DAYS_PER_YEAR : null);
  const dayOneReason = (key, days) => {
    if (key === 'waiting_ped') { const y = years(days); return `Cover for pre-existing diseases starts only after a ${days}-day${y === null ? '' : ` (${y}-year)`} waiting period`; }
    if (key === 'waiting_initial') return `Cover starts only after a ${days}-day initial waiting period`;
    if (key === 'waiting_maternity') return `Maternity cover starts only after a ${days}-day waiting period`;
    return `Cover for the named diseases and procedures starts only after a ${days}-day waiting period`;
  };

  let result = null;
  const dayOne = DAY_ONE_QUESTION.test(String(question ?? ''));

  if (dayOne && groupKeys.some(key => key.startsWith('waiting_'))) {
    // WHY: an accident or emergency is usually covered from day one whatever the initial wait says, so a flat "No." would be wrong; no code verdict, the normal path answers.
    if (/\baccident|\binjur|\bfracture|\bemergenc/i.test(String(question ?? ''))) return null;
    // A "from day one" question names a waiting period topic (often two: "knee replacement" and "day one"): the most specific held wait answers it.
    const key = WAIT_PRIORITY.find(item => groupKeys.includes(item) && daysOf(held(item)) > 0);
    if (!key) return null;
    const fact = held(key);
    needs(fact, holdsValue(fact));
    addValue(fact);
    result = decided('not_covered', dayOneReason(key, daysOf(fact)));
  } else if (topicGroups.length === 1) {
    result = deriveSingleTopic();
  }
  if (!result) return null;

  function deriveSingleTopic() {
    const keys = topicGroups[0].keys ?? [];
    const has = list => keys.some(key => list.includes(key));
    if (has(ROOM.keys)) return perDay(ROOM, PER_DAY_WORDS.room);
    if (has(ICU.keys)) return perDay(ICU, PER_DAY_WORDS.icu);
    if (keys.includes('ambulance_limit')) return ambulance();
    if (has(['maternity_covered', 'waiting_maternity'])) return maternity();
    if (keys.length > 0 && keys.every(key => key.startsWith('waiting_'))) return waits(keys);
    const boolKey = keys.find(key => BOOL_TOPICS[key]);
    if (boolKey && keys.length === 1) return category(boolKey);
    return null;
  }

  function perDay(group, words) {
    const capFact = held(group.cap);
    const textFact = held(group.text);
    const categoryFact = group.category ? held(group.category) : null;
    const asked = askedPerDayAmountMinor(question);
    const capValue = Number.isInteger(capFact?.value?.amountMinor) ? capFact.value.amountMinor : null;
    const textNorm = textFact ? normalise(textFact.value?.text) : '';
    const noCap = textFact !== null && NO_CAP_FORMS.has(textNorm);

    if (capFact && capValue !== null) {
      const cap = inr(capValue);
      needs(capFact, holdsValue(capFact));
      addValue(capFact);
      let reason;
      let verdict = 'depends';
      if (asked === null) reason = `${words.subject} covered up to ${cap} a day`;
      else if (asked <= capValue) { reason = `${words.limit} ${cap} a day, which covers the daily amount you named`; verdict = 'covered'; }
      else reason = `${words.subject} capped at ${cap} a day, which is less than the daily amount you named`;
      // A text fact that says "no cap" next to a money cap: the two disagree, so code does not call it.
      if (noCap) { verdict = 'depends'; needs(textFact, () => true); }
      return decided(verdict, reason);
    }
    if (textFact && textNorm) {
      // WHY the value must follow the label: "Room Rent: Single AC room; ICU at Actuals" holds the words "at actuals" but not as the room rent limit.
      const printed = String(textFact.value.text).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
      const anchored = new RegExp(`${words.label}\\s*(?:[:|\\-]\\s*)?${printed}`, 'i');
      // Format characters (zero-width space, joiners, BOM, soft hyphen) are removed so "I\u200bCU" reads as ICU.
      needs(textFact, quote => anchored.test(String(quote ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '')));
      if (noCap) return decided('covered', ACTUALS_FORMS.has(textNorm) ? words.actuals : words.noCap);
      return decided('depends', `Your policy schedule prints ${words.printed} as "${clip(textFact.value.text, 80)}"`);
    }
    if (categoryFact) {
      const text = typeof categoryFact.value?.value === 'string' ? categoryFact.value.value.replace(/_/g, ' ') : typeof categoryFact.value?.text === 'string' ? categoryFact.value.text : null;
      if (!text) return null;
      needs(categoryFact, () => true);
      return decided('depends', `Your policy schedule covers this room category: ${text}`);
    }
    return null;
  }

  function ambulance() {
    const capFact = held('ambulance_limit');
    if (!capFact || !Number.isInteger(capFact.value?.amountMinor)) return null;
    const cap = inr(capFact.value.amountMinor);
    needs(capFact, holdsValue(capFact));
    addValue(capFact);
    const asked = askedEventAmountMinor(question);
    if (asked === null) return decided('depends', `Your ambulance cover is up to ${cap}`);
    if (asked <= capFact.value.amountMinor) return decided('covered', `Your ambulance cover is ${cap}, which covers the amount you named`);
    return decided('depends', `Your ambulance cover is capped at ${cap}, less than the amount you named`);
  }

  function waits(keys) {
    const heldWaits = keys.filter(key => daysOf(held(key)) > 0);
    // Several waits held (the general "waiting periods" question): code does not choose one.
    if (heldWaits.length !== 1) return null;
    const key = heldWaits[0];
    const fact = held(key);
    const days = daysOf(fact);
    needs(fact, holdsValue(fact));
    addValue(fact);
    return decided('depends', `Your policy has a ${days}-day waiting period for ${WAIT_TOPICS[key]}${endsClause(days)}`);
  }

  function maternity() {
    const coveredFact = held('maternity_covered');
    const waitFact = daysOf(held('waiting_maternity')) > 0 ? held('waiting_maternity') : null;
    if (!coveredFact && !waitFact) return null;
    if (!coveredFact) {
      needs(waitFact, holdsValue(waitFact)); addValue(waitFact);
      return decided('depends', `Your policy has a ${daysOf(waitFact)}-day waiting period for maternity${endsClause(daysOf(waitFact))}`);
    }
    const flag = coveredFact.value?.value;
    if (typeof flag !== 'boolean') return null;
    needs(coveredFact, boolQuoteHolds(flag, BOOL_TOPICS.maternity_covered.stem));
    if (flag === false) return decided('not_covered', 'Your policy schedule lists maternity as not covered');
    const beyond = 'Your policy schedule lists maternity as covered; whether this exact treatment is included is set out in your policy wording';
    if (!waitFact) return beyondFacts ? decided('depends', beyond) : decided('covered', 'Your policy schedule lists maternity as covered');
    needs(waitFact, holdsValue(waitFact)); addValue(waitFact);
    const days = daysOf(waitFact);
    if (!waitEnded(days)) return decided('depends', `Your policy schedule lists maternity as covered after a ${days}-day waiting period${endsClause(days)}`);
    // The wait has ended on the policy start the schedule prints, so that start date is an input too.
    const start = startOf();
    if (start) { const year = start.iso.slice(0, 4); needs(start.fact, quote => String(quote ?? '').includes(year)); }
    return beyondFacts ? decided('depends', beyond) : decided('covered', 'Your policy schedule lists maternity as covered');
  }

  function category(key) {
    const fact = held(key);
    const flag = fact?.value?.value;
    if (typeof flag !== 'boolean') return null;
    const { topic, stem } = BOOL_TOPICS[key];
    needs(fact, boolQuoteHolds(flag, stem));
    if (flag === false) return decided('not_covered', `Your policy schedule lists ${topic} as not covered`);
    // A category fact says the category is covered; whether a named treatment falls in it depends on the story.
    if (beyondFacts) return decided('depends', `Your policy schedule lists ${topic} as covered; whether this exact treatment is included is set out in your policy wording`);
    return decided('covered', `Your policy schedule lists ${topic} as covered`);
  }

  // Cross-cutting money conditions: a co-payment or deductible changes a "fully paid" answer.
  if (result.verdict === 'covered' && FULL_ASK.test(String(question ?? ''))) {
    const copay = ['copay_percent', 'copay_zone_percent'].map(held).find(fact => Number.isInteger(fact?.value?.bp) && fact.value.bp > 0);
    const deductible = held('deductible');
    if (copay) { needs(copay, holdsValue(copay)); addValue(copay); result = decided('depends', `${result.reason}, but you pay ${percentText(copay.value.bp)} of each claim yourself as co-payment`); }
    else if (Number.isInteger(deductible?.value?.amountMinor) && deductible.value.amountMinor > 0) {
      needs(deductible, holdsValue(deductible)); addValue(deductible);
      result = decided('depends', `${result.reason}, but the first ${inr(deductible.value.amountMinor)} of a claim is yours to pay as a deductible`);
    }
  }

  if (inputs.length === 0) return null;
  if (inputs.some(({ fact }) => clashing(fact.factKey))) return null;
  // An open conflict on any input key (co-pay, deductible, start date, policy period too), not only the topic keys: code does not pick a side.
  if (inputs.some(({ fact }) => conflictKeys.has(fact.factKey))) return null;

  // Tier gate (mirrors guard C9): a Yes or No needs every input confirmed, reviewed, or read from the household's own schedule with a page and a quote that holds the value.
  // checkWithInsurer is true for every unreviewed product_term (collate.js:193), so an own printed reading is exempt from it (ADR 0045 D4 item 3); insurer-tier facts never reach as-printed.
  const asPrinted = ({ fact, holds }) => {
    const spot = place(fact);
    return fact.sourceTier === 'own_pdf' && fact.status === 'extracted_unverified'
      && Number.isInteger(spot?.page) && spot.page >= 1 && typeof spot.quote === 'string' && spot.quote.trim().length > 0 && holds(spot.quote);
  };
  const passes = item => VERIFIED_STATUSES.has(item.fact.status) || asPrinted(item);
  let verdict = result.verdict;
  if ((verdict === 'covered' || verdict === 'not_covered') && !inputs.every(passes)) verdict = 'depends';
  // Scope: facts of two holdings never back a Yes or No, and a question about one named member needs every fact from a holding that member is listed on.
  // Every held reading of an input key counts, not only the one chosen: the same key on two holdings is two holdings.
  const inputKeys = new Set(inputs.map(({ fact }) => fact.factKey));
  const holdings = new Set(usable.filter(fact => inputKeys.has(fact.factKey)).map(fact => fact.holdingId ?? null));
  const memberScoped = memberHoldingIds === undefined || (memberHoldingIds instanceof Set && [...holdings].every(id => memberHoldingIds.has(id)));
  if ((verdict === 'covered' || verdict === 'not_covered') && (holdings.size > 1 || !memberScoped)) verdict = 'depends';

  const ruleInputs = inputs.map(item => {
    const base = { factId: factId(item.fact), status: item.fact.status, tier: item.fact.sourceTier };
    return verdict !== 'depends' && !VERIFIED_STATUSES.has(item.fact.status) && asPrinted(item) ? { ...base, tier: 'own_pdf', basis: 'as_printed', page: place(item.fact).page } : base;
  });
  const lead = inputs[0].fact;
  const pages = [...new Set(inputs.map(item => place(item.fact)?.page).filter(page => Number.isInteger(page) && page >= 1))].sort((a, b) => a - b).slice(0, 2);
  // An own reading that failed the as-printed gate is never called "as printed": the person is told it is not yet confirmed.
  const unconfirmed = inputs.some(item => item.fact.sourceTier === 'own_pdf' && item.fact.status === 'extracted_unverified' && !asPrinted(item));
  const source = sourceSentence(lead, pages, place(lead)?.page, unconfirmed);
  return {
    ruleResult: { ruleResultId: `fact_verdict:${factId(lead)}`, verdict, values, inputs: ruleInputs },
    text: `${result.reason}. ${source}.`,
    factsUsed: inputs.map(item => item.fact),
  };
}

// The source sentence, chosen by the status and tier of the first input (FOR LEGAL REVIEW).
function sourceSentence(fact, ownPages, leadPage, unconfirmed = false) {
  const withPage = (text, page) => (Number.isInteger(page) && page >= 1 ? `${text}, page ${page}` : text);
  if (fact.status === 'user_confirmed') return 'As confirmed by you';
  if (fact.status === 'reviewed_reference') return withPage("From the insurer's published terms", leadPage);
  if (fact.sourceTier === 'ida_wording') return withPage("From the insurer's wording", leadPage);
  if (unconfirmed) return 'Read from your policy schedule, not yet confirmed by you';
  if (ownPages.length === 0) return 'As printed on your policy schedule';
  return `As printed on your policy schedule, ${ownPages.length === 1 ? `page ${ownPages[0]}` : `pages ${ownPages[0]} and ${ownPages[1]}`}`;
}
