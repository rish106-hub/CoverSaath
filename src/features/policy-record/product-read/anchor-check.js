// Row check for product term reads (TPR S1, W3 B2). Every machine row (rule reader, model_a, model_b) is a PROPOSAL until this module
// proves it against the fresh pack page: the page exists, the quote sits exactly once on it, the value parses, the term label and the
// value are tied together by a closed joiner, no other label owns the same token, and a guard flag is raised by code whenever the
// printed line carries a waiver, buy-back, variant, exception, negation or narrowing. It exists so that no model output can ever
// decide a Yes or No: only rows that survive here reach agreement counting (agree.js) and the W2 store.
//
// Pure module: no I/O, no clock, no randomness, never reads the environment. Offsets and lengths are Unicode code points (the way
// PostgreSQL length() counts, W1 and W2 rule); internal regex work uses UTF-16 indexes and converts at the edges.
//
// The regexes and lists below are copied from W3-spec sections 6.1 to 6.4 and the pins P19-P34. The exception_list pattern is a copy of the
// private NAMED_EXCEPTION in insurance-rules/clause-verdict.js (it is not exported); tests/product-terms-anchor.test.mjs holds a drift row.
import { MEMBER_RELATIONSHIPS } from '../../../contracts/member-relationships.js';
import {
  EXCL_CODE_TO_TERM_KEY, GUARD_FLAGS, TERM_GROUPS, TERM_KEYS, TERM_PROVENANCE, TERM_VALUE, validateTermConditions, validateTermRead,
} from '../../../contracts/policy-terms.js';
import { clauseSegments } from '../../insurance-rules/clause-verdict.js';

// Every reason a row can be dropped with. Closed on purpose: a test pins the set.
export const DROP_REASONS = Object.freeze([
  'page_unknown', 'quote_length', 'quote_not_on_page', 'quote_ambiguous', 'gate_changed', 'value_unparsed', 'value_kind_mismatch', 'value_words_mismatch',
  'condition_unparsed', 'condition_missing', 'nil_cell', 'anchor_label_missing', 'anchor_value_missing', 'table_cell_split', 'anchor_value_mismatch',
  'anchor_gap', 'nearby_label_same_token', 'excl_code_position', 'polarity_missing', 'polarity_mixed', 'status_flag_missing', 'term_invalid',
  'reader_duplicate', 'self_conflict', 'group_revalidated', 'page_unsplittable', 'gate_refused',
]);

const GROUP_OF = new Map(Object.entries(TERM_GROUPS).flatMap(([group, keys]) => keys.map(key => [key, group])));
const groupOf = termKey => GROUP_OF.get(termKey) ?? null;

