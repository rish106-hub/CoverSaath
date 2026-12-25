// Code-owned verdict for a coverage yes/no question, derived from the household's stored facts. Pure: no model, no database, no clock
// (today is passed in). The model never decides a verdict. This module is the ONLY producer of a `fact_verdict:` rule result and of the `as_printed` basis that
// guard check C9 (src/features/chat-answer-guard/index.js) accepts, so its tier gate mirrors C9: a Yes or No is returned only when every input fact is
// confirmed, reviewed, or read from the household's own schedule with a page and a printed quote that holds the value. Anything else is `depends`, with the
// same reason and a source sentence from the real tier. Every string here is FOR LEGAL REVIEW.
//
// Output: null (no decision, the normal answer path runs) or { ruleResult, text, factsUsed }. `text` is "<reason>. <source sentence>." with no lead:
// the lead ("Yes." / "No." / "Depends - check with your insurer.") is added by the card builder from the final verdict.

import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { DAY_ONE_QUESTION } from './fact-answer-phrases.js';
import { addWait, waitText } from './ped-waiting.js';
import { quoteHoldsValue } from './quote-holds-value.js';
import { BOOL_COVER_STEMS, boolCellReading } from './bool-cell.js';
import { FULL_ASK, askQualifiers, isVerdictQuestion } from './verdict-question.js';
import { ownDisagreeingLine } from './own-document-line.js';
import { stripIdentifiers } from './identifier-strip.js';
import { containsIdentifier } from '../chat-answer-guard/index.js';
import { isReviewedTermSourceId } from './reviewed-overlay.js';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SERVED_STATUSES = new Set(['user_confirmed', 'reviewed_reference', 'extracted_unverified']);
const VERIFIED_STATUSES = new Set(['user_confirmed', 'reviewed_reference']);

