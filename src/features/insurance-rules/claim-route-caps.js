// Read caps of one cover for the claim estimate: a room rent cap or a treatment sub-limit that was read from a document.
// It exists because the estimate used to ignore a read cap, so the amount could be above what the policy prints. A cap lowers the amount only when it
// is plain rupees on the member's own schedule for exactly the asked treatment; any other read cap takes the amount away. Default deny: a new wording
// that is not recognised costs an amount, never shows a wrong one. Pure: no I/O, no clock, no model call.

import { NO_CAP_FORMS, normalise } from './fact-verdict.js';

// A room cell that names no cap and no "no cap" either: it stays unread, so the card keeps its "I have not read" line.
const UNREAD_ROOM_TEXT = new Set(['', 'nil', 'na', 'n a', 'none', 'not applicable', 'covered', 'yes', 'no']);
const MAX_PRINTED = 60;
const MAX_QUOTE = 160;
/** The cap states that leave no safe number. */
export const REMOVES_AMOUNT = new Set(['unknown', 'conflict', 'stated']);

// The whole cell must be one of these to mean "no cap". One extra word ("in network hospitals", "for a single room", "up to Rs 5,000") is a cap.
// Kept here, not in the shared NO_CAP_FORMS: a wider set there would change firm chat answers.
const NO_CAP_CELLS = new Set([
  ...NO_CAP_FORMS, 'no room rent limit', 'no limit', 'no sub limit', 'no sublimit', 'unlimited', 'at actuals', 'as per actuals', 'on actuals', 'actuals',
  'actuals up to sum insured', 'up to sum insured', 'covered up to sum insured', 'no restriction', 'no cap', 'nil limit', 'any room', 'any room category',
]);
// Only case, dots, hyphens and spacing are folded. WHY not all punctuation: "No limit*" points to a footnote.
const cellOf = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/\./g, '').replace(/[-_\s]+/g, ' ').replace(/\bupto\b/g, 'up to').trim();
const namesNoCap = (text) => UNREAD_ROOM_TEXT.has(normalise(text)) || NO_CAP_CELLS.has(cellOf(text));
// A footnote mark says the cell is qualified elsewhere. Tested on the raw cell: NFKC turns a superscript digit into an ordinary one.
const FOOTNOTED = /[*†‡#§]|[¹²³⁰⁴-⁹]\s*\.?\s*$/;

// The question is about an ICU stay. Dots are dropped first, so "I.C.U." counts.
const ICU_ASKED = /(?<![\p{L}\p{N}])(?:icu|iccu|nicu|picu|ccu|intensive\s+care|critical\s+care|coronary\s+care\s+unit)(?![\p{L}\p{N}])/iu;
export const asksAboutIcu = (message) => ICU_ASKED.test(String(message ?? '').normalize('NFKC').replace(/\./g, '').replace(/-/g, ' '));

// Words that stand for a whole treatment category, so a limit on them applies to every treatment of the category.
const WHOLE_CATEGORY = Object.freeze({
  cardiac: ['heart', 'cardiac'], joint_replacement: ['joint replacement'], maternity: ['maternity', 'pregnancy', 'pregnant'], cancer: ['cancer'],
  renal: ['renal'], orthopaedic: ['orthopaedic'], ophthalmic: ['ophthalmic'], digestive: ['digestive'], neurology: ['neurology'],
});
const SAME_TREATMENT = Object.freeze({ chemo: 'chemotherapy', 'c-section': 'caesarean', csection: 'caesarean', 'c section': 'caesarean', diabetic: 'diabetes' });
// WHY: a knee or hip replacement is also an orthopaedic operation, so a limit on one may apply to the other.
const OVERLAPPING = Object.freeze([['joint_replacement', 'orthopaedic']]);
const PROCEDURE_WORD = /\s+(?:surgery|operation|treatment|procedure)s?$/;

const plain = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[_\s]+/g, ' ').trim();
const singular = (word) => SAME_TREATMENT[word] ?? word;

