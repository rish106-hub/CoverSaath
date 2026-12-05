// Insurer reply masking (T425a, ADR 0047): data minimisation for text a household owner pastes from an insurer's e-mail reply.
// Why it exists: the reply is stored (sealed) beside a Depends answer and shown back, so identifiers and contact values in it (policy and claim
// numbers, phone numbers, e-mail addresses, card and Aadhaar-like numbers, PAN, one-time codes, PIN codes) are removed BEFORE storage, never
// kept "just sealed". Names cannot be detected and stay (sealed, owner-only); that residual risk is stated in ADR 0047.
// Failure mode: masking fails closed. If the text still holds an identifier or contact shape after every pass, maskReplyText throws
// INSURER_REPLY_UNSAFE instead of storing doubtful text. A last pass masks every digit run of six or more digits first, so an ordinary
// signature block does not make a paste impossible.
// Pure module: no database, no clock, no logging, nothing leaves the process.
import { containsIdentifier } from '../chat-answer-guard/index.js';

export const MASK_MARKER = '[removed]';
export const MAX_REPLY_CHARS = 4000;
export const MAX_TOPIC_KEYS = 8;
const TOPIC_KEY = /^[a-z][a-z0-9_]{2,63}$/;

// The same shapes the frontend drops from an e-mail draft (chat-contract.ts DRAFT_*): a stored reply must match none of them.
const FRONTEND_TOLL_FREE = /\b18(?:00|60)(?:[\s-]?\d){6,7}\b/;
const FRONTEND_MOBILE = /(?:\+?91[\s-]?)?\b[6-9](?:[\s-]?\d){9}\b/;
const FRONTEND_EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const holdsContactShape = text => FRONTEND_TOLL_FREE.test(text) || FRONTEND_MOBILE.test(text) || FRONTEND_EMAIL.test(text);

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
// Eight or more digits joined only by up to three spaces, line breaks, dots or hyphens (phone, Aadhaar-like, card). Commas are NOT separators, so "5,00,000" survives.
const LONG_DIGIT_RUN = /(?<!\d)\d(?:[\s.-]{0,3}\d){7,}(?!\d)/g;
const PAN = /(?<![A-Za-z0-9])[A-Z]{5}[0-9]{4}[A-Z](?![A-Za-z0-9])/gi;
// A policy, claim or ticket number: letters and digits mixed in one token (slash or hyphen joined parts count as one token).
const ALNUM_TOKEN = /[A-Za-z0-9]+(?:[/-][A-Za-z0-9]+)*/g;
const CURRENCY_AMOUNT = /^(?:rs|inr)\.?\d+$/i;
// A six-digit run within 20 characters of code, otp, pin or pincode (the containsIdentifier OTP rule, plus PIN codes of signatures).
const CODE_WORD = String.raw`\b(?:otp|code|pincode|pin)\b`;
// One space or hyphen may sit inside the six digits ("400 051").
const SIX = String.raw`\d(?:[ -]?\d){5}`;
const CODE_THEN_SIX = new RegExp(String.raw`(${CODE_WORD}\D{0,20}?)(?<!\d)${SIX}(?!\d)`, 'gi');
const SIX_THEN_CODE = new RegExp(String.raw`(?<!\d)${SIX}(?!\d)(\D{0,20}?${CODE_WORD})`, 'gi');
const SIX_PLUS_DIGITS = /(?<!\d)\d{6,}(?!\d)/g;

const looksLikeReferenceNumber = token => {
  if (token.length < 6) return false;
  const digits = token.replace(/\D/g, '').length;
  const letters = token.replace(/[^A-Za-z]/g, '').length;
  if (digits < 4 || letters < 1) return false;
  return !CURRENCY_AMOUNT.test(token);
};

// Unicode decimal digits (Devanagari, Arabic-Indic, ...) to ASCII, so no script hides a number from the passes below. Each \p{Nd} block is a run of
// ten consecutive code points starting at its zero, so the value is the offset from the start of the run (found by walking back) modulo ten.
function asciiDigits(text) {
  return text.replace(/\p{Nd}/gu, char => {
    let start = char.codePointAt(0);
    while (/^\p{Nd}$/u.test(String.fromCodePoint(start - 1))) start -= 1;
    return String((char.codePointAt(0) - start) % 10);
  });
}

// Dates and amounts are protected from the digit passes and restored afterwards: a date must not read as a number, and a sum insured of up to nine
// digits after a money word must survive. Ten or more digits are never protected. The placeholder is private-use characters around letters only.
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const DAY = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
const MONTH_NUMBER = String.raw`(?:0?[1-9]|1[0-2])`;
const YEAR = String.raw`(?:19|20)\d{2}`;
const DATE_SHAPES = new RegExp([
  String.raw`${YEAR}-${MONTH_NUMBER}-${DAY}`,
  String.raw`${DAY}[-/.]${MONTH_NUMBER}[-/.]${YEAR}`,
  String.raw`${DAY}[- ]${MONTH}[- ]${YEAR}`,
].map(shape => String.raw`(?<![\d])(?:${shape})(?![\d])`).join('|'), 'gi');
const MONEY_LED_AMOUNT = /(?:\brs\.?|\binr|₹|sum insured|premium|limit|amount)[^\d]{0,15}?(?<![\d,])(\d(?:,?\d){0,8})(?![\d]|,\d)/gi;
const PLACEHOLDER = /\uE000([a-j]+)\uE001/g;