const ROOM = Object.freeze({ cap: 'room_rent_limit', text: 'room_rent_text', category: 'room_category', keys: ['room_rent_limit', 'room_rent_text', 'room_category'] });
const ICU = Object.freeze({ cap: 'icu_limit', text: 'icu_limit_text', category: null, keys: ['icu_limit', 'icu_limit_text'] });
// Per-day limits share one rule; only the words differ (FOR LEGAL REVIEW).
// #393 F2: the room label is checked by roomLabelHolds below (ICU9 label-ownership rule): an ICU word that is part of the room rent label refuses it.
const PER_DAY_WORDS = Object.freeze({
  room: { actuals: 'Your room rent is covered at actuals, so there is no per-day cap on the room', noCap: 'Your policy schedule prints no per-day cap on room rent', limit: 'Your room rent limit is', subject: 'Your room rent is', printed: 'the room rent limit', label: 'room\\s*rent(?:\\s+(?:limit|cap|eligibility))?', icuGuard: true },
  icu: { actuals: 'Your ICU charges are covered at actuals, so there is no per-day cap on ICU charges', noCap: 'Your policy schedule prints no per-day cap on ICU charges', limit: 'Your ICU charge limit is', subject: 'Your ICU charges are', printed: 'the ICU charge limit', label: '(?:icu|intensive\\s+care(?:\\s+unit)?)(?:\\s+(?:charges?|rent|limit|room(?:\\s+rent)?))?' },
});
// ICU-type words, matched on folded words (see scanQuote): ICU forms with a short ward prefix (NICU, PICU, CICU, CTICU, CVTICU, NeuroICU, ICCU), HDU with
// a short prefix, bare CCU and ITU (a prefix would refuse "Accu-chek" and the name "Ritu"), each with an optional plural s.
const ICU_WORD = /^(?:(?:[a-z]{0,4}|neuro)icc?u|[a-z]{0,4}hdu|ccu|itu)s?$/;
// An ICU-type word glued to a label word ("ICUcharges", "HDUward"). Only listed label words: a word that merely starts with "icu" ("icuab") is not a unit.
const ICU_GLUED = /^(?:(?:[a-z]{0,4}|neuro)icc?u|[a-z]{0,4}hdu|ccu|itu)s?(?:ward|charge|room|rent|bed|unit|care|limit|cost|expense|stay|day|admission|treatment|package)s?$/;
// Short letters that name an ICU when "unit" follows ("I.C. Unit", "IC Unit", "H.D. Unit"). The word must be exactly these letters, so "Optic Unit" and
// "Clinic Unit" stay plain.
const ICU_SHORT = /^(?:icc?|cc|hd|it)$/;
const UNIT_WORD = /^units?$/;
// ICU letters inside a run of one-letter words ("abcdeicu"), and short ICU letters at the end of such a run ("abic" before "Unit").
const RUN_ICU = /icc?u|hdu|ccu|itu/g;
const RUN_SHORT_END = /(?:icc?|cc|hd|it)$/;
// Long forms, matched on the words of one cell joined with no space (line breaks included, so a label wrapped as "Intensive\nCare Unit" matches), with a
// following "unit" taken in so "Intensive Care\nUnit" reaches the line that wraps into the label. A bare "<x> care unit" is not one: "Day Care Unit" and
// "Healthcare Unit" are not ICUs (ICU9, owner 2026-12-03).
const ICU_LONG_FORM = /(?:intensive(?:care|therapy)|criticalcare|highdependency|coronarycare|cardiaccare)(?:units?)?/g;
// Letters from other scripts that print like the Latin letters of ICU words and their long forms (Cyrillic, Greek, Armenian, Cherokee, Lisu, small
// capitals). WHY: "\u0406CU" (Cyrillic I) looks like ICU on the page and NFKD does not fold it. Keys are lower case; folding lower-cases first.
const LOOKALIKE = new Map(Object.entries({
  '\u0456': 'i', '\u04cf': 'i', '\u03b9': 'i', '\u0131': 'i', '\u0269': 'i', '\u026a': 'i', '\ua4f2': 'i', '\uab75': 'i',
  '\u0441': 'c', '\u03f2': 'c', '\u1d04': 'c', '\ua4da': 'c', '\uabaf': 'c',
  '\u057d': 'u', '\u03c5': 'u', '\u1d1c': 'u', '\ua4f4': 'u',
  '\u04bb': 'h', '\u043d': 'h', '\u03b7': 'h', '\u0570': 'h', '\u029c': 'h', '\ua4e7': 'h', '\uab8b': 'h',
  '\u0501': 'd', '\u1d05': 'd', '\ua4d3': 'd', '\uab70': 'd',
  '\u0442': 't', '\u03c4': 't', '\u1d1b': 't', '\ua4d4': 't', '\uab72': 't',
  '\u0430': 'a', '\u03b1': 'a', '\u0435': 'e', '\u03b5': 'e', '\u043e': 'o', '\u03bf': 'o', '\u0440': 'p', '\u03c1': 'p', '\u0455': 's', '\u03bd': 'v',
  '\u043a': 'k', '\u03ba': 'k', '\u043c': 'm', '\u0432': 'b', '\u0445': 'x', '\u0443': 'y', '\u0458': 'j',
}));
// Combining marks, format characters and default-ignorable code points (U+034F, U+3164) vanish: they neither split nor join letters.
const INVISIBLE = /[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const LETTER = /\p{L}/u;
// Value words after an ICU word: every NO_CAP_FORMS phrase ("no limit", "no capping", "up to sum insured", "any room", "at actuals") plus these.
const VALUE_WORDS = ['covered', 'nil', 'payable', 'excluded', 'included', 'allowed', 'unlimited'];
let rowValues = null;
// A value printed after an ICU word on its row: a number; a : | or = followed by something; a dash with a space before it, a tab, or two or more spaces
// (column layout) followed by something; or a value word. "ICU sub-limit 5%", "ICU: At Actuals", "ICU | 2%", "ICU Charges - No Limit", "ICU Charges\tUp to
// SI" are complete rows; "ICU", "ICU Ward", "ICU -", "ICU sub-limit" and "(ICU)" own no value, so they are the start of the label that follows. Built on
// first use because NO_CAP_FORMS is declared further down this file.
const rowValuesPattern = () => {
  if (rowValues) return rowValues;
  const words = [...NO_CAP_FORMS, ...VALUE_WORDS].map(form => form.split(' ').join('[^\\p{L}\\p{N}\\r\\n;|]+'));
  rowValues = new RegExp(`\\p{N}|[:|=][^\\S\\r\\n]*[\\p{L}\\p{N}]|[^\\S\\r\\n][\\-\\u2013\\u2014][^\\S\\r\\n]*[\\p{L}\\p{N}]|(?:\\t|[^\\S\\r\\n]{2})[^\\S\\r\\n]*[\\p{L}\\p{N}]|\\b(?:${words.join('|')})\\b`, 'giu');
  return rowValues;
};
// Index of the last number in the sorted array below `at` (-1 if none), and the first number at or after `at` (Infinity if none).
const lastBefore = (items, at) => { let low = 0, high = items.length; while (low < high) { const mid = (low + high) >> 1; if (items[mid] < at) low = mid + 1; else high = mid; } return low - 1; };
const firstFrom = (items, at) => items[lastBefore(items, at) + 1] ?? Infinity;
// One pass over the quote (WHY: a per-label pass made long quotes quadratic, #405 review N1). Folds every character: ASCII letters are lower-cased in place;
// any other character is unfolded (NFKD: full-width, ligatures, math letters), lower-cased, stripped of invisible characters and mapped through LOOKALIKE.
// Every other character splits words, so "I\u00b7C\u00b7U", "I\u2212C\u2212U" and "ICU\u201d" give the letters alone. A word also ends where "room"
// starts, so "ICURoom Rent" gives "icu". Returns sorted number arrays: ICU-type word starts and ends (one word, two neighbouring words joined as in "SI CU"
// or "IC U", short letters before "unit", a long form across words), value starts and ends, row ends (; and line breaks), semicolons, cell ends (; and |),
// line starts, word starts, and the starts of words that are not part of an ICU-type word.
const scanQuote = text => {
  const parts = [];
  const rowEnds = [], semicolons = [], cellEnds = [], lineStarts = [0];
  const rooms = /room/gi;
  let nextRoom = rooms.exec(text)?.index ?? Infinity;
  let part = null;
  let cell = 0;
  // A part keeps text null while it holds ASCII letters only; the text is cut from the quote when needed.
  const own = () => { if (part && part.text === null) part.text = text.slice(part.start, part.end).toLowerCase(); };
  const close = () => { if (part) { own(); parts.push(part); part = null; } };
  for (let index = 0; index < text.length;) {
    if (index === nextRoom) { close(); rooms.lastIndex = index + 1; nextRoom = rooms.exec(text)?.index ?? Infinity; }
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      const lower = code | 0x20;
      if (lower >= 0x61 && lower <= 0x7a) {
        if (!part) part = { text: null, start: index, end: index + 1, cell };
        else { if (part.text !== null) part.text += String.fromCharCode(lower); part.end = index + 1; }
      } else {
        close();
        if (code === 0x3b || code === 0x7c) { cell += 1; cellEnds.push(index); }
        if (code === 0x3b || code === 0x0a || code === 0x0d) rowEnds.push(index);
        if (code === 0x3b) semicolons.push(index);
        if (code === 0x0a || (code === 0x0d && text.charCodeAt(index + 1) !== 0x0a)) lineStarts.push(index + 1);
      }
      index += 1;
      continue;
    }
    const char = String.fromCodePoint(text.codePointAt(index));
    const end = index + char.length;
    own();
    for (const letter of char.normalize('NFKD').toLowerCase().replace(INVISIBLE, '')) {
      const mapped = LOOKALIKE.get(letter) ?? letter;
      if (!LETTER.test(mapped)) close();
      else if (part) { part.text += mapped; part.end = end; }
      else part = { text: mapped, start: index, end, cell };
    }
    index = end;
  }
  close();
  // A run of one-letter words in one cell is joined back ("I . C . U ." gives "icu"), across line breaks too: a cell wrapped as "I\nC\nU" is still ICU
  // (#405 review B1). Neighbour joins and long forms also stay inside one cell (never across ; or |).
  // Each joined run keeps its letters' places, so an ICU word inside a longer run is found too: "A B C D E\nI C U" gives "abcdeicu", which no
  // whole-word pattern matches (#410 review BLOCK).
  const words = [];
  let run = false;
  for (const item of parts) {
    const last = words[words.length - 1];
    if (item.text.length === 1 && run && last.cell === item.cell) {
      last.letters ??= [[last.start, last.end]];
      last.letters.push([item.start, item.end]);
      last.text += item.text; last.end = item.end;
    } else words.push(item);
    run = item.text.length === 1;
  }
  const hits = [];
  let joined = '';
  let owner = [];
  const longForms = () => { for (const found of joined.matchAll(ICU_LONG_FORM)) hits.push([words[owner[found.index]].start, words[owner[found.index + found[0].length - 1]].end]); };
  words.forEach((word, at) => {
    const prior = words[at - 1];
    if (ICU_WORD.test(word.text) || ICU_GLUED.test(word.text)) hits.push([word.start, word.end]);
    if (prior?.cell === word.cell && (ICU_WORD.test(prior.text + word.text) || (ICU_SHORT.test(prior.text) && UNIT_WORD.test(word.text)))) hits.push([prior.start, word.end]);
    // Inside a run of one-letter words: any ICU letters anywhere in the run, and short ICU letters that end the run before "unit". Fails safe: a run of
    // initials that happens to hold these letters refuses (answers Depends).
    if (word.letters) {
      for (const found of word.text.matchAll(RUN_ICU)) hits.push([word.letters[found.index][0], word.letters[found.index + found[0].length - 1][1]]);
      const next = words[at + 1];
      const short = RUN_SHORT_END.exec(word.text);
      if (short && next?.cell === word.cell && UNIT_WORD.test(next.text)) hits.push([word.letters[short.index][0], next.end]);
    }
    if (prior && prior.cell !== word.cell) { longForms(); joined = ''; owner = []; }
    joined += word.text;
    for (let letter = 0; letter < word.text.length; letter += 1) owner.push(at);
  });
  longForms();
  hits.sort((a, b) => a[0] - b[0]);
  const hitStarts = hits.map(hit => hit[0]), hitEnds = hits.map(hit => hit[1]);
  // Words no ICU-type word covers: they tell whether only ICU words stand between an ICU word and the ; that ends its row.
  const plainStarts = [];
  for (const word of words) {
    let covered = false;
    for (let back = lastBefore(hitStarts, word.start + 1); back >= 0 && !covered && word.start - hitStarts[back] <= 200; back -= 1) covered = hitEnds[back] >= word.end;
    if (!covered) plainStarts.push(word.start);
  }
  const valueStarts = [], valueEnds = [];
  for (const found of text.matchAll(rowValuesPattern())) { valueStarts.push(found.index); valueEnds.push(found.index + found[0].length); }
  return { hitStarts, hitEnds, valueStarts, valueEnds, rowEnds, semicolons, cellEnds, lineStarts, wordStarts: words.map(word => word.start), plainStarts };
};
// The last quote's scan. WHY: the tier gate reads the same quote more than once (asPrinted runs per check), and a long quote should be scanned once.
let lastScan = { text: null, scan: null };
const scanOf = text => { if (lastScan.text !== text) lastScan = { text, scan: scanQuote(text) }; return lastScan.scan; };
// True when the ICU word ending at `end` owns a value, so it is a row of its own and not part of the label at `limit`: a value is printed after it before
// its row ends (at ; or a line break) and before the label, or a ; before the label ends its row (owner ICU9 decision 2026-12-03, "a ; ends the ICU row").
// That ; may sit on the label's line ("ICU\n; Room Rent", "ICU\nICU;Room Rent") as long as only ICU words and punctuation stand between; when another
// row stands between ("ICU\nRoom Rent: At Actuals; Room Rent | At Actuals"), its ; ends that row, not the ICU word.
const ownsValue = (scan, end, limit) => {
  const next = lastBefore(scan.valueStarts, end) + 1;
  if (next < scan.valueStarts.length && scan.valueEnds[next] <= limit && scan.valueStarts[next] < firstFrom(scan.rowEnds, end)) return true;
  const semicolon = firstFrom(scan.semicolons, end);
  return semicolon < limit && firstFrom(scan.plainStarts, end) > semicolon;
};
// #393 F2 (ICU9 rule, label ownership): the room rent label holds the printed value at some place where (a) no ICU-type word sits earlier in the same cell
// (cells end at ; | or a line break; a word wrapped from the line above into the cell counts) and (b) no ICU-type word without its own value sits earlier
// in the same ;-separated stretch of the line or on the line above that wraps into it ("ICU\nRoom Rent", "ICU | Room Rent | At Actuals"). A complete ICU
// row above, below or before a ; ("ICU sub-limit 5%", "ICU: At Actuals; Room Rent: At Actuals", "ICU ;\nRoom Rent") does not refuse: the room rent label
// owns its value there. Fails safe: a refused place answers Depends. `sticky` is the label-and-value pattern with the y flag; every "room" is tried.
const roomLabelHolds = (sticky, text) => {
  let scan = null;
  for (const found of text.matchAll(/room/gi)) {
    sticky.lastIndex = found.index;
    if (!sticky.test(text)) continue;
    scan ??= scanOf(text);
    const at = found.index;
    // Line, cell and ;-stretch starts by binary search on places found once (WHY: lastIndexOf per label was quadratic on long quotes, #405 review N1).
    const lineStart = scan.lineStarts[lastBefore(scan.lineStarts, at + 1)];
    const cellStart = Math.max(scan.cellEnds[lastBefore(scan.cellEnds, at)] ?? -1, lineStart - 1) + 1;
    const pairStart = Math.max((scan.semicolons[lastBefore(scan.semicolons, at)] ?? -1) + 1, lineStart);
    // The line that wraps into the label: the nearest line above that holds a word (blank, number-only and dash lines are skipped). Only that line
    // (owner rule ICU9 C1): an ICU word two lines up is not part of this label, unless a long form or a one-letter run runs from there into that line.
    const above = scan.wordStarts[lastBefore(scan.wordStarts, lineStart)];
    const top = above === undefined ? lineStart : scan.lineStarts[lastBefore(scan.lineStarts, above + 1)];
    let refused = false;
    for (let item = lastBefore(scan.hitStarts, at); item >= 0 && !refused; item -= 1) {
      const start = scan.hitStarts[item], end = scan.hitEnds[item];
      // (a) same cell: any ICU word refuses, including one that starts on the line above and runs into this cell.
      if (end > cellStart) refused = true;
      else if (end <= top) break;
      // (b) earlier in the line's ;-stretch or on the wrapping line above: an ICU word with no value of its own is part of this label.
      else if (start >= pairStart || start < lineStart) refused = !ownsValue(scan, end, at);
      // ICU words on this line before its last ; end at that ; (they never cross it), so they are skipped in one step.
      else item = lastBefore(scan.hitStarts, lineStart) + 1;
    }
    if (!refused) return true;
  }
  return false;
};
// Whole value of a text fact (lower-cased, punctuation stripped) that means "no per-day cap".
const ACTUALS_FORMS = new Set(['at actuals', 'actuals', 'actual', 'at actual', 'covered at actuals']);
const NO_CAP_FORMS = new Set([...ACTUALS_FORMS, 'no limit', 'no cap', 'no capping', 'no sub limit', 'any room', 'up to sum insured', 'upto sum insured']);