// One label to { category, word, whole }, or null. The whole label must be one known treatment: "cataract per eye" is not one.
function treatmentOf(label, vocabulary) {
  const word = plain(label).replace(PROCEDURE_WORD, '');
  for (const [category, whole] of Object.entries(WHOLE_CATEGORY)) if (whole.includes(word)) return { category, word, whole: true };
  for (const [category, words] of Object.entries(vocabulary)) {
    const found = words.find((item) => word === item || word === `${item}s`);
    if (found) return { category, word: singular(found), whole: false };
  }
  return null;
}

// 'same' | 'other' | 'unclear': does a limit printed for this treatment apply to the asked one?
function relationTo(asked, treatment) {
  if (!treatment) return 'unclear';
  if (treatment.category !== asked.category) {
    return OVERLAPPING.some((pair) => pair.includes(treatment.category) && pair.includes(asked.category)) ? 'unclear' : 'other';
  }
  if (treatment.whole) return 'same';
  return asked.words.length === 1 && asked.words[0] === treatment.word ? 'same' : 'unclear';
}

// Does the printed line name the asked category anywhere, also in part ("Cataract, knee: ...")? A list line is stored under one of its treatments only.
const COMMON_WORDS = new Set(['replacement', 'attack', 'section']);
function namesCategory(quote, category, vocabulary) {
  const line = plain(quote);
  const phrases = [...(vocabulary[category] ?? []), ...(WHOLE_CATEGORY[category] ?? [])];
  if (phrases.some((phrase) => line.includes(phrase))) return true;
  const words = phrases.flatMap((phrase) => phrase.split(' ')).filter((word) => word.length > 2 && !COMMON_WORDS.has(word));
  return line.split(/[^\p{L}\p{N}]+/u).some((word) => words.includes(word));
}