// ---- labels (spec 6.1) ----------------------------------------------------------------------------------------------------
// Phrases are whole-word and case-insensitive; "-" matches a hyphen, a space or nothing. The spec lists alternatives separated by commas, so
// "room, boarding and nursing" is read as the three alternatives room / boarding and nursing, and the bare label "room" is kept on purpose.
const PHRASES = {
  'cover.inpatient': ['in-patient hospitalisation', 'in-patient hospitalization', 'in-patient treatment', 'hospitalisation expenses'],
  'cover.daycare': ['day care procedures', 'day care treatment', 'day care'],
  'cover.maternity': ['maternity expenses', 'maternity benefit', 'maternity cover'],
  'cover.newborn': ['new born baby', 'newborn baby', 'new born'],
  'cover.ayush': ['ayush treatment', 'ayush hospitalisation', 'ayush'],
  'cover.opd': ['out-patient treatment', 'out-patient', 'opd'],
  'cover.organ_donor': ['organ donor expenses', 'organ donor'],
  'cover.ambulance': ['road ambulance', 'emergency ambulance', 'ambulance cover', 'ambulance charges', 'ambulance'],
  'cover.domiciliary': ['domiciliary hospitalisation', 'domiciliary hospitalization', 'domiciliary treatment'],
  'cover.modern_treatment': ['modern treatment methods', 'modern treatments', 'modern treatment'],
  'cover.mental_illness': ['mental illness', 'mental healthcare', 'psychiatric treatment'],
  'cover.pre_hosp': ['pre-hospitalisation', 'pre-hospitalization'],
  'cover.post_hosp': ['post-hospitalisation', 'post-hospitalization'],
  'cover.health_checkup': ['preventive health check-up', 'health check-up'],
  'cover.restoration': ['automatic restoration', 'restoration benefit', 'restore benefit', 'recharge benefit', 'reinstatement of sum insured'],
  'cover.bonus': ['cumulative bonus', 'no claim bonus', 'loyalty bonus', 'multiplier benefit'],
  'excl.04': ['investigation and evaluation'],
  'excl.05': ['rest cure', 'rehabilitation and respite care'],
  'excl.06': ['obesity', 'weight control'],
  'excl.07': ['change-of-gender'],
  'excl.08': ['cosmetic or plastic surgery'],
  'excl.09': ['hazardous or adventure sports'],
  'excl.15': ['refractive error'],
  'excl.16': ['unproven treatments'],
  'excl.17': ['sterility and infertility'],
  'excl.18': ['maternity expenses'],
  'excl.other.war': ['war'],
  'excl.other.nuclear': ['nuclear'],
  'excl.other.self_inflicted': ['self-inflicted', 'intentional self-injury'],
  'excl.other.dental': ['dental treatment'],
  'excl.other.congenital': ['congenital anomalies', 'congenital external'],
  'excl.other.consumables': ['non-medical items', 'consumables'],
  'wait.ped': ['pre-existing diseases', 'pre-existing disease', 'pre-existing conditions', 'ped'],
  'wait.specific': ['specified diseases', 'specified disease', 'specific diseases', 'specified illnesses', 'named ailments'],
  'wait.initial': ['initial waiting period', 'initial wait'],
  'wait.maternity': ['maternity waiting period', 'maternity benefit waiting period', 'maternity wait'],
  'wait.specific.cataract': ['cataract'],
  'wait.specific.hernia': ['hernia'],
  'wait.specific.joint_replacement': ['joint replacement', 'knee replacement', 'hip replacement'],
  'wait.specific.hysterectomy': ['hysterectomy'],
  'wait.specific.piles': ['piles', 'haemorrhoids', 'hemorrhoids'],
  'wait.specific.tonsil': ['tonsillectomy', 'tonsils'],
  'limit.room_rent': ['room rent', 'room charges', 'room', 'boarding and nursing'],
  'limit.icu': ['icu', 'iccu', 'intensive care unit'],
  'sublimit.cardiac': ['cardiac procedures', 'cardiac surgery', 'heart surgery'],
  'sublimit.joint_replacement': ['joint replacement'],
  'sublimit.orthopaedic': ['orthopaedic', 'orthopedic'],
  'sublimit.cancer': ['cancer treatment', 'chemotherapy', 'oncology'],
  'sublimit.renal': ['dialysis', 'renal'],
  'sublimit.ophthalmic': ['cataract surgery', 'cataract', 'eye surgery'],
  'sublimit.digestive': ['digestive disorders', 'gastro'],
  'sublimit.neurology': ['neurological', 'neurology'],
  'share.copay': ['co-payment', 'copayment', 'co-pay'],
  'share.copay_age': ['co-payment', 'copayment', 'co-pay'],
  'share.copay_zone': ['zone co-payment', 'zone-based co-payment', 'co-payment'],
  'share.deductible': ['aggregate deductible', 'deductible'],
  'share.voluntary_copay': ['voluntary co-payment'],
  'admin.free_look': ['free look period', 'free-look period', 'free look'],
  'admin.grace': ['grace period'],
  'admin.claim_intimation': ['intimation of claim', 'claim intimation', 'intimate the claim'],
  'admin.cashless': ['cashless facility', 'cashless'],
  'admin.reimbursement_window': ['submission of claim documents', 'reimbursement claim documents'],
  'admin.portability': ['portability'],
  'admin.moratorium': ['moratorium period', 'moratorium'],
  'admin.nominee': ['nomination', 'nominee'],
};
export const TERM_LABELS = Object.freeze(Object.fromEntries(TERM_KEYS.map(key => [key, Object.freeze([...(PHRASES[key] ?? [])])])));

