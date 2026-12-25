// Table-driven normalisers for policy facts. Pure: no I/O, no model, never throws on odd text (returns null).
//
// Each kind has two functions:
//   scan(text)     the segments of a text that could hold a value of that kind (bounded work, no backtracking-heavy patterns)
//   parse(segment) one segment -> a value object, or null when it is not a value of that kind
// `valuesIn(kind, text)` is scan + parse: the evidence verifier runs it on a quote to prove the stored value is really printed there.
//
// Conventions (FOR REVIEW):
//   * Money is INR in minor units (paise). Lakh = 100,000 and crore = 10,000,000 rupees. A "per day" style rate is not a plain amount and is refused.
//   * Dates are the printed calendar date (Indian day-first order for dd/mm/yyyy), with no time zone and no time. IST is the assumed calendar.
//   * Durations become days: a year is 365 days, a month is 30 days, and twelve months carry into a year first (36 months = 3 years = 1095 days).
//     The printed amount and unit are kept in the sealed value so nothing printed is lost.
//   * Percentages become basis points (1% = 100 bp).
//   * A seller is never inferred: only a printed word gives a type, and "direct" needs that exact word.

import { createHash } from 'node:crypto';
import { normalizeValue } from '../policy-structuring/validator.js';

export const NORMALISER_VERSION = 'pf-norm.1';

const MAX_TEXT = 4000;
const MAX_SEGMENTS = 50;
const MAX_MINOR = 10_000_000_000_000; // 100 billion rupees: far above any cover, rejects runaway numbers

export const AMOUNT_BANDS = Object.freeze(['lt_10k', '10k_50k', '50k_1l', '1l_5l', '5l_10l', '10l_25l', '25l_50l', '50l_1cr', 'gte_1cr']);

/** The coarse plaintext band of an amount in paise. */
export function amountBand(amountMinor) {
  const rupees = amountMinor / 100;
  if (rupees < 10_000) return 'lt_10k';
  if (rupees < 50_000) return '10k_50k';
  if (rupees < 100_000) return '50k_1l';
  if (rupees < 500_000) return '1l_5l';
  if (rupees < 1_000_000) return '5l_10l';
  if (rupees < 2_500_000) return '10l_25l';
  if (rupees < 5_000_000) return '25l_50l';
  if (rupees < 10_000_000) return '50l_1cr';
  return 'gte_1cr';
}

const nfc = text => (typeof text === 'string' ? text.normalize('NFC') : '');
const bounded = text => nfc(text).slice(0, MAX_TEXT);
const matches = (pattern, text) => [...bounded(text).matchAll(pattern)].slice(0, MAX_SEGMENTS).map(match => match[0]);

// ---- money ----

const MONEY_SCAN = /(?:₹|\brs\b\.?|\binr\b|\brupees\b)\s*\d[\d,]{0,20}(?:\.\d{1,2})?(?:\s*(?:lakhs?|lacs?|crores?|cr|l)\b)?(?:\s*\/-)?|\d[\d,]{0,20}(?:\.\d{1,2})?\s*(?:lakhs?|lacs?|crores?)\b|\d[\d,]{0,20}\s*\/-|\d[\d,]{0,20}(?:\.\d{1,2})?\s*\(\s*rupees\b[^)]{0,100}\)/gi;

function parseMoney(segment) {
  const stripped = nfc(segment).replace(/\([^)]*\)/g, ' ').replace(/\b(?:only|rupees)\b/gi, ' ');
  const value = normalizeValue('money', stripped);
  if (!value || value.per || !Number.isSafeInteger(value.amountMinor) || value.amountMinor < 0 || value.amountMinor > MAX_MINOR) return null;
  return { amountMinor: value.amountMinor, currency: 'INR' };
}

// ---- dates ----

const MONTH_NAMES = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const DATE_TOKEN = new RegExp(`\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}[/-]\\d{1,2}[/-]\\d{4}\\b|\\b\\d{1,2}(?:st|nd|rd|th)?[\\s-](?:${MONTH_NAMES})\\.?,?[\\s-]\\d{4}\\b`, 'gi');

function parseDate(segment) {
  const value = normalizeValue('date', nfc(segment).replace(/(\d)(?:st|nd|rd|th)\b/gi, '$1').replace(/,/g, ' '));
  if (!value?.iso) return null;
  const year = Number(value.iso.slice(0, 4));
  return year >= 1990 && year <= 2100 ? { iso: value.iso } : null;
}

const dayNumber = iso => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

function dateTokens(text) {
  return matches(DATE_TOKEN, text);
}

function scanDateRange(text) {
  const tokens = dateTokens(text);
  return tokens.length === 2 ? [bounded(text)] : [];
}

function parseDateRange(segment) {
  const tokens = dateTokens(segment);
  if (tokens.length !== 2) return null;
  const [start, end] = tokens.map(parseDate);
  if (!start || !end || start.iso > end.iso) return null;
  const days = dayNumber(end.iso) - dayNumber(start.iso) + 1;
  return days >= 1 && days <= 36_600 ? { startIso: start.iso, endIso: end.iso, days } : null;
}

// ---- durations (days, with the printed units kept) ----

// Read as tokens, not with one regex: a regex that fails on the start of a compound number silently matches its tail
// ("thirty six" read as 6). Every word of a number is accounted for, or the whole duration stays unread.
const UNITS = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
export const NUMBER_WORDS = Object.freeze([...UNITS, ...TENS]);
const WORD_NUMBERS = new Map([...UNITS.map((word, index) => [word, index + 1]), ...TENS.map((word, index) => [word, (index + 2) * 10])]);
const MULTIPLIERS = new Set(['hundred', 'hundreds', 'thousand', 'thousands', 'half', 'quarter', 'dozen', 'lac', 'lacs', 'lakh', 'lakhs', 'crore', 'crores', 'zero']);
const LONG_NUMBER_WORDS = [...WORD_NUMBERS.keys(), ...MULTIPLIERS].filter(word => word.length >= 5);
// Real words one edit from a number word: none of them is a misspelling.
const REAL_WORDS = new Set(('there weight height right light might night fight sight eighth fifth sixth seventh ninth tenth thirteenth fourteenth fifteenth '
  + 'sixteenth seventeenth eighteenth nineteenth twentieth thirtieth server sever seen').split(' '));