// A line listing several items, one of them unknown to the vocabulary ("Hernia, eye surgery"), may cover the asked treatment under that name.
function hasUnknownListItem(quote, asked, vocabulary) {
  const itemsOf = (text) => text.split(/[,;|/+&:•]|\b(?:and|or)\b/).map((item) => item.replace(/\b(?:sub-?\s?limits?|limits?|up ?to|maximum|max|each|for|on|of)\b|[-–—]/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const [head, ...rest] = plain(quote).split(/(?:rs\.?|inr|₹)\s*\d[\d,]*/);
  const items = itemsOf(head).length > 0 ? itemsOf(head) : itemsOf(rest.join(' '));
  return items.length > 1 && items.some((item) => relationTo(asked, treatmentOf(item, vocabulary)) !== 'other');
}

// The whole quote must be "<treatment> [limit]: Rs <amount>". WHY the whole quote: "per eye", "10% of sum insured, maximum" and "after two years"
// each change what is paid, and a list of such words is never complete.
const PLAIN_RUPEES = /^(?:sub-?\s?limit (?:for|on) )?(.*?)\s*(?:sub-?\s?limit|limit|cap)?\s*[:|=–—-]?\s*(?:up ?to\s+)?(?:rs\.?|inr|₹)\s*(\d[\d,]*)(?:\.0+)?\s*(?:\/-|only)?\s*\.?$/;
function printedPlainly(quote, amountInr) {
  const match = PLAIN_RUPEES.exec(plain(quote));
  return match && Number(match[2].replace(/,/g, '')) === amountInr ? { label: match[1].trim() } : null;
}

const rupeesOf = (value) => (Number.isFinite(value?.amountMinor) && value.amountMinor > 0 ? Math.floor(value.amountMinor / 100) : null);

/**
 * @returns {{ treatmentCapInr: number|null, amountUnknown: boolean, subLimitMatched: boolean, caps: {kind:'room'|'sub_limit'|'icu', state:'used'|'unknown'|'conflict'|'stated'|'noted', amountInr:number|null, printed:string|null, fact:object|null}[] }}
 *   treatmentCapInr: the cap the engine applies. amountUnknown: a cap was read and has no safe number, so no amount may be shown.
 *   subLimitMatched: a plain limit for exactly this treatment was read, so the card does not call it unread.
 *   scopedSubLimits: rows kept apart from `facts` by claim-inputs-service.js; each carries its own quote, page and document.
 */
export function readCaps({ facts, scopedSubLimits, conflicts, places, holdingId, category, categoryWords, vocabulary, billInr, hasDeductible, icuAsked = false }) {
  const onHolding = (entry, key) => entry?.factKey === key && (entry.holdingId == null || entry.holdingId === holdingId);
  const held = (key) => (Array.isArray(facts) ? facts : []).filter((fact) => onHolding(fact, key));
  const disputed = (key) => (Array.isArray(conflicts) ? conflicts : []).some((conflict) => onHolding(conflict, key));
  const quoteOf = (fact) => fact.quote ?? places?.get?.(fact.sourceIds?.[0])?.quote;
  const caps = [];
  // A choice of the owner that rests on no document row has only its own id as source.
  const ownerOnly = (fact) => fact.sourceTier === 'user_declaration' && (fact.sourceIds?.length ?? 0) < 2;
  const unknown = (kind, fact, { amountInr = null, printed = null } = {}) => caps.push({ kind, state: 'unknown', amountInr, printed, fact, ...(fact && ownerOnly(fact) && { noDocument: true }) });
  // A limit the owner stated and no document shows: no amount, and never called printed.
  const stated = (kind) => caps.push({ kind, state: 'stated', amountInr: null, printed: null, fact: null });
  const conflict = (kind) => caps.push({ kind, state: 'conflict', amountInr: null, printed: null, fact: null });

  const unlessNoCap = (kind, fact, text, raw = text) => {
    if (FOOTNOTED.test(String(raw ?? '')) || !namesNoCap(text)) unknown(kind, fact, { printed: String(text).normalize('NFKC').replace(/\s+/g, ' ').trim() });
  };

  // ---- room rent: the route never knows the room charge or the days, and a room above the cap can cut the whole bill, so no number is safe ----
  for (const fact of held('room_rent_limit')) {
    const amountInr = rupeesOf(fact.value);
    if (fact.status !== 'conflicting' && amountInr !== null) unknown('room', fact, { amountInr });
  }
  for (const fact of held('room_rent_text')) {
    if (fact.status === 'conflicting') conflict('room');
    else unlessNoCap('room', fact, fact.value?.text ?? '');
  }
  for (const fact of held('room_category')) {
    if (fact.status === 'conflicting') conflict('room');
    else unlessNoCap('room', fact, plain(fact.value?.value ?? fact.value?.text), fact.value?.value ?? fact.value?.text);
  }
  // A disputed room_rent_limit is already asked about by the inputs builder (doc_conflict).
  if (disputed('room_rent_text') || disputed('room_category') || (scopedSubLimits ?? []).some((fact) => fact.holdingId === holdingId && fact.factKey.startsWith('room_') && fact.status === 'conflicting')) conflict('room');

  // ---- ICU: it cuts the payout only if an ICU is used, so it is named and the amount stays, unless the question is about an ICU stay ----
  const icuRead = [
    ...held('icu_limit').filter((fact) => fact.status === 'conflicting' || rupeesOf(fact.value) !== null),
    ...held('icu_limit_text').filter((fact) => fact.status === 'conflicting' || !namesNoCap(fact.value?.text ?? '')),
  ];
  const icu = icuRead.filter((fact) => !ownerOnly(fact));
  const icuDisputed = disputed('icu_limit') || disputed('icu_limit_text') || icu.some((fact) => fact.status === 'conflicting');
  // One entry per cover, so one line. A disputed limit is named without its words.
  if (icuDisputed || icu.length > 0) {
    const fact = icuDisputed ? null : icu.find((item) => quoteOf(item)) ?? icu[0];
    caps.push({ kind: 'icu', state: icuAsked ? 'unknown' : 'noted', amountInr: null, printed: null, fact });
  } else if (icuAsked && icuRead.length > 0) stated('icu');

  // ---- treatment sub-limit ----
  const asked = { category, words: [...new Set((categoryWords ?? []).map((word) => treatmentOf(word, vocabulary)).filter((item) => item && !item.whole).map((item) => item.word))] };
  const usable = [];
  const scopedRows = (Array.isArray(scopedSubLimits) ? scopedSubLimits : []).filter((fact) => fact?.factKey === 'sub_limit' && fact.holdingId === holdingId);
  for (const fact of [...held('sub_limit'), ...scopedRows]) {
    const scoped = plain(fact.scopeKey) !== '';
    const byScope = scoped ? relationTo(asked, treatmentOf(fact.scopeKey, vocabulary)) : null;
    // WHY the quote too: "Hernia, cataract: Rs 40,000" may be stored under hernia only.
    if (byScope === 'other' && !namesCategory(quoteOf(fact), category, vocabulary) && !hasUnknownListItem(quoteOf(fact), asked, vocabulary)) continue;
    if (fact.status === 'stated') { stated('sub_limit'); continue; }
    // An insurer reading its own quote does not show: a limit may exist, but there is nothing to print and no second reading to report.
    if (fact.reason === 'unproven') { unknown('sub_limit', null); continue; }
    if (fact.status === 'conflicting') { conflict('sub_limit'); continue; }
    const amountInr = rupeesOf(fact.value);
    if (amountInr === null) continue;
    const printed = printedPlainly(quoteOf(fact), amountInr);
    const byQuote = printed && printed.label !== '' ? relationTo(asked, treatmentOf(printed.label, vocabulary)) : null;
    const matches = printed !== null && (scoped ? byScope === 'same' && (byQuote === null || byQuote === 'same') : byQuote === 'same');
    // Insurer wording backs a Depends only, never a number.
    if (matches && fact.sourceTier === 'own_pdf') usable.push({ fact, amountInr });
    else unknown('sub_limit', fact, { amountInr });
  }
  if (disputed('sub_limit')) conflict('sub_limit');
  let treatmentCapInr = null;
  // Two limits that both match: code does not choose one or guess that they are the same.
  if (usable.length > 1) for (const { fact, amountInr } of usable) unknown('sub_limit', fact, { amountInr });
  // A plain cap at or above the bill cannot cut anything. A deductible with a cap has two possible orders, so it has no safe number.
  else if (usable.length === 1 && !(billInr > 0 && usable[0].amountInr >= billInr)) {
    const [{ fact, amountInr }] = usable;
    if (hasDeductible) unknown('sub_limit', fact, { amountInr });
    else { treatmentCapInr = amountInr; caps.push({ kind: 'sub_limit', state: 'used', amountInr, printed: null, fact }); }
  }
  const amountUnknown = caps.some((cap) => REMOVES_AMOUNT.has(cap.state));
  return { treatmentCapInr: amountUnknown ? null : treatmentCapInr, amountUnknown, subLimitMatched: usable.length > 0, caps: amountUnknown ? caps.filter((cap) => cap.state !== 'used') : caps };
}

/** The cap as the card names it: rupees, or the short printed words. Null when it cannot be named without risk. */
export function capText({ kind, amountInr, printed }, quote = '') {
  if (kind === 'icu') { const line = quote.replace(/\s+/g, ' ').trim(); return line !== '' && line.length <= MAX_QUOTE ? `"${line}"` : null; }
  if (amountInr !== null) return `Rs ${amountInr.toLocaleString('en-IN')}${kind === 'room' ? ' a day' : ''}`;
  return printed && printed.length <= MAX_PRINTED ? `"${printed}"` : null;
}