const EXCL_CODE_KEYS = TERM_KEYS.filter(key => /^excl\.\d\d$/.test(key));
const codeSourceOf = termKey => `Excl\\s?${termKey.slice(5)}`;
const BOUNDED = source => `(?<![A-Za-z0-9])(?:${source})(?![A-Za-z0-9])`;
const phraseSource = phrase => phrase.split(' ').map(word => word.split('-').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[-\\s]?')).join('\\s+');

// One global, case-insensitive regex per term key, longest phrase first so the longest label wins at a position.
const LABEL_REGEX = new Map(TERM_KEYS.map(termKey => {
  const alternatives = [...TERM_LABELS[termKey]].sort((a, b) => b.length - a.length).map(phraseSource);
  if (EXCL_CODE_KEYS.includes(termKey)) alternatives.unshift(codeSourceOf(termKey));
  return [termKey, alternatives.length > 0 ? new RegExp(BOUNDED(alternatives.join('|')), 'gi') : null];
}));

// ---- token and phrase patterns (spec 6.2) ---------------------------------------------------------------------------------
const WORD_VALUES = Object.freeze({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, eighteen: 18, twenty: 20,
  'twenty-four': 24, thirty: 30, 'thirty-six': 36, 'forty-five': 45, 'forty-eight': 48, sixty: 60, ninety: 90,
});
const WORD_ALTERNATIVES = Object.keys(WORD_VALUES).sort((a, b) => b.length - a.length).join('|');
// Word and digit first, then digits, then the word alone: a digit-only regex misses "thirty (30) days" because of the ")".
const durationRegex = unit => new RegExp(`(?<![A-Za-z0-9])(?:(${WORD_ALTERNATIVES})\\s*\\(\\s*(\\d{1,4})\\s*\\)\\s*|(${WORD_ALTERNATIVES})\\s+|(\\d{1,4})\\s?-?\\s?)(${unit})(?![A-Za-z0-9])`, 'gi');
const AMOUNT_PREFIXED = /(?<![A-Za-z])(?:Rs\.?|INR|₹)\s?(\d{1,3}(?:,\d{2,3})+|\d+)(?:\.(\d{1,2}))?(?:\s?\/-)?(?:\s?(lakhs?|lacs?|crores?))?/gi;
const AMOUNT_UNITED = /(?<![\d.,])(\d+(?:\.\d{1,2})?)\s?(lakhs?|lacs?|crores?)(?![A-Za-z])/gi;
const PERCENT = /(?<![\d.])(\d{1,3}(?:\.\d{1,2})?)\s?(?:%|per\s?cent|percent)/gi;
const COUNT = /(?<![\d.,])(\d{1,4})\s?(?:times|claims|visits)?(?![\d,])/gi;
const OF_SI = /^(?:\s+[^\s;|]+){0,4}?\s+of\s+(?:the\s+)?(?:sum\s+insured|SI\b|S\.I\.)/i;
const OF_CLAIM = /^(?:\s+[^\s;|]+){0,4}?\s+of\s+(?:the\s+|each\s+|every\s+)?(?:admissible\s+)?(?:claim|claim\s+amount|bill)/i;

const JOINER = /^(?:[\s:=\-–—,()]|\b(?:is|are|of|shall|will|be|limited|to|up|upto|maximum|max|capped|at|a|an|the|for|covered|payable|applicable|after|period|waiting|wait|charges|expenses|limit|per|day|each|any|in|on|within|benefit|sum|amount|cover|treatment|procedure|procedures|hospitalisation|hospitalization|days|continuous|coverage)\b)*$/i;
const ZERO = /\bno\s+waiting\s+period\b|\bwaiting\s+period\s+(?:shall\s+)?(?:not\s+apply|is\s+waived|stands\s+waived)\b|\bno\s+(?:co-?payment|deductible|sub-?limit|capping|cap)\b/i;
const COVER = /\b(?:is|are)\s+covered\b|\bshall\s+be\s+(?:covered|payable|reimbursed)\b|\bwill\s+be\s+(?:covered|paid)\b|\bcovers\b|\b(?:we|the\s+company)\s+(?:will|shall)\s+(?:pay|indemnify|cover|reimburse)\b|\bis\s+payable\b|\bis\s+available\b/i;
const NOT_COVERED = /\bnot\s+covered\b|\b(?:is|are)\s+excluded\b|\bshall\s+not\s+be\s+(?:liable|payable|covered)\b|\bnot\s+payable\b|\bno\s+cover\b|\bnot\s+available\b|\bExcl\s?\d{2}\b/i;
const ADDON = /\boptional\s+(?:[a-z-]+\s+){0,2}(?:cover|benefit)\b|\badd[\s-]?on\b|\bon\s+payment\s+of\s+(?:an\s+)?additional\s+premium\b|\bbuy[\s-]?back\b/i;
const NEG = /\b(?:no|not|never|nor|without|except|unless|excluding)\b|n't\b/gi;
// A NIL cell: the word forms, or a bare dash that ends the cell. "n.a." is written without the spec's trailing \b, which cannot match after a dot.
const NIL_WORD = /^(?:nil|n\.a\.?|na|not\s+applicable)(?![A-Za-z0-9])/i;
const NIL_DASH = /^[-–—]\s*(?:$|\|)/;

// ---- guard flags (spec 6.4) -----------------------------------------------------------------------------------------------
const caseless = word => [...word].map(char => `[${char}${char.toUpperCase()}]`).join('');
export const GUARD_PATTERNS = Object.freeze({
  waiver_line: /\b(?:waived?|shall\s+not\s+apply|will\s+not\s+apply|does\s+not\s+apply|notwithstanding|deleted)\b/i,
  buyback_line: /\bbuy[\s-]?back\b|\bbought\s+back\b|\boptional\s+(?:[a-z-]+\s+){0,2}(?:cover|benefit)\b|\badd[\s-]?on\b|\brider\b|\bon\s+payment\s+of\s+(?:an\s+)?additional\s+premium\b/i,
  // The keyword and the tier words are case-insensitive, the identifier after the keyword is not: "Option B" flags, "option is" does not.
  variant_qualifier: new RegExp(`\\b(?:${['plan', 'variant', 'option'].map(caseless).join('|')})\\s+[A-Z0-9][\\w-]*|\\b(?:${['silver', 'gold', 'platinum', 'diamond', 'premier', 'basic', 'classic', 'plus', 'elite', 'supreme'].map(caseless).join('|')})\\b`),
  exception_list: /\bunless\b|\bexcept(?:ing)?\b|\bother\s+than\b|\bsave\s+(?:for|where)\b|\bbut\s+not\b(?!\s+limited)|\bexcluding\b/i,
  narrowing_line: /\bonly\b|\blimited\s+to\b|\brestricted\s+to\b|\bper\s+(?:eye|illness|disease|ailment|knee|joint|procedure)\b|\bproportionate\b|\bwhichever\s+is\s+(?:lower|less)\b|\bsub-?\s?limit\b/i,
});
const NEGATION_REACH = 40;

// ---- code point helpers ----------------------------------------------------------------------------------------------------
const unitOfCodePoint = (text, codePoint) => Array.from(text).slice(0, codePoint).join('').length;
const codePointOfUnit = (text, unit) => Array.from(text.slice(0, unit)).length;

/** Collapses whitespace runs to one space and trims, keeping for every kept code point its index in the raw code point array. */
function collapseWithMap(text) {
  const raw = Array.from(text);
  const chars = [];
  const map = [];
  let runStart = -1;
  for (let index = 0; index < raw.length; index += 1) {
    if (/\s/.test(raw[index])) {
      if (runStart === -1 && chars.length > 0) runStart = index;
      continue;
    }
    if (runStart !== -1) { chars.push(' '); map.push(runStart); runStart = -1; }
    chars.push(raw[index]);
    map.push(index);
  }
  return { raw, chars, map };
}

/**
 * Finds the quote on the page after whitespace collapse. Returns { charStart, charEnd, quote } (code points, quote = the raw page slice) or { reason }.
 * A quote that is too short or too long once collapsed (P21), absent, or present more than once is refused: never first-wins.
 */
export function locateQuote(pageText, quote) {
  if (typeof pageText !== 'string' || typeof quote !== 'string') return { reason: 'quote_not_on_page' };
  const wanted = collapseWithMap(quote).chars;
  if (wanted.length < TERM_PROVENANCE.quoteMin || wanted.length > TERM_PROVENANCE.quoteMax) return { reason: 'quote_length' };
  const page = collapseWithMap(pageText);
  const pageString = page.chars.join('');
  const needle = wanted.join('');
  const unitToCodePoint = new Int32Array(pageString.length + 1);
  let unit = 0;
  page.chars.forEach((char, codePoint) => { for (let k = 0; k < char.length; k += 1) unitToCodePoint[unit + k] = codePoint; unit += char.length; });
  unitToCodePoint[pageString.length] = page.chars.length;
  const hits = [];
  for (let at = pageString.indexOf(needle); at !== -1; at = pageString.indexOf(needle, at + 1)) hits.push(at);
  if (hits.length === 0) return { reason: 'quote_not_on_page' };
  if (hits.length > 1) return { reason: 'quote_ambiguous' };
  const first = unitToCodePoint[hits[0]];
  const last = first + wanted.length - 1;
  const charStart = page.map[first];
  const charEnd = page.map[last] + 1;
  const stored = page.raw.slice(charStart, charEnd).join('');
  const length = charEnd - charStart;
  if (length < TERM_PROVENANCE.quoteMin || length > TERM_PROVENANCE.quoteMax) return { reason: 'quote_length' };
  return { charStart, charEnd, quote: stored };
}

// ---- value tokens -----------------------------------------------------------------------------------------------------------
const scaleOf = word => (word ? (/^cr/i.test(word) ? 1e7 : 1e5) : 1);
const paiseOf = (number, word) => {
  const paise = Math.round(Number(number) * scaleOf(word) * 100);
  return Number.isSafeInteger(paise) ? paise : null;
};

function* amountTokens(text, from, to) {
  const found = [];
  for (const match of text.matchAll(AMOUNT_PREFIXED)) {
    const number = `${match[1].replace(/,/g, '')}${match[2] ? `.${match[2]}` : ''}`;
    found.push({ start: match.index, end: match.index + match[0].length, kind: 'amount', n: paiseOf(number, match[3]) });
  }
  for (const match of text.matchAll(AMOUNT_UNITED)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!found.some(item => start < item.end && item.start < end)) found.push({ start, end, kind: 'amount', n: paiseOf(match[1], match[2]) });
  }
  yield* found.filter(item => item.start >= from && item.end <= to && item.n !== null).sort((a, b) => a.start - b.start);
}