// Characters a PDF puts in without printing them, and dashes that print like a hyphen.
export const INVISIBLE_CHARACTERS = /[\u00AD\u200B-\u200D\u2060\uFEFF]/g;
const INVISIBLE = new RegExp(INVISIBLE_CHARACTERS.source);
const HYPHEN_LOOKALIKE = /[\u2010-\u2012\u2015\u2212]/;
const UNIT_WORD = /^(?:years?|yrs?|months?|days?)$/;
const GLUED_UNIT = /^(\d+)(years?|yrs?|months?|days?)$/;
const TOKEN = /[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
// A long dash separates clauses, so it never joins the words of one number, but it still hides what a number belongs to.
const JOINING_DASHES = new Set(['-', '–']);
// A bracket that repeats a count is a few words.
const MAX_ECHO_TOKENS = 6;
const DASHES = new Set([...JOINING_DASHES, '—']);
const OPENERS = new Set(['(', '[']);
const PAIRS = Object.freeze({ ')': '(', ']': '[' });
const unitOf = raw => (raw.startsWith('y') ? 'year' : raw.startsWith('m') ? 'month' : 'day');
const UNIT_RANK = Object.freeze({ year: 0, month: 1, day: 2 });

/** True when one substitution, insertion, deletion or swap of neighbours turns `word` into `target`. */
function oneEditApart(word, target) {
  if (word === target || Math.abs(word.length - target.length) > 1) return false;
  let at = 0;
  while (at < word.length && word[at] === target[at]) at += 1;
  if (word.length !== target.length) {
    return word.length > target.length ? word.slice(at + 1) === target.slice(at) : word.slice(at) === target.slice(at + 1);
  }
  if (word.slice(at + 1) === target.slice(at + 1)) return true;
  return word[at] === target[at + 1] && word[at + 1] === target[at] && word.slice(at + 2) === target.slice(at + 2);
}
const misspelt = word => word.length >= 5 && !WORD_NUMBERS.has(word) && !MULTIPLIERS.has(word) && !REAL_WORDS.has(word) && LONG_NUMBER_WORDS.some(target => oneEditApart(word, target));

const isNumberWord = token => WORD_NUMBERS.has(token?.text);
const isDigits = token => /^\d+$/.test(token?.text ?? '');
// A code such as "excl01" ends in a digit, so what follows it is as unclear as after any other number.
const endsInDigit = token => /\p{N}$/u.test(token?.text ?? '');
const isBlockerWord = token => token !== undefined && (MULTIPLIERS.has(token.text) || misspelt(token.text));
const isNumberish = token => endsInDigit(token) || isNumberWord(token) || isBlockerWord(token);

function tokensOf(text) {
  const tokens = [];
  for (const match of text.matchAll(TOKEN)) {
    const glued = GLUED_UNIT.exec(match[0]);
    const pieces = glued ? [glued[1], glued[2]] : [match[0]];
    let start = match.index;
    for (const piece of pieces) {
      tokens.push({ text: piece, start, end: start + piece.length });
      start += piece.length;
    }
  }
  return tokens;
}

const skipDash = (tokens, at) => (JOINING_DASHES.has(tokens[at]?.text) ? at - 1 : at);

/** The "hundred" form around the "hundred" at `at`: "a", one to nine or nothing before it, and `rest` (0 to 99) already read after it. */
function hundredForm(tokens, at, rest) {
  const before = skipDash(tokens, at - 1);
  const times = tokens[before]?.text === 'a' ? 1 : WORD_NUMBERS.get(tokens[before]?.text);
  return times < 10 ? { kind: 'hundred', value: times * 100 + rest, from: before } : { kind: 'hundred', value: 100 + rest, from: at };
}

/** The number that ends at token `end`, written in digits or in words; null when nothing number-like stands there. */
function numberEndingAt(tokens, end) {
  const last = tokens[end];
  if (isDigits(last)) return { kind: 'digits', value: last.text.length <= 4 ? Number(last.text) : null, from: end };
  if (last?.text === 'hundred') return hundredForm(tokens, end, 0);
  if (!isNumberWord(last)) return endsInDigit(last) || isBlockerWord(last) ? { kind: 'unclear', value: null, from: end } : null;
  const words = [last.text];
  let from = end;
  for (;;) {
    let previous = from - 1;
    if (tokens[previous] && (JOINING_DASHES.has(tokens[previous].text) || tokens[previous].text === 'and')) previous -= 1;
    if (!isNumberWord(tokens[previous])) break;
    words.unshift(tokens[previous].text);
    from = previous;
  }
  const [first, second] = words.map(word => WORD_NUMBERS.get(word));
  const value = words.length === 1 ? first : words.length === 2 && first >= 20 && first % 10 === 0 && second < 10 ? first + second : null;
  let at = skipDash(tokens, from - 1);
  if (tokens[at]?.text === 'and' || tokens[at]?.text === '&') at = skipDash(tokens, at - 1);
  if (value !== null && value < 100 && tokens[at]?.text === 'hundred') return hundredForm(tokens, at, value);
  return { kind: 'words', value, from };
}

// A "hundred" form is trusted only as the second print of a figure: on its own it is one dropped word from another number.
const lacksFigure = (number, other) => number.kind === 'hundred' && other?.kind !== 'digits';
const printedTwice = (number, other) => number.value === other.value && !lacksFigure(number, other) && !lacksFigure(other, number);

/** Closing bracket index to opening bracket index, matched in one pass so a long group is never mistaken for a stray bracket. */
function bracketPairs(tokens) {
  const pairs = new Map();
  const waiting = [];
  for (const [index, token] of tokens.entries()) {
    if (OPENERS.has(token.text)) waiting.push(index);
    else if (Object.hasOwn(PAIRS, token.text) && waiting.length > 0) pairs.set(index, waiting.pop());
  }
  return pairs;
}

const groupHoldsNumberWord = (tokens, open, close) => tokens.slice(open + 1, close).some(token => isNumberWord(token) || isBlockerWord(token));
// "(thirty) six" runs on from the group's number; "(one per year) 30" does not.
const groupEndsInNumberWord = (tokens, close) => isNumberWord(tokens[close - 1]) || isBlockerWord(tokens[close - 1]);

// Policies print the exclusion code or clause number right before the wait ("Excl01 36 months"); that number names a place.
const LETTERS_THEN_DIGITS = /^\p{L}+\p{N}+$/u;
// Words that name a clause. Their number stays a reference across a spaced dash ("excl 01 - 36 months").
const CLAUSE_WORDS = new Set(['excl', 'exclusion', 'code', 'clause', 'section', 'sec', 'para', 'item', 'point', 'note', 'annexure', 'sl', 'sr']);
// Everyday labels also number things, but a dash after their number is as likely a range ("year 1 - 2 years").
const REFERENCE_WORDS = new Set([...CLAUSE_WORDS, 's', 'no', 'number', 'cl', 'plan', 'option', 'benefit', 'table', 'part', 'year']);
// The letters that make "letters-digits" a code; "exel" is a printed slip for "excl".
const DASHED_CODE_WORDS = new Set([...CLAUSE_WORDS, 'exel', 'covid']);
const AFTER_REFERENCE = new Set([...DASHES, ':', '|', ')', ',']);

const isLetterCode = (tokens, at) => LETTERS_THEN_DIGITS.test(tokens[at]?.text ?? '');

// A mark that opens or closes the text touches nothing on that side.
const touches = (tokens, at) => tokens[at - 1]?.end === tokens[at].start && tokens[at].end === tokens[at + 1]?.start;

/** "4.2" or "c.1": the last part of a dotted number. */
const isDotted = (tokens, at) => isDigits(tokens[at]) && tokens[at - 1]?.text === '.' && /^(?:\d+|\p{L})$/u.test(tokens[at - 2]?.text ?? '') && touches(tokens, at - 1);

/** Letters and digits held together by a hyphen, as in "excl-01". */
const isDashedCode = (tokens, at) => isDigits(tokens[at]) && JOINING_DASHES.has(tokens[at - 1]?.text) && /^\p{L}+$/u.test(tokens[at - 2]?.text ?? '')
  && !isNumberWord(tokens[at - 2]) && !isBlockerWord(tokens[at - 2]) && touches(tokens, at - 1);

// Other words held by a hyphen are not codes: in "waiting period-24 36 months" the 24 is part of an unclear number.
const isDashedReference = (tokens, at) => isDashedCode(tokens, at) && DASHED_CODE_WORDS.has(tokens[at - 2].text);

/** Whether the token at `at` ends a clause reference: a code, or a number such as "4.2" printed after a word like "section". */
function isReference(tokens, at, words = REFERENCE_WORDS) {
  if (isLetterCode(tokens, at) || isDashedReference(tokens, at)) return true;
  if (!isDigits(tokens[at])) return false;
  let index = at;
  while (isDotted(tokens, index)) index -= 2;
  // A colon usually starts the value ("note: 12-24 months"); only a dotted number followed at once by the amount is surely a place.
  const colonAllowed = index !== at && (isDigits(tokens[at + 1]) || isNumberWord(tokens[at + 1]));
  index -= 1;
  while (tokens[index]?.text === '.' || (colonAllowed && tokens[index]?.text === ':')) index -= 1;
  const word = tokens[index]?.text;
  // "1 year 6 - 9 months": there "year" is the unit of the number before it, not the name of a place.
  if (word === 'year' && isNumberish(tokens[index - 1])) return false;
  return words.has(word);
}

/** Whether only separators stand between a clause reference and the amount that starts at `from`. */
function followsReference(tokens, from) {
  // A dotted number needs no word in front of it when only space separates it from the amount ("1.1 24 months").
  if (isDotted(tokens, from - 1) && tokens[from - 1].end < tokens[from].start) return true;
  let index = from - 1;
  // "1,095" is one number even after "clause": its comma is a thousands mark, not a separator.
  const mark = tokens[index];
  if (mark?.text === ',' && isDigits(tokens[index - 1]) && (mark.end === tokens[from].start || /^0\d\d$/.test(tokens[from].text))) return false;
  let crossedDash = false;
  for (; AFTER_REFERENCE.has(tokens[index]?.text); index -= 1) crossedDash ||= DASHES.has(tokens[index].text);
  return isReference(tokens, index, crossedDash ? CLAUSE_WORDS : REFERENCE_WORDS);
}

/** Whether what stands directly before an amount makes it a piece of a larger or unclear number. */
function partOfLargerNumber(tokens, pairs, from) {
  const before = tokens[from - 1];
  if (!before) return false;
  const earlier = tokens[from - 2];
  const touching = before.end === tokens[from].start;
  // "12-24" typed tight is a range wherever it stands; a reference is set off with spaces ("excl 01 - 36") or letters ("excl01-36").
  if (DASHES.has(before.text) && touching && isDigits(tokens[from]) && isDigits(earlier) && earlier.end === before.start) return true;
  if (followsReference(tokens, from)) return false;
  if (endsInDigit(before) || isNumberWord(before) || isBlockerWord(before)) return true;
  // A dash or slash after "(thirty six)" runs on from that number just as it would without the brackets.
  const runsOnFrom = at => isNumberish(tokens[at]) || (pairs.has(at) && groupEndsInNumberWord(tokens, at));
  // A slash offers alternatives ("36 / 24 months"), spaced or not, unless it only closes off a code ("excl01/36 months").
  if (before.text === '/') {
    const afterCode = isLetterCode(tokens, from - 2) || isDashedReference(tokens, from - 2);
    return !afterCode && runsOnFrom(from - 2);
  }
  if (before.text === ',' && isNumberWord(earlier) && isNumberWord(tokens[from])) return true;
  // "1. 30 days" is a list marker and a whole number; "2.5" and "1,095" are one number, so the mark must touch the amount.
  if (before.text === '.' || before.text === ',') {
    // "1, 095" is a thousands group typed with a space: no whole amount starts with a zero and has three digits.
    return endsInDigit(earlier) && (touching || /^0\d\d$/.test(tokens[from].text));
  }
  if (DASHES.has(before.text)) {
    let index = from - 2;
    while (tokens[index] && DASHES.has(tokens[index].text)) index -= 1;
    return runsOnFrom(index);
  }
  // A number joined on by any of these makes a list or a range ("30 and 60 days"), of which the amount is only one end.
  const joinsList = before.text === 'and' || before.text === '&';
  if (joinsList || before.text === 'to' || before.text === 'or') {
    // Only a glued code is surely not one of the listed numbers: "para 30 and 60 days" lists two waits.
    if (joinsList && isLetterCode(tokens, from - 2)) return false;
    return isNumberish(earlier) || (pairs.has(from - 2) && (isNumberish(tokens[from - 3]) || groupHoldsNumberWord(tokens, pairs.get(from - 2), from - 2)));
  }
  return Object.hasOwn(PAIRS, before.text) && groupEndsInNumberWord(tokens, from - 1);
}

/** The number ending at `end` that the amount may be restating, unless `namesPlace` says it only names a clause. */
const restatedAt = (tokens, end, namesPlace) => (namesPlace(tokens, end) ? null : numberEndingAt(tokens, end));

/**
 * The amount printed directly before the unit at `unitAt`: digits, words, or both forms of one number.
 * `amount` is null when something number-like is there but cannot be fully read; the result is null when nothing is.
 */
function amountBefore(tokens, pairs, unitAt) {
  const end = unitAt - 1;
  let found;
  if (Object.hasOwn(PAIRS, tokens[end]?.text ?? '')) {
    const open = pairs.get(end);
    if (open === undefined) {
      // A stray closing bracket ("36) months") hides nothing; the number in front of it is the amount.
      const stray = numberEndingAt(tokens, end - 1);
      found = stray && { amount: lacksFigure(stray) ? null : stray.value, from: stray.from };
    } else {
      const inside = numberEndingAt(tokens, end - 1);
      // Only a code such as "excl01" may stand before a bracket unchecked: "note: 36 (thirty) months" still disagrees.
      const outside = restatedAt(tokens, open - 1, isLetterCode);
      const matched = tokens[open].text === PAIRS[tokens[end].text];
      if (!matched || !inside || inside.from !== open + 1 || inside.value === null) {
        found = (inside || outside || groupHoldsNumberWord(tokens, open, end)) ? { amount: null, from: outside?.from ?? open } : null;
      } else if (!outside) found = { amount: lacksFigure(inside) ? null : inside.value, from: open };
      else found = { amount: printedTwice(inside, outside) ? inside.value : null, from: outside.from };
    }
  } else {
    const number = numberEndingAt(tokens, end);
    if (!number) return null;
    found = { amount: lacksFigure(number) ? null : number.value, from: number.from };
    const before = tokens[number.from - 1]?.text;
    // "36 (thirty six months)" and "36 - thirty six months" print one number twice: both must say the same.
    const restates = OPENERS.has(before) || (number.kind !== 'digits' && JOINING_DASHES.has(before));
    const other = restates ? restatedAt(tokens, number.from - 2, OPENERS.has(before) ? isLetterCode : isReference) : null;
    if (other && !(other.kind === 'digits' && number.kind === 'digits')) {
      found = { amount: printedTwice(number, other) ? number.value : null, from: other.from };
    }
  }
  if (found && found.amount !== null && partOfLargerNumber(tokens, pairs, found.from)) found = { amount: null, from: found.from };
  return found;
}

// What may sit between two units that belong to one phrase, when the second amount cannot be read.
const inOnePhrase = (tokens, from, to) => {
  let depth = 0;
  for (let index = from; index < to; index += 1) {
    const token = tokens[index];
    if (OPENERS.has(token.text)) depth += 1;
    else if (Object.hasOwn(PAIRS, token.text)) depth -= 1;
    else if (depth <= 0 && !isNumberish(token) && !DASHES.has(token.text) && !['.', ',', '/', '&', 'and', 'to', 'or'].includes(token.text)) return false;
  }
  return true;
};
const joins = (tokens, from, to) => to - from === 0 || (to - from === 1 && [',', 'and', '&'].includes(tokens[from].text));

// The reader as it was before compound numbers, teens and bracket forms were added (commit 14ade0d6), kept as a private baseline.
// Where today's reading gives the same days, nothing more is asked of it. A reading the baseline did not give is new, and a new
// reading is trusted only when the whole text prints one number: a list of joining words to refuse is never complete.
const BASELINE_WORDS = Object.freeze({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, twenty: 20, thirty: 30, sixty: 60, ninety: 90 });
const BASELINE_NUMBER = `\\d{1,4}|${Object.keys(BASELINE_WORDS).join('|')}`;
const BASELINE_UNIT = '(?:years?|yrs?|months?|days?)';
const BASELINE_SCAN = new RegExp(`\\b(?:${BASELINE_NUMBER})\\s*\\)?\\s*${BASELINE_UNIT}\\b(?:\\s*(?:,|and|&)?\\s*(?:${BASELINE_NUMBER})\\s*\\)?\\s*${BASELINE_UNIT}\\b){0,2}|\\b(?:nil|none)\\b`, 'gi');
const BASELINE_PART = new RegExp(`(${BASELINE_NUMBER})\\s*\\)?\\s*(years?|yrs?|months?|days?)\\b`, 'gi');

function baselineDays(source) {
  return matches(BASELINE_SCAN, source).map((segment) => {
    const text = segment.trim().toLowerCase();
    if (/^(?:nil|none)$/.test(text)) return 0;
    const parts = [...text.matchAll(BASELINE_PART)].map(match => ({ amount: /^\d+$/.test(match[1]) ? Number(match[1]) : BASELINE_WORDS[match[1]], unit: unitOf(match[2]) }));
    return durationOf(parts)?.days;
  }).filter(days => days !== undefined);
}

// Words that stand for a number without being one of the number words.
const OTHER_NUMBER_WORDS = new Set(['third', 'thirds', 'twice', 'thrice', 'double', 'triple', 'couple', 'sadhe', 'dhai', 'dedh', 'paune', 'sava']);
const isAnyNumber = token => /\p{N}/u.test(token.text) || isNumberWord(token) || isBlockerWord(token) || OTHER_NUMBER_WORDS.has(token.text);

// These say nothing about what the count is of, so the word behind them is the one judged ("excess of the" judges "excess").
const WORDS_LOOKED_THROUGH = new Set(['a', 'an', 'the', 'of', 'for', 'first']);
const WORDS_BEFORE_A_COUNT = new Set(['is', 'are', 'be', 'initial', 'expiry', 'completion', 'after', 'within', 'period', 'periods', 'waiting',
  'wait', 'ped', 'disease', 'diseases', 'maternity', 'illness', 'treatment', 'treatments', 'cover', 'coverage', 'condition', 'conditions', 'grace', 'look',
  'submission', 'intimation', 'hospitalisation', 'hospitalization', 'expenses', 'claim', 'claims', 'last', 'next', 'previous', 'preceding', 'prior']);
// Anywhere in the text these can deny a count or turn it into something added to or taken from a wait.
const WORDS_THAT_CHANGE_A_COUNT = new Set(['no', 'not', 'nil', 'none', 'never', 'without', 'waive', 'waived', 'waiver', 'except', 'excepting', 'excluding',
  'excluded', 'excess', 'reduce', 'reduced', 'reduction', 'minus', 'less', 'more', 'than', 'before', 'extend', 'extended', 'extension', 'additional',
  'extra', 'fraction', 'part', 'remaining', 'balance', 'maximum', 'minimum', 'further', 'last', 'exempt', 'exempted', 'waives', 'waiving', 'delete', 'deleted', 'deletion', 'remove', 'removed', 'removal',
  'lieu', 'na']);
// Forms that span several tokens: a contraction, "n.a.", and an age, which is not a wait.
const DENYING_FORMS = /n['\u2019\u2018\u02bc]t\b|\bn\.\s*a\b|\bof\s+age\b|\byears?\s+old\b/u;
// "excluded until/till/for/during" is the usual wording of a waiting period, so there it denies nothing about the count.
const WORDS_THAT_OPEN_AN_EXCLUDED_SPAN = new Set(['until', 'till', 'for', 'during']);
const MARKS_BEFORE_A_COUNT = new Set([':', '-', '(', '[', '|', '.', ',']);

/** The tokens of one list marker at the very start of the text: "3. ", "a) " or "(a) ", with a word after it. */
function listMarkerTokens(tokens) {
  const bracketed = tokens[0]?.text === '(';
  const at = bracketed ? 1 : 0;
  const [label, mark, next] = [tokens[at], tokens[at + 1], tokens[at + 2]];
  const isLabel = label !== undefined && (bracketed ? /^\p{L}$/u : /^(?:\d{1,2}|\p{L})$/u).test(label.text);
  const closes = isLabel && mark !== undefined && (bracketed ? mark.text === ')' : ['.', ')'].includes(mark.text)) && label.end === mark.start;
  if (!closes || next === undefined || next.start === mark.end || !/^\p{L}/u.test(next.text)) return new Set();
  return new Set(Array.from({ length: at + 2 }, (_, index) => index));
}

/** The tokens of a clause code tied to a reference word ("excl01", "excl. 01", "section 4.2") that no dash joins to what follows. */
function clauseCodeTokens(tokens) {
  const codes = new Set();
  for (let start = 0; start < tokens.length; start += 1) {
    if (!/\p{N}/u.test(tokens[start].text)) continue;
    let end = start;
    while (isDigits(tokens[end]) && tokens[end + 1]?.text === '.' && isDigits(tokens[end + 2])) end += 2;
    const glued = /^(\p{L}+)\p{N}+$/u.exec(tokens[start].text)?.[1];
    let before = start - 1;
    if (tokens[before]?.text === '.' || (JOINING_DASHES.has(tokens[before]?.text) && touches(tokens, before))) before -= 1;
    const tied = CLAUSE_WORDS.has(glued ?? tokens[before]?.text) || glued === 'exel';
    // "note 12, eighteen months": after a plain number a comma leaves open whether "note" names it at all.
    const commaAfterNumber = glued === undefined && tokens[end + 1]?.text === ',';
    if (tied && !commaAfterNumber && !DASHES.has(tokens[end + 1]?.text)) for (let index = start; index <= end; index += 1) codes.add(index);
    start = end;
  }
  return codes;
}

/** The tokens of a count printed again in brackets straight after the unit: "fifteen days (15)". */
function echoedCountTokens(tokens, pairs, unitAt, amount) {
  const open = unitAt + 1;
  for (let close = open + 2; close <= open + MAX_ECHO_TOKENS && close < tokens.length; close += 1) {
    if (pairs.get(close) !== open) continue;
    const echo = numberEndingAt(tokens, close - 1);
    return echo?.from === open + 1 && echo.value === amount ? Array.from({ length: close - open - 1 }, (_, index) => open + 1 + index) : [];
  }
  return [];
}

/**
 * Whether a reading the baseline did not give stands: the one count in the text, printed as a figure and in words, introduced by a
 * known word, not a kind of care, and nothing anywhere in the text that could deny it.
 */
function newReadingStands(text, tokens, pairs, phrases) {
  if (phrases.length !== 1 || phrases[0].parts.length !== 1) return false;
  const [{ from, unitAt, parts }] = phrases;
  const marker = listMarkerTokens(tokens);
  const codes = clauseCodeTokens(tokens);
  const echo = echoedCountTokens(tokens, pairs, unitAt, parts[0].amount);
  const printed = [...tokens.slice(from, unitAt), ...echo.map(index => tokens[index])];
  if (!printed.some(isDigits) || !printed.some(token => isNumberWord(token) || token.text === 'hundred')) return false;
  const excused = new Set([...marker, ...codes, ...echo]);
  if (tokens.some((token, index) => (index < from || index >= unitAt) && isAnyNumber(token) && !excused.has(index))) return false;
  if (DENYING_FORMS.test(text) || tokens.some((token, index) => WORDS_THAT_CHANGE_A_COUNT.has(token.text)
    && !(token.text === 'excluded' && WORDS_THAT_OPEN_AN_EXCLUDED_SPAN.has(tokens[index + 1]?.text)))) return false;
  // "fifteen day care treatments" counts treatments, not days of waiting.
  if (tokens[DASHES.has(tokens[unitAt + 1]?.text) ? unitAt + 2 : unitAt + 1]?.text === 'care') return false;
  let index = from - 1;
  while (index >= 0 && !marker.has(index) && (MARKS_BEFORE_A_COUNT.has(tokens[index].text) || WORDS_LOOKED_THROUGH.has(tokens[index].text))) index -= 1;
  if (index < 0 || marker.has(index) || codes.has(index)) return true;
  return WORDS_BEFORE_A_COUNT.has(tokens[index].text);
}

/** The phrase reaches over a count printed again after its unit, so the quoted segment still shows both forms to parse(). */
function includeEchoedCount(tokens, pairs, phrase) {
  const echo = echoedCountTokens(tokens, pairs, phrase.unitAt, phrase.parts[0].amount);
  if (echo.length > 0) phrase.end = tokens[echo.at(-1) + 1].end;
}

/** The text's duration phrases as the reader sees it, with a new reading marked unread when it does not stand. */
function judgedDurations(source) {
  const { text, at } = readable(source);
  const { tokens, pairs, phrases } = durationPhrases(text);
  const ours = new Set(phrases.filter(phrase => phrase.read).map(phrase => durationOf(phrase.parts)?.days).filter(days => days !== undefined));
  for (const match of text.matchAll(NIL_DURATION)) ours.add(0);
  const baseline = new Set(baselineDays(source));
  const same = ours.size === baseline.size && [...ours].every(days => baseline.has(days));
  if (!same) {
    if (newReadingStands(text, tokens, pairs, phrases)) includeEchoedCount(tokens, pairs, phrases[0]);
    else for (const phrase of phrases) phrase.read = false;
  }
  return { text, at, phrases };
}

/** Every duration phrase in a text. Parts of one phrase are kept together, so an unreadable part hides the rest of it too. */
function durationPhrases(text) {
  const tokens = tokensOf(text);
  const pairs = bracketPairs(tokens);
  const phrases = [];
  let open = null;
  for (let index = 0; index < tokens.length; index += 1) {
    if (!UNIT_WORD.test(tokens[index].text)) continue;
    const found = amountBefore(tokens, pairs, index);
    if (!found) continue;
    const unit = unitOf(tokens[index].text);
    const read = found.amount !== null;
    // An unread neighbour belongs to this phrase only as the next smaller unit: "30 days, 12-24 months" is two statements.
    const linked = open !== null && (read && open.read
      ? joins(tokens, open.unitAt + 1, found.from)
      : UNIT_RANK[unit] > UNIT_RANK[open.unit] && inOnePhrase(tokens, open.unitAt + 1, index));
    if (!linked) {
      open = { from: found.from, start: tokens[found.from].start, parts: [], read: true };
      phrases.push(open);
    }
    open.parts.push({ amount: found.amount, unit });
    open.read &&= read;
    Object.assign(open, { unit, unitAt: index, end: tokens[index].end });
  }
  return { tokens, pairs, phrases };
}

const NIL_DURATION = /\b(?:nil|none)\b/g;

/**
 * The text as the reader sees it: lower case, look-alike dashes as "-", invisible characters dropped.
 * `at[i]` is the printed position of its i-th character, so quotes are cut from the text exactly as printed.
 */
function readable(source) {
  let text = '';
  const at = [];
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (INVISIBLE.test(character)) continue;
    // "İ" is the one letter that grows when lower-cased, which would shift every later position.
    text += HYPHEN_LOOKALIKE.test(character) ? '-' : character === 'İ' ? 'i' : character;
    at.push(index);
  }
  return { text: text.toLowerCase(), at };
}

/** The days a list of printed parts comes to, or null when the parts do not make one duration. */
function durationOf(parts) {
  if (parts.length === 0) return null;
  // Units appear once each, largest first ("2 years 6 months"); anything else is ambiguous.
  for (let index = 1; index < parts.length; index += 1) if (UNIT_RANK[parts[index].unit] <= UNIT_RANK[parts[index - 1].unit]) return null;
  if (parts.some(part => part.amount > 1200)) return null;
  const years = parts.find(part => part.unit === 'year')?.amount ?? 0;
  const months = (parts.find(part => part.unit === 'month')?.amount ?? 0) + years * 12;
  const extraDays = parts.find(part => part.unit === 'day')?.amount ?? 0;
  const days = Math.floor(months / 12) * 365 + (months % 12) * 30 + extraDays;
  return days <= 36_600 ? { days, original: parts } : null;
}

/** True when the text prints a duration that cannot be counted, so another one beside it may not be the whole answer. */
export function hasUnreadDuration(value) {
  if (typeof value !== 'string') return false;
  return judgedDurations(bounded(value)).phrases.some(phrase => !phrase.read || durationOf(phrase.parts) === null);
}

function scanDuration(value) {
  const source = bounded(value);
  const { text, at, phrases } = judgedDurations(source);
  const found = phrases.filter(phrase => phrase.read).map(phrase => [phrase.start, phrase.end]);
  for (const match of text.matchAll(NIL_DURATION)) found.push([match.index, match.index + match[0].length]);
  return found.sort((left, right) => left[0] - right[0]).slice(0, MAX_SEGMENTS).map(([start, end]) => source.slice(at[start], at[end - 1] + 1));
}

function parseDuration(segment) {
  const source = bounded(segment);
  const text = readable(source).text.trim();
  if (/^(?:nil|none)$/.test(text)) return { days: 0, original: [{ amount: 0, unit: 'day' }] };
  const { phrases } = judgedDurations(source);
  if (phrases.some(phrase => !phrase.read)) return null;
  return durationOf(phrases.flatMap(phrase => phrase.parts));
}

// ---- percentages (basis points) ----

const PERCENT_SCAN = /\d{1,3}(?:\.\d{1,2})?\s*(?:%|percent\b|per cent\b)/gi;

function parsePercent(segment) {
  const match = /^(\d{1,3}(?:\.\d{1,2})?)\s*(?:%|percent|per cent)$/i.exec(bounded(segment).trim());
  if (!match) return null;
  const bp = Math.round(Number(match[1]) * 100);
  return bp >= 0 && bp <= 10_000 ? { bp } : null;
}

// ---- plain numbers and ages ----

function parseNumber(segment) {
  const match = /^\d{1,9}$/.exec(bounded(segment).trim());
  return match ? { n: Number(match[0]) } : null;
}

const AGE_SCAN = /\bage\s*[:\-]?\s*\d{1,3}\b|\b\d{1,3}\s*(?:years?|yrs?)(?:\s*old)?\b/gi;

function parseAge(segment) {
  const match = /(\d{1,3})/.exec(bounded(segment));
  const n = match ? Number(match[1]) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 120 ? { n } : null;
}

// ---- closed vocabularies ----

const keywordKind = (table) => {
  const names = Object.keys(table);
  return {
    scan: text => (names.some(name => table[name].test(bounded(text))) ? [bounded(text)] : []),
    parse: segment => {
      const found = names.filter(name => table[name].test(bounded(segment)));
      return found.length === 1 ? { value: found[0] } : null;
    },
  };
};

export const PAYMENT_MODES = Object.freeze(['upi', 'credit_card', 'debit_card', 'net_banking', 'cheque', 'cash', 'auto_debit', 'wallet']);
export const PAYMENT_FREQUENCIES = Object.freeze(['single', 'annual', 'half_yearly', 'quarterly', 'monthly']);
export const SELLER_TYPES = Object.freeze(['agent', 'broker', 'posp', 'bancassurance', 'aggregator', 'direct', 'insurer_branch', 'unknown']);

const PAYMENT_MODE = keywordKind({
  upi: /\bupi\b|\bbhim\b/i,
  credit_card: /\bcredit[\s-]*card\b|\bcc\b/i,
  debit_card: /\bdebit[\s-]*card\b/i,
  net_banking: /\bnet[\s-]*banking\b|\binternet[\s-]*banking\b|\bonline[\s-]*banking\b/i,
  cheque: /\bche(?:que|ck)\b|\bdemand[\s-]*draft\b/i,
  cash: /\bcash\b/i,
  auto_debit: /\bnach\b|\becs\b|\bauto[\s-]*debit\b|\bstanding[\s-]*instruction\b|\be[\s-]?mandate\b/i,
  wallet: /\bwallet\b/i,
});

const PAYMENT_FREQUENCY = keywordKind({
  single: /\bsingle[\s-]*(?:premium|pay)\b|\bone[\s-]*time\b|\blump[\s-]*sum\b/i,
  annual: /\bannual(?:ly)?\b|(?<!half[\s-]*)\byearly\b/i,
  half_yearly: /\bhalf[\s-]*yearly\b|\bsemi[\s-]*annual(?:ly)?\b/i,
  quarterly: /\bquarterly\b/i,
  monthly: /\bmonthly\b/i,
});

// 'unknown' is never produced from text: it is the value of an absent seller. Order matters only through exclusivity (exactly one hit).
const SELLER_TYPE = keywordKind({
  posp: /\bposp\b|\bpoint[\s-]*of[\s-]*sales?\b/i,
  bancassurance: /\bbancassurance\b|\bbanca\b/i,
  aggregator: /\baggregators?\b/i,
  broker: /\bbrokers?\b|\bbrokerage\b/i,
  agent: /\b(?:individual\s+|corporate\s+)?agents?\b/i,
  direct: /\bdirect\b/i,
  insurer_branch: /\binsurer\s+branch\b|\bbranch\s+office\b/i,
});

// A seller type that names both a POSP and an agent (a POSP is a kind of agent) is the POSP.
function parseSellerType(segment) {
  const text = bounded(segment);
  if (/\bposp\b|\bpoint[\s-]*of[\s-]*sales?\b/i.test(text)) return { value: 'posp' };
  return SELLER_TYPE.parse(text);
}

// ---- free text ----

const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
function parseText(segment) {
  const text = bounded(segment).replace(/\s+/g, ' ').trim();
  return text.length >= 1 && text.length <= 300 && !CONTROL.test(text) ? { text } : null;
}

const KINDS = Object.freeze({
  money: { scan: text => matches(MONEY_SCAN, text), parse: parseMoney },
  date: { scan: dateTokens, parse: parseDate },
  date_range: { scan: scanDateRange, parse: parseDateRange },
  duration: { scan: scanDuration, parse: parseDuration },
  percent: { scan: text => matches(PERCENT_SCAN, text), parse: parsePercent },
  number: { scan: text => matches(/\b\d{1,9}\b/g, text), parse: parseNumber },
  age: { scan: text => matches(AGE_SCAN, text), parse: parseAge },
  payment_mode: PAYMENT_MODE,
  payment_frequency: PAYMENT_FREQUENCY,
  seller_type: { scan: SELLER_TYPE.scan, parse: parseSellerType },
  text: { scan: text => (bounded(text).trim() ? [bounded(text)] : []), parse: parseText },
});

export const NORMALISER_KINDS = Object.freeze(Object.keys(KINDS));

export function scan(kind, text) {
  if (!Object.hasOwn(KINDS, kind) || typeof text !== 'string') return [];
  try { return KINDS[kind].scan(text); } catch { return []; }
}

export function parse(kind, segment) {
  if (!Object.hasOwn(KINDS, kind) || typeof segment !== 'string') return null;
  try { return KINDS[kind].parse(segment); } catch { return null; }
}

/** Every value of `kind` that parses from a text, in order of appearance. */
export function valuesIn(kind, text) {
  return scan(kind, text).map(segment => parse(kind, segment)).filter(value => value !== null);
}

/** The part of a value that decides equality (a duration is its days; the printed unit does not matter). */
export function comparable(kind, value) {
  if (!value || typeof value !== 'object') return null;
  switch (kind) {
    case 'money': return String(value.amountMinor);
    case 'date': return value.iso;
    case 'date_range': return `${value.startIso}/${value.endIso}`;
    case 'duration': return String(value.days);
    case 'percent': return String(value.bp);
    case 'number': case 'age': return String(value.n);
    case 'payment_mode': case 'payment_frequency': case 'seller_type': return value.value;
    case 'text': return nfc(value.text);
    default: return null;
  }
}

/** Canonical JSON (sorted keys) of a value, the plaintext that gets sealed. */
export function canonicalJson(value) {
  const sort = item => (Array.isArray(item) ? item.map(sort)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])]))
      : item);
  return JSON.stringify(sort(value));
}