function protect(text, kept) {
  const hold = value => {
    kept.push(value);
    return `\uE000${String(kept.length - 1).replace(/\d/g, digit => 'abcdefghij'[digit])}\uE001`;
  };
  const withDates = text.replace(DATE_SHAPES, hold);
  return withDates.replace(MONEY_LED_AMOUNT, (whole, amount) => `${whole.slice(0, whole.length - amount.length)}${hold(amount)}`);
}

function restore(text, kept) {
  return text.replace(PLACEHOLDER, (_whole, letters) => kept[Number([...letters].map(letter => 'abcdefghij'.indexOf(letter)).join(''))] ?? '');
}

// A slash-joined token (a policy or claim reference such as 4016/12345678/00/000) is one identifier: if any part is a reference number or an
// eight-digit run, the whole token goes, so no digit fragment of it stays behind.
const SLASH_TOKEN = /\S*\/\S*/g;
const slashTokenIsReference = token => token.split('/').some(part => /\d{8,}/.test(part) || [...part.matchAll(ALNUM_TOKEN)].some(match => looksLikeReferenceNumber(match[0])));

function replaceCounted(text, pattern, replacement, tally) {
  return text.replace(pattern, (...args) => {
    const replaced = typeof replacement === 'function' ? replacement(...args) : replacement;
    if (replaced !== args[0]) tally.count += 1;
    return replaced;
  });
}

const unsafe = () => Object.assign(new Error('Remove ID numbers and try again.'), { code: 'INSURER_REPLY_UNSAFE', statusCode: 400 });
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_REQUEST', statusCode: 400 });

/**
 * Masks identifiers and contact values in a pasted reply. Resolves { text, maskedCount }; throws INSURER_REPLY_UNSAFE (400) when text is still
 * unsafe after every pass, and INVALID_REQUEST (400) for empty text or text over MAX_REPLY_CHARS (before or after masking).
 */
export function maskReplyText(input) {
  if (typeof input !== 'string') throw invalid('reply text is invalid.');
  const original = asciiDigits(input.normalize('NFKC')).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uE000\uE001]/g, '').trim();
  if (!original || original.length > MAX_REPLY_CHARS) throw invalid('reply text is invalid.');
  const tally = { count: 0 };
  const kept = [];
  let text = original;
  text = replaceCounted(text, EMAIL, MASK_MARKER, tally);
  text = protect(text, kept);
  text = replaceCounted(text, SLASH_TOKEN, token => (slashTokenIsReference(token) ? MASK_MARKER : token), tally);
  text = replaceCounted(text, PAN, MASK_MARKER, tally);
  // Reference numbers before bare digit runs, so "P0123456789" goes whole instead of leaving its letter prefix behind.
  text = replaceCounted(text, ALNUM_TOKEN, token => (looksLikeReferenceNumber(token) ? MASK_MARKER : token), tally);
  text = replaceCounted(text, LONG_DIGIT_RUN, MASK_MARKER, tally);
  text = replaceCounted(text, CODE_THEN_SIX, (_whole, lead) => `${lead}${MASK_MARKER}`, tally);
  text = replaceCounted(text, SIX_THEN_CODE, (_whole, tail) => `${MASK_MARKER}${tail}`, tally);
  text = restore(text, kept);
  if (isUnsafe(text)) text = replaceCounted(text, SIX_PLUS_DIGITS, MASK_MARKER, tally);
  assertSafeToStore(text);
  if (text.length > MAX_REPLY_CHARS) throw invalid('reply text is invalid.');
  return { text, maskedCount: tally.count };
}

const isUnsafe = text => containsIdentifier(text) || holdsContactShape(text);

/** Throws INSURER_REPLY_UNSAFE (400) when text still holds an identifier or contact shape. The last gate before anything is sealed. */
export function assertSafeToStore(text) {
  if (isUnsafe(String(text ?? ''))) throw unsafe();
}

/**
 * The topic keys stored with a reply: the question's primary keys when it has any, else its fact keys; registry-shaped names only, no
 * duplicates, at most MAX_TOPIC_KEYS, original order. Resolves [] for a question with no topic key (matched by exact question instead).
 */
export function pickTopicKeys({ primaryKeys = [], factKeys = [] } = {}) {
  const usable = list => [...new Set((Array.isArray(list) ? list : []).filter(key => typeof key === 'string' && TOPIC_KEY.test(key)))];
  const primary = usable(primaryKeys);
  return (primary.length > 0 ? primary : usable(factKeys)).slice(0, MAX_TOPIC_KEYS);
}