function* percentTokens(text, from, to, kind, termGroup) {
  for (const match of text.matchAll(PERCENT)) {
    const start = match.index;
    const end = start + match[0].length;
    if (start < from || end > to) continue;
    const scaled = Number(match[1]) * 100;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) continue;
    // WHY the peek runs past `to`: the "of the sum insured" qualifier often sits just after the quote or span the token was found in.
    const tail = text.slice(end, end + 120).split(/[\n;|]/)[0];
    const tokenKind = OF_SI.test(tail) ? 'percent_of_si' : OF_CLAIM.test(tail) || (termGroup === 'share' && !/^\s*of\b/i.test(tail)) ? 'percent_of_claim' : null;
    if (tokenKind === kind) yield { start, end, kind, n: Math.round(scaled) };
  }
}

function* durationTokens(text, from, to, kind) {
  const unit = kind === 'days' ? 'days?' : 'months?|years?';
  for (const match of text.matchAll(durationRegex(unit))) {
    const start = match.index;
    const end = start + match[0].length;
    if (start < from || end > to) continue;
    const word = (match[1] ?? match[3] ?? '').toLowerCase();
    const digits = match[2] ?? match[4];
    const wordValue = word ? WORD_VALUES[word] : null;
    const digitValue = digits === undefined ? null : Number(digits);
    const mismatch = wordValue !== null && digitValue !== null && wordValue !== digitValue;
    const count = digitValue ?? wordValue;
    const years = /^y/i.test(match[5]);
    yield { start, end, kind, n: kind === 'months' && years ? count * 12 : count, wordsMismatch: mismatch };
  }
}