/**
 * Splits a value into the plaintext coarse columns and the sealed canonical value of policy_facts (migration 044 shape CHECK).
 * `valueType` is the storage type of the fact type. Returns null when the value does not fit the type.
 */
export function toStorage(valueType, value) {
  if (!value || typeof value !== 'object') return null;
  const empty = { currency: null, amountBand: null, durationDays: null, percentBp: null, bool: null, enumValue: null, ym: null, sealed: null };
  switch (valueType) {
    case 'money':
      return Number.isSafeInteger(value.amountMinor) ? { ...empty, currency: 'INR', amountBand: amountBand(value.amountMinor), sealed: canonicalJson({ amountMinor: value.amountMinor, currency: 'INR' }) } : null;
    case 'date':
      return typeof value.iso === 'string' ? { ...empty, ym: value.iso.slice(0, 7), sealed: canonicalJson({ iso: value.iso }) } : null;
    case 'date_range':
      return typeof value.startIso === 'string' ? { ...empty, ym: value.startIso.slice(0, 7), durationDays: value.days, sealed: canonicalJson({ days: value.days, endIso: value.endIso, startIso: value.startIso }) } : null;
    case 'duration':
      return Number.isInteger(value.days) ? { ...empty, durationDays: value.days, sealed: canonicalJson({ days: value.days, original: value.original ?? [] }) } : null;
    case 'percent':
      return Number.isInteger(value.bp) ? { ...empty, percentBp: value.bp } : null;
    case 'number':
      return Number.isInteger(value.n) ? { ...empty, sealed: canonicalJson({ n: value.n }) } : null;
    case 'enum':
      return typeof value.value === 'string' ? { ...empty, enumValue: value.value } : null;
    case 'bool':
      return typeof value.value === 'boolean' ? { ...empty, bool: value.value } : null;
    case 'text':
      return typeof value.text === 'string' ? { ...empty, sealed: canonicalJson({ text: nfc(value.text) }) } : null;
    default:
      return null;
  }
}

