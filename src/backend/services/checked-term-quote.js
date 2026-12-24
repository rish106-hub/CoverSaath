// Decides whether an insurer quote, by itself, states exactly the stored value of a checked term (EB-A3, issue #839).
//
// Why it exists: a firm answer rests on this quote, and wording that narrows, denies or conditions a term has endless spellings.
// Rule: default deny. After the one value is taken out, every remaining word must be on the closed list of that term. A word nobody
// listed ("if", "opted", "above", a second number, another language) means the quote does not back the value, and the term backs Depends only.
import { equalityKey } from '../../features/policy-facts/fact-equality.js';
import { valuesIn } from '../../features/policy-facts/normalisers.js';

const words = text => text.split(' ');

const COMMON = words('a an the of is are be have has will shall this your you we us our under policy cover coverage benefit expenses expense charges treatment medical and for in to on by');
const PREDICATES = words('covered payable available allowed included excluded');
const WAIT = words('waiting period after until expiry first from date inception start commencement continuous with insurer since covered payable excluded related during within any completion');
const LIMIT = words('up upto maximum limit limited per day covered payable rent charge');

const WAIT_FORM = /\bwaiting period\b|\b(?:covered|payable)\b.*\bafter\b|\bexcluded\b.*\b(?:until|for|during|within|first)\b/;
// "covered for the first 36 months" is the opposite of a waiting period.
const WAIT_REVERSED = /\b(?:covered|payable|cover|coverage)\s+(?:is\s+|are\s+)?(?:for|during|within|until|in)\b|\bexcluded\b.*\bafter (?:the )?(?:expiry|completion|#)/;

// Outside waiting periods the number is a length, so "payable after 90 days of discharge" says something else.
const STARTS_AT_VALUE = /\b(?:after|before|prior to|from)(?: the)?(?: first)? #/;

const wait = (subject, own) => ({ subject, form: WAIT_FORM, reversed: WAIT_REVERSED, allowed: [...WAIT, ...words(own)] });
const bool = (subject, own) => ({ subject, allowed: words(own) });

// `subject` must match, so a quote about another benefit never backs this one. Keys without an entry are never firm:
// a zone co-payment always depends on a zone that the item cannot show.
const QUOTE_RULES = Object.freeze({
  day_care_covered: bool(/\bday care\b/, 'day care procedures procedure treatments all'),
  maternity_covered: bool(/\b(?:maternity|childbirth)\b/, 'maternity childbirth delivery'),
  mental_health_covered: bool(/\b(?:mental|psychiatric)\b/, 'mental psychiatric illness illnesses health disorders'),
  restoration_available: bool(/\b(?:restoration|reinstatement|refill|recharge)\b/, 'restoration reinstatement refill recharge sum insured'),
  portability_allowed: bool(/\bportability\b/, 'portability'),
  waiting_ped: wait(/\bpre existing\b|\bped\b/, 'pre existing disease diseases condition conditions ped its their direct complications'),
  waiting_initial: wait(/\binitial waiting period\b/, 'initial'),
  waiting_maternity: wait(/\b(?:maternity|childbirth)\b/, 'maternity childbirth delivery'),
  waiting_specific: wait(/\b(?:listed|specified|specific)\b/, 'listed specified specific disease diseases illness illnesses procedure procedures conditions surgeries treatments'),
  pre_hospitalisation_days: {
    subject: /\bpre hospitali[sz]ation\b|\b(?:before|prior to)\b.*\bhospitali[sz]ation\b/,
    allowed: words('pre hospitalisation hospitalization before prior immediately incurred up upto maximum covered payable period date admission'),
  },
  post_hospitalisation_days: {
    subject: /\bpost hospitali[sz]ation\b|\bafter\b.*\bdischarge\b/,
    allowed: words('post hospitalisation hospitalization after discharge from hospital immediately incurred up upto maximum covered payable period date'),
  },
  room_rent_limit: { subject: /\broom\b.*# per day\b/, allowed: [...LIMIT, 'room'] },
  icu_limit: { subject: /\b(?:icu|intensive care unit)\b.*# per day\b/, allowed: [...LIMIT, ...words('icu intensive care unit')] },
  ambulance_limit: { subject: /\bambulance\b/, forbidden: /\bper (?!hospitali[sz]ation\b)/, allowed: words('ambulance up upto maximum limit limited per hospitalisation hospitalization covered payable') },
  copay_percent: { subject: /\bco pay(?:ment)?\b|\bcopay(?:ment)?\b/, allowed: words('co pay payment copay copayment applies apply applicable each every all claim claims amount admissible borne') },
  free_look_period: { subject: /\bfree look\b/, allowed: words('free look period from date receipt document') },
  grace_period: { subject: /\bgrace period\b/, allowed: words('grace period renewal premium payment allowed available from due date') },
  claim_intimation_window: { subject: /\b(?:notify|notified|intimate|intimated|intimation|inform|informed)\b/, allowed: words('claim notify notified intimate intimated intimation inform informed must within from hospitalisation hospitalization admission') },
  claim_submission_deadline: { subject: /\b(?:submit|submitted|submission)\b/, allowed: words('claim claims documents reimbursement submit submitted submission must within from date discharge hospital') },
});

const NUMBER_WORD = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|eighteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|lakhs?)';
// A bracket that only repeats a number in words, as in "36 (Thirty six) months".
const RESTATED_NUMBER = new RegExp(`\\(\\s*(?:rupees\\s+)?${NUMBER_WORD}(?:[\\s-]+(?:and\\s+)?${NUMBER_WORD})*(?:\\s+only)?\\s*\\)`, 'gi');
const EXCLUSION_CODE = /\(?\s*\bcode\s*[-:–]?\s*excl\s*\d{2}\b\s*\)?/gi;
const VALUE_TEXT = Object.freeze({
  duration: /(?<![\d.,])\d+\s*-?\s*(?:hours?|days?|months?|years?)\b/gi,
  money: /(?:\brs\.?|\binr|₹)\s*\d[\d,]*(?:\.\d+)?(?:\s*\/-)?/gi,
  percent: /(?<![\d.,])\d+(?:\.\d+)?\s*(?:%|per\s?cent\b)/gi,
});

// Lower case, one space between words, every other mark dropped. Digits, "%", "#" and letters of any script stay, so nothing is lost silently.
const plain = text => (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+|[#%₹$€£<>=≤≥+]/gu) ?? []).join(' ');

function boolBacked(value, text, { subject, allowed }) {
  const normal = plain(text);
  const tokens = words(normal);
  const known = new Set([...COMMON, ...PREDICATES, ...allowed, 'not']);
  if (!subject.test(normal) || !tokens.every(token => known.has(token))) return false;
  // Exactly one statement: two predicates could say different things about two benefits.
  if (tokens.filter(token => PREDICATES.includes(token)).length !== 1) return false;
  const nots = tokens.filter(token => token === 'not').length;
  const excluded = tokens.includes('excluded');
  if (value === true) return nots === 0 && !excluded;
  return excluded ? nots === 0 : nots === 1 && /\bnot (?:be )?(?:covered|payable|available|allowed|included)\b/.test(normal);
}

function numberBacked(type, value, text, { subject, form, reversed, forbidden, allowed }) {
  const stripped = text.replace(RESTATED_NUMBER, ' ').replace(EXCLUSION_CODE, ' ');
  const printed = stripped.match(VALUE_TEXT[type]) ?? [];
  if (printed.length !== 1 || /#/.test(text)) return false;
  const read = valuesIn(type, printed[0]);
  const expected = equalityKey(type, value);
  if (expected === null || read.length !== 1 || equalityKey(type, read[0]) !== expected) return false;
  const normal = plain(stripped.replace(printed[0], ' # '));
  const known = new Set([...COMMON, ...allowed, '#']);
  return words(normal).every(token => known.has(token)) && subject.test(normal)
    && (type !== 'duration' || form || !STARTS_AT_VALUE.test(normal))
    && (!form || form.test(normal)) && !reversed?.test(normal) && !forbidden?.test(normal);
}

/** True only when the quote alone states this value for this fact key, with nothing left over that could narrow or deny it. */
export function quoteStatesValue({ factKey, type, value, quote }) {
  const rule = Object.hasOwn(QUOTE_RULES, factKey) ? QUOTE_RULES[factKey] : null;
  if (rule === null || typeof quote !== 'string') return false;
  if (type === 'bool') return typeof value?.value === 'boolean' && boolBacked(value.value, quote, rule);
  return Object.hasOwn(VALUE_TEXT, type) && numberBacked(type, value, quote, rule);
}