function* countTokens(text, from, to) {
  for (const match of text.matchAll(COUNT)) {
    const start = match.index;
    const end = start + match[0].length;
    if (start >= from && end <= to) yield { start, end, kind: 'count', n: Number(match[1]) };
  }
}

/** All tokens of one value kind inside text[from, to), in text order. Percent kinds are told apart by the words that follow the token. */
function tokensOf(kind, text, { from = 0, to = text.length, termGroup = null } = {}) {
  if (kind === 'amount') return [...amountTokens(text, from, to)];
  if (kind === 'percent_of_si' || kind === 'percent_of_claim') return [...percentTokens(text, from, to, kind, termGroup)];
  if (kind === 'days' || kind === 'months') return [...durationTokens(text, from, to, kind)];
  if (kind === 'count') return [...countTokens(text, from, to)];
  return [];
}

const PARSE_ORDER = ['amount', 'percent_of_si', 'percent_of_claim', 'days', 'months', 'count'];

/** Parses the model's value_text for the kind it claims. Returns { value } or { reason }. */
export function parseValueText(kind, text, per, termGroup) {
  if (kind === 'none') return { value: { kind: 'none', n: null, unit: TERM_VALUE.unitByKind.none, per: null } };
  if (typeof text !== 'string' || !PARSE_ORDER.includes(kind)) return { reason: 'value_unparsed' };
  if (per !== null && per !== undefined && !TERM_VALUE.per.includes(per)) return { reason: 'value_unparsed' };
  const [token] = tokensOf(kind, text, { termGroup });
  if (!token) {
    const other = PARSE_ORDER.filter(candidate => candidate !== kind && candidate !== 'count').some(candidate => tokensOf(candidate, text, { termGroup }).length > 0);
    return { reason: other ? 'value_kind_mismatch' : 'value_unparsed' };
  }
  if (token.wordsMismatch) return { reason: 'value_words_mismatch' };
  return { value: { kind, n: token.n, unit: TERM_VALUE.unitByKind[kind], per: per ?? null } };
}

// ---- labels in text ---------------------------------------------------------------------------------------------------------
function labelMatches(termKey, text) {
  const regex = LABEL_REGEX.get(termKey);
  if (!regex) return [];
  const out = [];
  for (const match of text.matchAll(regex)) out.push({ termKey, start: match.index, end: match.index + match[0].length });
  return out;
}

const otherLabelMatches = (termKey, text) => TERM_KEYS.filter(key => key !== termKey).flatMap(key => labelMatches(key, text)).sort((a, b) => a.start - b.start);
const overlaps = (a, b) => a.start < b.end && b.start < a.end;

// ---- page geometry ---------------------------------------------------------------------------------------------------------
// The raw lines a span touches: from the start of its first line to the end of its last line.
function lineBounds(text, start, end) {
  const from = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
  const last = Math.max(start, end - 1);
  const next = text.indexOf('\n', last);
  return { from, to: next === -1 ? text.length : next };
}

function sentenceBounds(text, index) {
  let from = 0;
  let to = text.length;
  for (const match of text.matchAll(/[.;]\s|\n/g)) {
    const boundaryEnd = match.index + match[0].length;
    if (boundaryEnd <= index) from = boundaryEnd;
    else if (match.index >= index) { to = match.index; break; }
  }
  return { from, to };
}

// ---- conditions (step 4) ---------------------------------------------------------------------------------------------------
const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);

function ageBand(text) {
  let match = /(\d{1,3})\s*(?:-|to)\s*(\d{1,3})/i.exec(text);
  if (match) return { min_years: Number(match[1]), max_years: Number(match[2]) };
  match = /(\d{1,3})\s*(?:years?)?\s*(?:and\s+)?(?:above|or\s+more|\+)/i.exec(text);
  if (match) return { min_years: Number(match[1]), max_years: null };
  match = /(?:up\s+to|below|under)\s*(\d{1,3})/i.exec(text);
  if (match) return { min_years: null, max_years: Number(match[1]) };
  return null;
}

function sumInsuredBand(text) {
  const amounts = [...amountTokens(text, 0, text.length)];
  const between = amounts.length === 2 && /^\s*(?:-|–|—|to)\s*$/i.test(text.slice(amounts[0].end, amounts[1].start));
  if (between) return { min_paise: amounts[0].n, max_paise: amounts[1].n };
  if (amounts.length !== 1) return null;
  const [amount] = amounts;
  if (/(?:and\s+)?(?:above|or\s+more|\+)/i.test(text.slice(amount.end))) return { min_paise: amount.n, max_paise: null };
  if (/(?:up\s+to|below|under)\s*$/i.test(text.slice(0, amount.start))) return { min_paise: null, max_paise: amount.n };
  return null;
}

function conditionValue(key, text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (key === 'plan_variant') return trimmed;
  if (key === 'zone') return /^[A-Za-z0-9 -]{1,20}$/.test(trimmed) ? trimmed : null;
  if (key === 'age_band') return ageBand(trimmed);
  if (key === 'si_band') return sumInsuredBand(trimmed);
  if (key === 'member_type') return MEMBER_RELATIONSHIPS.includes(trimmed.toLowerCase()) ? trimmed.toLowerCase() : null;
  if (key === 'addon_required') return slug(trimmed) || null;
  return null;
}