// ---- compound normalisers used by the extractors ----

const NCB_PERCENT = String.raw`\d{1,3}(?:\.\d{1,2})?\s*(?:%|per\s?cent(?![a-z]))`;
const NCB_SEP = String.raw`\s*(?:[,;|/&]|and(?![a-z]))\s*`;
const NCB_YEAR = String.raw`(?:year|yr)\s*\d{1,2}(?:\s*[:\-]\s*|\s+)${NCB_PERCENT}`;
// A5a rule B: the whole value is a plain percent list or a labelled year list, nothing else (no cap, rate or other word).
const NCB_PLAIN = new RegExp(`^\\s*${NCB_PERCENT}(?:${NCB_SEP}${NCB_PERCENT})+\\s*\\.?\\s*$`, 'i');
const NCB_LABELLED = new RegExp(`^\\s*${NCB_YEAR}(?:(?:${NCB_SEP}|\\s+)${NCB_YEAR})*\\s*\\.?\\s*$`, 'i');

/**
 * A no-claim bonus table: "10%, 20%, 30%" (years 1..n) or "Year 1: 10%, Year 2: 20%". Returns { tiers: [{ year, bp }], maxBp } or null.
 * Refuses any other word in the value and a plain list that is not k x first. Refuses a table with a repeated year, more than 20 tiers, or fewer than one tier.
 */