const BOOL_TOPICS = Object.freeze({
  maternity_covered: { topic: 'maternity', stem: BOOL_COVER_STEMS.maternity_covered },
  day_care_covered: { topic: 'day-care procedures', stem: BOOL_COVER_STEMS.day_care_covered },
  mental_health_covered: { topic: 'mental health treatment', stem: BOOL_COVER_STEMS.mental_health_covered },
  restoration_available: { topic: 'restoring the sum insured after it is used up', stem: BOOL_COVER_STEMS.restoration_available },
  cashless_non_network: { topic: 'cashless treatment at non-network hospitals', stem: BOOL_COVER_STEMS.cashless_non_network },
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

// a8 base fix C1 round 2: a bool reading holds only when the printed cell is "<label>: <one closed whole value>" with nothing after it
// (bool-cell.js, the same predicate the chat intake uses). WHY: a token anywhere in the quote, or a token followed by a tail ("Covered as an optional
// add-on, not opted", "Nil waiting period"), can belong to another figure or a condition.
const boolQuoteHolds = (flag, key) => quote => boolCellReading(key, String(quote ?? '')) === flag;

// An air ambulance is another service than the ambulance a schedule row prints (#844 P9).
const AIR_AMBULANCE = /\bair[\s-]{0,2}ambulance\b/iu;
// A line that holds an identifier the chat never repeats: the rules of the message filter and of the answer guard, no list of its own.
const holdsIdentifier = text => containsIdentifier(text) || stripIdentifiers(text).removed.length > 0;

/**
 * #844 D1: the part of the ask the printed line does not back, as a clause after the printed reason, or null when nothing is missing. FOR LEGAL REVIEW.
 * WHY "the printed line" and not "your schedule": another page may print a count or a limit, and code read only this line.
 */
export function unbackedAskText({ full = false, count = false } = {}, { confirmed = false, quote = '' } = {}) {
  if (!full && !count) return null;
  const line = confirmed ? 'the detail you confirmed' : 'the printed line';
  // The line itself prints a frequency ("Rs 2,000 per hospitalisation"): code does not compare it with the ask, and never says it is not printed.
  if (count && askQualifiers(quote).count) return `but how often it applies is set by ${line}, so please check it with your insurer`;
  const missing = [...(full ? ['that it is paid in full or without a limit'] : []), ...(count ? ['how many times or how often it applies'] : [])];
  return `but ${line} does not say ${missing.join(', or ')}`;
}

const typeOf = fact => fact.entry?.type ?? getPolicyFactKey(fact.factKey)?.type ?? null;

// `memberHoldingIds`: undefined when the question is not about one named member; otherwise the Set of holdings that member is listed on (null when unknown).
// `askTexts`: every other text of the turn (the message as typed, the routed question); a full or count word in any of them is part of the ask (#844 D1).
// `ownDocument`: what the search of the person's own documents gave for this verdict (#844 D5): undefined when it was not needed, { failed: true } when it could not
// be done, else { clauses }. A line that says the opposite makes the verdict `depends`; the returned `ownLine` is that line.
// `firmAllowed`: false when the turn must not get a Yes or No at all (a8 PR-B C4: the message holds a negation word); the verdict is then `depends`.
export function factVerdict({ question, topicGroups = [], facts = [], conflictKeys = new Set(), places = new Map(), today = null, beyondFacts = false, memberHoldingIds, firmAllowed = true, askTexts = [], ownDocument } = {}) {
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
  // a8 base fix C1: an unconfirmed yes/no reading whose printed quote is a Nil, NA, Not applicable, optional, add-on or opted cell is not a value.
  const unclearBool = fact => !VERIFIED_STATUSES.has(fact.status) && (fact.value?.unclear === true || (typeof place(fact)?.quote === 'string' && place(fact).quote.trim() !== '' && boolCellReading(fact.factKey, place(fact).quote) === null));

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
  // #844: with two or more holdings the start must come from the wait fact's own holding; a start printed on another policy never builds an end date.
  const isMultiHolding = new Set(usable.map(fact => fact.holdingId).filter(id => id !== null && id !== undefined)).size >= 2;
  const startOf = waitFact => {
    let startFact;
    let periodFact;
    if (isMultiHolding) {
      const ownHoldingId = waitFact?.holdingId;
      if (ownHoldingId === null || ownHoldingId === undefined) return null;
      const own = key => usable.find(fact => fact.factKey === key && fact.holdingId === ownHoldingId) ?? null;
      startFact = own('start_date');
      periodFact = own('policy_period');
    } else {
      startFact = held('start_date');
      periodFact = held('policy_period');
    }
    const iso = isoOf(startFact?.value, 'iso') ?? isoOf(periodFact?.value, 'startIso');
    if (!iso) return null;
    const fact = isoOf(startFact?.value, 'iso') ? startFact : periodFact;
    return { iso, fact };
  };
  const waitEnd = fact => { const start = startOf(fact); const endIso = start ? addWait(start.iso, { days: daysOf(fact), original: fact?.value?.original }) : null; return endIso ? { start, endIso } : null; };
  const endsClause = fact => {
    const end = waitEnd(fact);
    const written = end ? monthDay(end.endIso) : null;
    if (!written) return '';
    values.push({ kind: 'date', iso: end.endIso });
    return `; counted from the policy start on your schedule, it ${todayIso !== null && end.endIso <= todayIso ? 'ended' : 'ends'} on ${written}`;
  };
  const waitEnded = fact => { const end = waitEnd(fact); return end !== null && todayIso !== null && end.endIso <= todayIso; };
  const daysOf = fact => (Number.isInteger(fact?.value?.days) ? fact.value.days : 0);
  // The wait as printed ("3 years") when the fact carries its unit, so the words match the calendar date counted from it; day-only waits keep the day wording.
  const waitLead = fact => { const printed = waitText({ days: daysOf(fact), original: fact?.value?.original }); return printed === null ? `a ${daysOf(fact)}-day waiting period` : `a waiting period of ${printed}`; };

  const years = days => (days > 0 && days % DAYS_PER_YEAR === 0 ? days / DAYS_PER_YEAR : null);
  const dayOneReason = (key, days) => {
    if (key === 'waiting_ped') { const y = years(days); return `Cover for pre-existing diseases starts only after a ${days}-day${y === null ? '' : ` (${y}-year)`} waiting period`; }
    if (key === 'waiting_initial') return `Cover starts only after a ${days}-day initial waiting period`;
    if (key === 'waiting_maternity') return `Maternity cover starts only after a ${days}-day waiting period`;
    return `Cover for the named diseases and procedures starts only after a ${days}-day waiting period`;
  };

  let result = null;
  // #844 D2: set by the per-day rule when the schedule prints one of NO_CAP_FORMS. It backs a "full" ask, never a count.
  let noCapPrinted = false;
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
      const anchored = new RegExp(`${words.label}\\s*(?:[:|\\-]\\s*)?${printed}`, words.icuGuard ? 'iy' : 'i');
      // Format characters (zero-width space, joiners, BOM, soft hyphen) are removed so "I\u200bCU" reads as ICU.
      needs(textFact, quote => {
        const text = String(quote ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '');
        return words.icuGuard ? roomLabelHolds(anchored, text) : anchored.test(text);
      });
      noCapPrinted = noCap;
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
    needs(fact, holdsValue(fact));
    addValue(fact);
    return decided('depends', `Your policy has ${waitLead(fact)} for ${WAIT_TOPICS[key]}${endsClause(fact)}`);
  }

  function maternity() {
    const coveredFact = held('maternity_covered');
    const waitFact = daysOf(held('waiting_maternity')) > 0 ? held('waiting_maternity') : null;
    if (!coveredFact && !waitFact) return null;
    if (!coveredFact) {
      needs(waitFact, holdsValue(waitFact)); addValue(waitFact);
      return decided('depends', `Your policy has ${waitLead(waitFact)} for maternity${endsClause(waitFact)}`);
    }
    const flag = coveredFact.value?.value;
    if (typeof flag !== 'boolean' && coveredFact.value?.unclear !== true) return null;
    if (unclearBool(coveredFact)) { needs(coveredFact, () => false); return decided('depends', 'Your policy schedule does not clearly say whether it covers maternity'); }
    needs(coveredFact, boolQuoteHolds(flag, 'maternity_covered'));
    if (flag === false) return decided('not_covered', 'Your policy schedule lists maternity as not covered');
    const beyond = 'Your policy schedule lists maternity as covered; whether this exact treatment is included is set out in your policy wording';
    if (!waitFact) return beyondFacts ? decided('depends', beyond) : decided('covered', 'Your policy schedule lists maternity as covered');
    needs(waitFact, holdsValue(waitFact)); addValue(waitFact);
    if (!waitEnded(waitFact)) return decided('depends', `Your policy schedule lists maternity as covered after ${waitLead(waitFact)}${endsClause(waitFact)}`);
    // The wait has ended on the policy start the schedule prints, so that start date is an input too.
    const start = startOf(waitFact);
    if (start) { const year = start.iso.slice(0, 4); needs(start.fact, quote => String(quote ?? '').includes(year)); }
    return beyondFacts ? decided('depends', beyond) : decided('covered', 'Your policy schedule lists maternity as covered');
  }

  function category(key) {
    const fact = held(key);
    const flag = fact?.value?.value;
    if (typeof flag !== 'boolean' && fact?.value?.unclear !== true) return null;
    const { topic } = BOOL_TOPICS[key];
    if (unclearBool(fact)) { needs(fact, () => false); return decided('depends', `Your policy schedule does not clearly say whether it covers ${topic}`); }
    needs(fact, boolQuoteHolds(flag, key));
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

  // #844 D1: a Yes that does not back the asked full or count word becomes Depends. A printed No stays No with any such word (D4).
  if (result.verdict === 'covered') {
    const asked = askQualifiers(question, ...askTexts);
    const gap = unbackedAskText({ full: asked.full && !noCapPrinted, count: asked.count }, { confirmed: inputs[0]?.fact.status === 'user_confirmed', quote: place(inputs[0]?.fact ?? { sourceIds: [] })?.quote });
    if (gap) result = decided('depends', `${result.reason}, ${gap}`);
    // FOR LEGAL REVIEW.
    else if (inputs[0]?.fact.factKey === 'ambulance_limit' && [question, ...askTexts].some(text => AIR_AMBULANCE.test(String(text ?? ''))) && !AIR_AMBULANCE.test(String(place(inputs[0].fact)?.quote ?? '').slice(0, 400))) {
      result = decided('depends', `${result.reason}, but ${inputs[0].fact.status === 'user_confirmed' ? 'the detail you confirmed' : 'the printed line'} does not name air ambulance`);
    }
  }

  if (inputs.length === 0) return null;
  if (inputs.some(({ fact }) => clashing(fact.factKey))) return null;
  // An open conflict on any input key (co-pay, deductible, start date, policy period too), not only the topic keys: code does not pick a side.
  if (inputs.some(({ fact }) => conflictKeys.has(fact.factKey))) return null;

  // Tier gate (mirrors guard C9): a Yes or No needs every input confirmed, reviewed, or read from the household's own schedule with a page and a quote that holds the value.
  // checkWithInsurer is true for every unreviewed product_term (collate.js:193), so an own printed reading is exempt from it; insurer-tier facts never reach as-printed.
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
  if ((verdict === 'covered' || verdict === 'not_covered') && (holdings.size > 1 || !memberScoped || firmAllowed === false)) verdict = 'depends';

  // #844 D5: the person's own document, after every other gate. FOR LEGAL REVIEW.
  let ownLine = null;
  let ownText = null;
  if ((verdict === 'covered' || verdict === 'not_covered') && ownDocument) {
    const factKey = inputs[0].fact.factKey;
    if (!ownDocument.failed) {
      const waitKeys = factKey === 'maternity_covered' ? ['waiting_maternity'] : ['waiting_initial', 'waiting_specific'];
      ownLine = ownDisagreeingLine({
        factKey, verdict, clauses: ownDocument.clauses, factLine: place(inputs[0].fact), waitHeld: waitKeys.some(key => daysOf(held(key)) > 0), sumInsuredMinor: held('sum_insured')?.value?.amountMinor ?? null,
        askedMinor: noCapPrinted ? null : factKey === 'ambulance_limit' ? askedEventAmountMinor(question) : askedPerDayAmountMinor(question),
      });
    }
    if (ownLine) {
      const printed = place(inputs[0].fact);
      const first = asPrinted(inputs[0]) && printed.quote.length <= 160 ? `Your policy schedule prints "${clip(printed.quote, 160)}" (page ${printed.page})` : result.reason;
// WHY no "the two do not agree": both lines are quoted, so the text stays true when code read the second one wrong.
      ownText = holdsIdentifier(ownLine.sentence) ? `${first}. Your own document has a line on this on page ${ownLine.page} that I cannot show here. Ask your insurer which one applies.`
        : `${first}. Your own document also prints "${ownLine.line}" (page ${ownLine.page}). Ask your insurer which one applies.`;
      if (holdsIdentifier(ownLine.sentence)) ownLine = { ...ownLine, withheld: true };
    } else if (ownDocument.failed && verdict === 'covered') result = decided('depends', `${result.reason}, but we could not check the rest of your own document for a line that says otherwise`);
    if (ownLine || (ownDocument.failed && verdict === 'covered')) verdict = 'depends';
  }

  const ruleInputs = inputs.map(item => {
    const base = { factId: factId(item.fact), status: item.fact.status, tier: item.fact.sourceTier };
    return verdict !== 'depends' && !VERIFIED_STATUSES.has(item.fact.status) && asPrinted(item) ? { ...base, tier: 'own_pdf', basis: 'as_printed', page: place(item.fact).page } : base;
  });
  const lead = inputs[0].fact;
  const pages = [...new Set(inputs.map(item => place(item.fact)?.page).filter(page => Number.isInteger(page) && page >= 1))].sort((a, b) => a - b).slice(0, 2);
  // An own reading that failed the as-printed gate is never called "as printed": the person is told it is not yet confirmed.
  const unconfirmed = inputs.some(item => item.fact.sourceTier === 'own_pdf' && item.fact.status === 'extracted_unverified' && !asPrinted(item));
  const source = sourceSentence(lead, pages, place(lead)?.page, unconfirmed);
  // A reviewed insurer term is the insurer's published terms, not the person's schedule, so the reason names it (FOR LEGAL REVIEW). Keyed on the
  // reviewed-term source id so every other insurer-tier and own-schedule reason stays byte-identical.
  const reason = lead.sourceTier === 'ida_wording' && isReviewedTermSourceId(lead.sourceIds[0])
    ? result.reason.replace(/Your policy schedule lists/g, "Your insurer's published terms list").replace(/Your policy schedule prints/g, "Your insurer's published terms print") : result.reason;
  return {
    ruleResult: { ruleResultId: `fact_verdict:${factId(lead)}`, verdict, values, inputs: ruleInputs },
    text: ownText ?? `${reason}. ${source}.`,
    factsUsed: inputs.map(item => item.fact),
    ...(ownLine ? { ownLine } : {}),
  };
}

/**
 * F2b (C08): a named procedure on the insurer's printed specified-wait list, with a held specific-disease wait and a start date, gets a Depends lead
 * that states the covered-from date. Pure. The caller proves the printed list row, the single holding and the question shape before calling.
 * Why it is here: this module is the only producer of `fact_verdict:` rule results, so the date in the text rides on a rule result the guard accepts.
 * The verdict is always `depends`: a waiting period never gives a code No (accident cover, continuity and later dates can change it).
 * Returns null when the wait or the start cannot give a future covered-from date; the caller then keeps today's answer.
 * `later` (round 3, C08): an optional {who, label, coveredFrom, values, inputs} for a declared condition whose own PED wait ends after the procedure date; the text then leads with that later date.
 * @param {{label:string, heldFact:object, startIso:string, startBasis:string, today:string, later?:object|null}} args
 */
export function specifiedWaitVerdict({ label, heldFact, startIso, startBasis, today, later = null } = {}) {
  const days = heldFact?.value?.days;
  const factId = heldFact?.sourceIds?.[0];
  if (!SERVED_STATUSES.has(heldFact?.status) || typeof factId !== 'string' || !Number.isInteger(days) || days <= 0) return null;
  if (typeof label !== 'string' || label === '' || typeof startBasis !== 'string' || startBasis === '' || typeof today !== 'string') return null;
  const coveredFrom = addWait(startIso, { days, original: heldFact.value.original });
  const written = monthDay(coveredFrom);
  if (!coveredFrom || !written || coveredFrom <= today) return null;
  const printedWait = waitText({ days, original: heldFact.value.original }) ?? `${days} days`;
  const laterWritten = later && typeof later.coveredFrom === 'string' && later.coveredFrom > coveredFrom && typeof later.who === 'string' && later.who !== ''
    && typeof later.label === 'string' && later.label !== '' ? monthDay(later.coveredFrom) : null;
  // FOR LEGAL REVIEW
  const text = laterWritten
    ? `Not yet: cover for this likely starts on ${laterWritten}. ${later.who} has ${later.label} declared as a pre-existing condition, with a waiting period until then, and treatment linked to it waits for that date. ${label} is also on your plan's list of named procedures with a waiting period of ${printedWait}, which ends on ${written} counted from ${startBasis}. Neither date applies if the treatment is needed because of an accident.`
    : `Not yet: ${label} is on your plan's list of named procedures with a waiting period of ${printedWait}. Counted from ${startBasis}, cover for it starts on ${written}, unless the treatment is needed because of an accident.`;
  return {
    coveredFrom: laterWritten ? later.coveredFrom : coveredFrom,
    text,
    ruleResult: {
      ruleResultId: `fact_verdict:spec_wait:${factId}`,
      verdict: 'depends',
      values: [{ kind: 'duration', days }, { kind: 'date', iso: coveredFrom }, ...(laterWritten ? [{ kind: 'date', iso: later.coveredFrom }, ...(later.values ?? [])] : [])],
      inputs: [{ factId, status: heldFact.status, tier: heldFact.sourceTier }, ...(laterWritten ? (later.inputs ?? []) : [])],
    },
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