/** Maps the model's [{ key, text }] list to the W1 conditions object. Returns { conditions } or { reason: 'condition_unparsed' }. */
function mapConditions(list) {
  const conditions = {};
  for (const item of Array.isArray(list) ? list : []) {
    if (item === null || typeof item !== 'object' || Object.hasOwn(conditions, item.key)) return { reason: 'condition_unparsed' };
    const value = conditionValue(item.key, item.text);
    if (value === null || value === undefined) return { reason: 'condition_unparsed' };
    conditions[item.key] = value;
  }
  return validateTermConditions(conditions).ok ? { conditions } : { reason: 'condition_unparsed' };
}

// ---- exclusion code layout (clause-verdict.js:317-321 copied) --------------------------------------------------------------
// Where the code sits tells which text it labels. Head: "Heading: Code - Excl08: text" or "(Code- Excl08) text". Tail: the clause ends with the code.
// Anything else is a code the line windowing moved next to another clause: never trusted.
function codeLayout(clause, match) {
  const after = clause.slice(match.index + match[0].length);
  if (/^\s*\)?\s*[:\-–—]/.test(after) || /\(\s*$/.test(clause.slice(0, match.index))) return 'head';
  return after.replace(/[\s).;:]+/g, '') === '' ? 'tail' : 'loose';
}

const CODE_WITH_PREFIX = /\bCode\s*[–—-]\s*Excl\s?(\d{2})\b/gi;
const CODE_BARE = /\bExcl\s?(\d{2})\b/gi;

/** Every exclusion code token of a clause with its layout. A "Code - ExclNN" token is judged as a whole; a bare token only where no prefixed one covers it. */
export function codeTokens(clause) {
  const out = [];
  const covered = [];
  for (const match of clause.matchAll(CODE_WITH_PREFIX)) {
    out.push({ number: match[1], index: match.index, layout: codeLayout(clause, match) });
    covered.push([match.index, match.index + match[0].length]);
  }
  for (const match of clause.matchAll(CODE_BARE)) {
    if (covered.some(([from, to]) => match.index >= from && match.index < to)) continue;
    out.push({ number: match[1], index: match.index, layout: codeLayout(clause, match) });
  }
  return out.sort((a, b) => a.index - b.index);
}

const nfkcCollapse = text => text.normalize('NFKC').replace(/\s+/g, ' ').trim();

/** The clauseSegments segment that holds the span (compared after NFKC and whitespace collapse), or null. */
function segmentHolding(pageText, spanText) {
  const wanted = nfkcCollapse(spanText);
  if (!wanted) return null;
  const segment = clauseSegments(pageText).find(candidate => candidate.includes(wanted));
  return segment === undefined ? null : { text: segment, offset: segment.indexOf(wanted), length: wanted.length };
}

// ---- guard flags -----------------------------------------------------------------------------------------------------------
/**
 * Flags over the window W with the label-to-value region removed (that region is the claim itself, so "limited to" or "not" inside it must not
 * flag the row). `windowText` is W, [regionStart, regionEnd) the removed region, and the label lies at [labelStart, labelEnd) inside it.
 */
export function guardFlags({ windowText, regionStart, regionEnd, labelStart, labelEnd }) {
  const before = windowText.slice(0, regionStart);
  const after = windowText.slice(regionEnd);
  const scan = `${before}\n${after}`;
  const flags = new Set();
  for (const flag of GUARD_FLAGS) {
    if (flag === 'negation_near') continue;
    if (GUARD_PATTERNS[flag]?.test(scan)) flags.add(flag);
  }
  for (const match of before.matchAll(NEG)) if (before.length - (match.index + match[0].length) <= NEGATION_REACH) flags.add('negation_near');
  for (const match of after.matchAll(NEG)) if ((regionEnd - labelEnd) + match.index <= NEGATION_REACH) flags.add('negation_near');
  return GUARD_FLAGS.filter(flag => flags.has(flag));
}

// ---- the anchor (steps 5 to 7) ---------------------------------------------------------------------------------------------
const valuesEqual = (a, b) => a.kind === b.kind && a.n === b.n;
const stripZeroPhrase = sentence => sentence.replace(new RegExp(ZERO.source, 'ig'), ' ');
const hasNegation = text => new RegExp(NEG.source, 'i').test(text);

/**
 * Steps 5 to 7 on one located span. Returns { ok: true, windowText, regionStart, regionEnd, labelStart, labelEnd } for guardFlags, or { reason }.
 * `span` is [start, end) in UTF-16 units of pageText.
 */