export function parseNcbTiers(text) {
  const source = bounded(text);
  const labelled = [...source.matchAll(/\b(?:year|yr)\s*(\d{1,2})(?:\s*[:\-]\s*|\s+)(\d{1,3}(?:\.\d{1,2})?)\s*(?:%|percent\b|per cent\b)/gi)]
    .map(match => ({ year: Number(match[1]), bp: Math.round(Number(match[2]) * 100) }));
  const percents = valuesIn('percent', source).map(value => value.bp);
  if (labelled.length > 0 ? !NCB_LABELLED.test(source) : !NCB_PLAIN.test(source)) return null;
  if (labelled.length === 0 && percents.some((bp, index) => bp !== percents[0] * (index + 1))) return null;
  const tiers = labelled.length > 0 ? labelled : percents.map((bp, index) => ({ year: index + 1, bp }));
  if (tiers.length < 1 || tiers.length > 20) return null;
  if (new Set(tiers.map(tier => tier.year)).size !== tiers.length) return null;
  if (tiers.some(tier => tier.year < 1 || tier.year > 20 || tier.bp < 0 || tier.bp > 10_000)) return null;
  return { tiers, maxBp: Math.max(...tiers.map(tier => tier.bp)) };
}

/**
 * One premium payment as printed: { mode, dateIso, amountMinor }, each null when absent. Needs a mode or a date; refuses a line with
 * two different modes or two dates (that is two payments; read them separately).
 */
export function parsePaymentEvent(text) {
  const source = bounded(text);
  const dates = valuesIn('date', source);
  const modes = valuesIn('payment_mode', source);
  const amounts = valuesIn('money', source);
  if (dates.length > 1 || modes.length > 1 || amounts.length > 1) return null;
  if (dates.length === 0 && modes.length === 0) return null;
  return { mode: modes[0]?.value ?? null, dateIso: dates[0]?.iso ?? null, amountMinor: amounts[0]?.amountMinor ?? null };
}

/** The ages printed in a text ("34 yrs, 36 yrs, 5 yrs" or "Age: 34"), in order. Never a date of birth. */
export function parseMemberAges(text) {
  return valuesIn('age', text).map(value => value.n);
}

/** sha256 hex of the NFC form of a text (used for page-level digests, never for a short value). */
export const sha256Nfc = text => createHash('sha256').update(nfc(text)).digest('hex');