function analyseSpan({ termKey, status, value, pageText, start, end }) {
  const group = groupOf(termKey);
  const spanText = pageText.slice(start, end);
  const own = labelMatches(termKey, spanText).map(item => ({ ...item, start: item.start + start, end: item.end + start }));
  // excl.18's name is also the cover.maternity label: it counts as an exclusion label only when the sentence holds the code or the word "excluded".
  const inExcludedSentence = item => {
    const bounds = sentenceBounds(pageText, item.start);
    return /Excl\s?\d{2}|excluded/i.test(pageText.slice(bounds.from, bounds.to));
  };
  const labels = termKey === 'excl.18' ? own.filter(item => /^excl/i.test(pageText.slice(item.start, item.end)) || inExcludedSentence(item)) : own;
  if (labels.length === 0) return { reason: 'anchor_label_missing' };
  const isValueRow = value.kind !== 'none' && !(group === 'wait' && value.n === 0);
  const zeroForm = !isValueRow && ((group === 'wait' && value.n === 0) || ((group === 'share' || group === 'limit') && status === 'covered' && value.kind === 'none'));

  if (isValueRow) {
    const first = labels[0];
    const firstTokens = tokensOf(value.kind, pageText, { from: first.end, to: end, termGroup: group });
    // Nearest label before V among the labels found in the span.
    const reference = firstTokens[0];
    const label = reference ? [...labels].reverse().find(item => item.end <= reference.start) ?? first : first;
    const after = pageText.slice(label.end, lineBounds(pageText, label.end, label.end + 1).to);
    const lead = after.replace(/^[\s:=,(|]+/, '');
    if (NIL_WORD.test(lead) || NIL_DASH.test(lead)) return { reason: 'nil_cell' };
    const token = tokensOf(value.kind, pageText, { from: label.end, to: end, termGroup: group })[0];
    if (!token) return { reason: 'anchor_value_missing' };
    // P34: a label on a "|" line must share its cell, on its own line, with the value; the header row followed by a value row is a fail-safe drop.
    const labelLine = lineBounds(pageText, label.start, label.end);
    if (pageText.slice(labelLine.from, labelLine.to).includes('|')) {
      const crossesLine = token.start >= labelLine.to;
      const crossesCell = pageText.slice(label.end, token.start).includes('|');
      if (crossesLine || crossesCell) return { reason: 'table_cell_split' };
    }
    if (!valuesEqual(token, value)) return { reason: 'anchor_value_mismatch' };
    const gap = pageText.slice(label.end, token.start);
    if (gap.length > 60 || /\d/.test(gap) || gap.includes('|') || otherLabelMatches(termKey, gap).length > 0 || !JOINER.test(gap)) return { reason: 'anchor_gap' };
    // Step 6: another term's label on the same line(s) that owns the very same token.
    const lines = lineBounds(pageText, start, end);
    const windowText = pageText.slice(lines.from, lines.to);
    for (const other of otherLabelMatches(termKey, windowText)) {
      const shifted = { start: other.start + lines.from, end: other.end + lines.from };
      if (overlaps(shifted, label)) continue;
      const nextToken = tokensOf(value.kind, pageText, { from: shifted.end, to: lines.to, termGroup: group })[0];
      if (!nextToken) continue;
      const otherGap = pageText.slice(shifted.end, nextToken.start);
      const joined = otherGap.length <= 60 && !/\d/.test(otherGap) && !otherGap.includes('|') && otherLabelMatches(other.termKey, otherGap).length === 0 && JOINER.test(otherGap);
      if (joined && valuesEqual(nextToken, value)) return { reason: 'nearby_label_same_token' };
    }
    return { ok: true, windowText, regionStart: label.start - lines.from, regionEnd: token.end - lines.from, labelStart: label.start - lines.from, labelEnd: label.end - lines.from };
  }

  // Rows without a value token: zero forms, polarity rows and exclusion codes.
  const label = labels[0];
  const sentence = sentenceBounds(pageText, label.start);
  const sentenceText = pageText.slice(sentence.from, sentence.to);
  if (zeroForm && !ZERO.test(sentenceText)) return { reason: 'anchor_value_missing' };

  if (group === 'exclusion') {
    const number = /^excl\.\d\d$/.test(termKey) ? termKey.slice(5) : null;
    const spanCodes = [...spanText.matchAll(CODE_BARE)];
    if (number !== null && spanCodes.length > 0) {
      const segment = segmentHolding(pageText, spanText);
      const code = segment ? codeTokens(segment.text).find(item => item.number === number && item.index >= segment.offset - 12 && item.index < segment.offset + segment.length) : null;
      if (!spanCodes.some(item => item[1] === number) || !code || code.layout === 'loose') return { reason: 'excl_code_position' };
    } else if (!NOT_COVERED.test(sentenceText) && status !== 'unclear') {
      return { reason: 'polarity_missing' };
    }
  } else if (status === 'covered' && zeroForm) {
    if (hasNegation(stripZeroPhrase(sentenceText))) return { reason: 'polarity_mixed' };
  } else if (status === 'covered') {
    if (!COVER.test(sentenceText)) return { reason: 'polarity_missing' };
    if (hasNegation(sentenceText)) return { reason: 'polarity_mixed' };
  } else if (status === 'not_covered') {
    if (!NOT_COVERED.test(sentenceText)) return { reason: 'polarity_missing' };
  } else if (status === 'optional_addon') {
    if (!ADDON.test(sentenceText)) return { reason: 'polarity_missing' };
  }

  // The flag window for rows without a value is the clause segment holding the span, else the lines the span touches.
  const segment = segmentHolding(pageText, spanText);
  if (segment) {
    const inSegment = labelMatches(termKey, segment.text).find(item => item.start >= segment.offset - 12 && item.start < segment.offset + segment.length);
    if (inSegment) return { ok: true, windowText: segment.text, regionStart: inSegment.start, regionEnd: inSegment.end, labelStart: inSegment.start, labelEnd: inSegment.end };
  }
  const lines = lineBounds(pageText, start, end);
  return { ok: true, windowText: pageText.slice(lines.from, lines.to), regionStart: label.start - lines.from, regionEnd: label.end - lines.from, labelStart: label.start - lines.from, labelEnd: label.end - lines.from };
}

/**
 * Re-proves one stored span from the page alone (E13, G3): label, value, joiner, nearby label, code position and polarity.
 * Returns { ok: true } or { reason }. `value` is the W1 value object; charStart and charEnd are code points.
 */
export function anchorCheck({ termKey, status, value, pageText, charStart, charEnd }) {
  if (!TERM_KEYS.includes(termKey) || typeof pageText !== 'string' || value === null || typeof value !== 'object') return { reason: 'term_invalid' };
  const start = unitOfCodePoint(pageText, charStart);
  const end = unitOfCodePoint(pageText, charEnd);
  const result = analyseSpan({ termKey, status, value, pageText, start, end });
  return result.ok ? { ok: true } : { reason: result.reason };
}

// ---- checkRow (spec 6, steps 1 to 9) -----------------------------------------------------------------------------------------
const CONDITION_PHRASE = { age: /\b\d{2}\s*years\b|\bage\b/i, zone: /\bzone\b/i };

/**
 * Checks one candidate row against the fresh pack document. The first failing step names the reason.
 * candidate: { reader, term_key, status, page_number, quote, value_kind?, value_text?, per?, value?, conditions?, gate_changed? }
 * document: a parsePack document { sha256, sourcePages: [{ pageNumber, text, pageSha256 }] }.
 * Returns { row } (flat, the W1 fields plus provenance) or { reason }.
 */
export function checkRow(candidate, { document, fssVersionId }) {
  const termKey = candidate?.term_key;
  if (!TERM_KEYS.includes(termKey)) return { reason: 'term_invalid' };
  const group = groupOf(termKey);
  const pages = document?.sourcePages ?? document?.pages ?? [];
  const page = pages.find(item => (item.pageNumber ?? item.page_number) === candidate.page_number);
  // 1 page
  if (!page) return { reason: 'page_unknown' };
  const pageText = page.text;
  const pageSha256 = page.pageSha256 ?? page.page_sha256;
  // 2 locate
  const located = locateQuote(pageText, candidate.quote);
  if (located.reason) return { reason: located.reason === 'quote_not_on_page' && candidate.gate_changed === true ? 'gate_changed' : located.reason };
  // 3 value
  let value = candidate.value;
  if (value === undefined) {
    const parsed = parseValueText(candidate.value_kind, candidate.value_text, candidate.per ?? null, group);
    if (parsed.reason) return { reason: parsed.reason };
    value = parsed.value;
  }
  // 4 conditions
  const mapped = mapConditions(candidate.conditions ?? []);
  if (mapped.reason) return { reason: mapped.reason };
  const { conditions } = mapped;
  const start = unitOfCodePoint(pageText, located.charStart);
  const end = unitOfCodePoint(pageText, located.charEnd);
  if (termKey === 'share.copay_age' && !conditions.age_band) return { reason: 'condition_missing' };
  if (termKey === 'share.copay_zone' && !conditions.zone) return { reason: 'condition_missing' };
  // 5 to 7 anchor, nearby label, rows without a value
  const analysis = analyseSpan({ termKey, status: candidate.status, value, pageText, start, end });
  if (!analysis.ok) return { reason: analysis.reason };
  // An unconditioned co-payment row whose own lines print an age or zone phrase is really a conditioned term (P20 puts polarity first).
  if (termKey === 'share.copay') {
    const lineText = pageText.slice(...Object.values(lineBounds(pageText, start, end)));
    if (CONDITION_PHRASE.age.test(lineText) || CONDITION_PHRASE.zone.test(lineText)) return { reason: 'condition_missing' };
  }
  // 8 flags
  const flags = guardFlags(analysis);
  // 9 W1
  const provenance = {
    fss_version_id: fssVersionId, document_sha256: document.sha256, page_number: candidate.page_number, page_sha256: pageSha256,
    quote: located.quote, char_start: located.charStart, char_end: located.charEnd,
  };
  if (group === 'exclusion' && ((candidate.status === 'covered' && !flags.includes('waiver_line')) || (candidate.status === 'optional_addon' && !flags.includes('buyback_line')))) {
    return { reason: 'status_flag_missing' };
  }
  const read = { term_key: termKey, status: candidate.status, trust: 'extracted_unverified', reader: candidate.reader, agree_count: 1, guard_flags: flags, value, conditions, provenance };
  if (!validateTermRead(read).ok) return { reason: 'term_invalid' };
  return {
    row: {
      reader: candidate.reader, term_key: termKey, status: candidate.status, value, conditions, guard_flags: flags, fss_version_id: fssVersionId,
      document_sha256: document.sha256, page_number: candidate.page_number, page_sha256: pageSha256, quote: located.quote, char_start: located.charStart, char_end: located.charEnd,
    },
  };
}

export { EXCL_CODE_TO_TERM_KEY };
