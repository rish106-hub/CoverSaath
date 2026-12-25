// Deterministic fact extraction over sectioned document chunks. No model, no provider call, no I/O.
// A fact is read only from a printed line of the form "Label: value", a table row "Label | value | Label | value ...", a two-row
// table whose first row holds only labels and whose single second row holds the values, or a fixed sentence (premium certificate).
// A policy period printed as label + dates with no separator, or across two lines, and the premium certificate sentence are read
// over the whole chunk text (readChunkPhrases).
// The label decides the fact type, the normaliser (normalisers.js) decides the value, and the printed cells are the quote. A label
// on one line and its value on the next (outside a table), and anything a regular expression cannot read are NOT read here: they
// are left to the model path or stay unread. Nothing is guessed: an unreadable value gives no fact, and two different printed values for the
// same fact give a conflicting fact that holds no value.
//
// The output is a candidate list. Every candidate is verified against its chunk by evidence-verify.js before anything is stored.

import { FACT_TYPES } from './fact-types.js';
import {
  INVISIBLE_CHARACTERS, NUMBER_WORDS, comparable, hasUnreadDuration, parse, parseNcbTiers, parsePaymentEvent, scan, valuesIn,
} from './normalisers.js';

export const EXTRACTION_LIMITS = Object.freeze({ maxLineChars: 500, maxLines: 4000, maxFacts: 200, maxEvidencePerFact: 4, maxChunks: 2000 });

const i = pattern => new RegExp(pattern, 'i');
const dash = '[\\s-]*';

// label: tested against the text before the first ':' or ' | ' (trimmed, parenthetical qualifiers allowed where listed)
// kind: the normaliser kind of FACT_TYPES[factType].parse; mode 'one' reads exactly one distinct value from the rest of the line
const SPECS = Object.freeze([
  { factType: 'sum_insured', label: i(`^(?:basic\\s+|total\\s+|base\\s+)?sum\\s+insured\\s*(?:\\([^)]*\\))?$`) },
  { factType: 'premium_total', label: i(`^(?:(?:total|gross|final)\\s+premium(?:\\s+(?:payable|amount))?|premium\\s+(?:payable|amount))\\s*(?:\\([^)]*\\))?$`) },
  { factType: 'premium_base', label: i(`^(?:basic|base|net)\\s+premium\\s*(?:\\([^)]*\\))?$`) },
  { factType: 'premium_gst', label: i(`^(?:gst|igst|total\\s+gst|gst\\s+amount)\\b[^:|]{0,30}$`) },
  { factType: 'deductible', label: i(`^(?:annual\\s+|aggregate\\s+)?deductible$`) },
  { factType: 'room_rent_limit', label: i(`^room\\s+rent(?:\\s+(?:limit|cap|eligibility))?$`) },
  { factType: 'room_rent_text', label: i(`^room\\s+rent(?:\\s+(?:limit|cap|eligibility))?$`), unlessMoney: true, limitText: true },
  { factType: 'icu_limit_text', label: i(`^(?:icu|intensive\\s+care(?:\\s+unit)?)(?:\\s+(?:charges?|rent|limit|room(?:\\s+rent)?))?$`), limitText: true },
  { factType: 'pre_hospitalisation_days', label: i(`^pre${dash}hospitali[sz]ation(?:\\s+(?:expenses|period|days|cover|medical\\s+expenses))?$`) },
  { factType: 'post_hospitalisation_days', label: i(`^post${dash}hospitali[sz]ation(?:\\s+(?:expenses|period|days|cover|medical\\s+expenses))?$`) },
  { factType: 'policy_period', label: i(`^(?:policy\\s+period|period\\s+of\\s+(?:insurance|cover|policy)|insurance\\s+period|policy\\s+(?:term|duration))$`) },
  { factType: 'issue_date', label: i(`^(?:(?:policy\\s+)?(?:issue|issuance)\\s+date|date\\s+of\\s+issue)$`) },
  { factType: 'start_date', label: i(`^(?:(?:policy\\s+|risk\\s+)?(?:start|commencement|inception)\\s+date|date\\s+of\\s+commencement)$`) },
  { factType: 'end_date', label: i(`^(?:(?:policy\\s+)?(?:end|expiry)\\s+date|date\\s+of\\s+expiry)$`) },
  { factType: 'renewal_date', label: i(`^(?:next\\s+)?(?:renewal|premium\\s+due)\\s+date$`) },
  { factType: 'continuous_coverage_since', label: i(`^(?:continuous\\s+coverage(?:\\s+(?:since|from|date))?|insured\\s+since)$`) },
  { factType: 'grace_period', label: i(`^grace\\s+period$`) },
  { factType: 'free_look_period', label: i(`^free${dash}look\\s+period$`) },
  { factType: 'waiting_initial', label: i(`^(?:initial\\s+waiting\\s+period|waiting\\s+period\\s*\\(?\\s*initial\\s*\\)?)$`) },
  { factType: 'waiting_ped', label: i(`^(?:(?:pre${dash}existing\\s+(?:diseases?|conditions?)|ped)\\s+wait(?:ing)?\\s+period(?:\\s+applicable[^|]{0,40})?|waiting\\s+period\\s*(?:for\\s+)?\\(?\\s*(?:ped|pre${dash}existing[^)]*)\\)?)$`) },
  { factType: 'waiting_specific', label: i(`^specifi(?:c|ed)(?:\\s+(?:disease|illness)(?:es)?)?(?:\\s*/\\s*procedures?)?\\s+waiting\\s+period$`), fixedScope: 'specific_diseases' },
  { factType: 'waiting_maternity', label: i(`^maternity\\s+waiting\\s+period$`) },
  { factType: 'waiting_specific', label: i(`^(?:specific\\s+disease\\s+)?waiting\\s+period\\s+(?:for|-)\\s+(.+)$`), scoped: true },
  { factType: 'claim_submission_deadline', label: i(`^(?:claim\\s+(?:intimation|submission|filing)\\s+(?:deadline|period)|reimbursement\\s+(?:submission\\s+)?(?:deadline|period))$`) },
  { factType: 'copay_percent', label: i(`^co${dash}pay(?:ment)?(?:\\s+percent(?:age)?)?$`) },
  { factType: 'ncb_current', label: i(`^(?:current|accrued|earned)\\s+(?:no${dash}claim\\s+bonus|ncb|bonus)$`) },
  { factType: 'ncb_max', label: i(`^(?:maximum|max)\\s+(?:no${dash}claim\\s+bonus|ncb|bonus)$`) },
  { factType: 'ncb_table', label: i(`^(?:no${dash}claim\\s+bonus|ncb|cumulative\\s+bonus)$`) },
  { factType: 'loyalty_bonus', label: i(`^(?:guaranteed\\s+)?loyalty\\s+bonus$`) },
  { factType: 'last_payment', label: i(`^(?:last|previous)\\s+(?:premium\\s+)?payment$`) },
  { factType: 'payment_mode_last', label: i(`^(?:(?:last|previous)\\s+)?(?:premium\\s+)?(?:payment\\s+mode|mode\\s+of\\s+payment)$`) },
  { factType: 'payment_frequency', label: i(`^(?:(?:premium\\s+)?payment\\s+(?:mode|frequency)|premium\\s+frequency|frequency\\s+of\\s+payment|mode\\s+of\\s+premium\\s+payment)$`) },
  { factType: 'payment_count', label: i(`^(?:number\\s+of\\s+)?(?:premiums?\\s+paid|payments?\\s+made)$`) },
  { factType: 'payment_total', label: i(`^(?:total\\s+premiums?\\s+paid(?:\\s+(?:till|to)\\s+date)?|premiums?\\s+paid\\s+to\\s+date)$`) },
  { factType: 'seller_type', label: i(`^(?:sold\\s+by|(?:distribution\\s+|sales\\s+)?channel|intermediary(?:\\s+type)?|source\\s+of\\s+business|point\\s+of\\s+sale)$`) },
  { factType: 'seller_name', label: i(`^(?:(?:agent|broker|intermediary|posp|seller|distributor|corporate\\s+agent)\\s+name|name\\s+of\\s+(?:agent|broker|intermediary|seller))$`) },
  { factType: 'seller_code', label: i(`^(?:agent|broker|intermediary|posp|seller)\\s+(?:code|id)$`) },
  { factType: 'seller_irdai_registration', label: i(`^(?:agent|broker|intermediary|posp)\\s+(?:irdai\\s+)?(?:registration|licen[cs]e)\\s*(?:no\\.?|number)$`) },
  { factType: 'member_count', label: i(`^(?:number\\s+of\\s+(?:insured\\s+)?members|no\\.?\\s+of\\s+(?:lives|members|insured)|members\\s+(?:insured|covered))$`) },
]);

// A5a rule A: a definition sentence is not a schedule value. A cue anywhere in the value text (rest) refuses the pair.
const DEFINITION_TEXT = /(?:m|rn)ea(?:n|m|rn)s|m\s+e\s+a\s+n\s+s|(?<![\p{L}])(?:(?:m|rn)ea[nm](?:t|ing)?|defined\s+as|denot(?:e|es|ed|ing)|refers\s+to|construed|connot(?:e|es)|signif(?:y|ies)|matlab|arth\s+ha?i|ya+ni|arthat)(?![\p{L}])|मतलब|अर्थ|अभिप्राय|तात्पर्य|परिभाषा/iu;
// A value cell that opens like a definition sentence ("i.e. ...", "that is ...", "is a ...", "shall be the ...").
const DEFINITION_LEAD = /^\s*(?:i\.?\s?e\.?|that\s+is|(?:is|are|shall\s+be)\s+(?:a|an|the))(?![\p{L}])/iu;
// A duration cell that opens with "a/an/the ... period" restates the term ("a period up to 36 months", "the specified period of 30 days").
const PERIOD_LEAD = /^\s*(?:a|an|the)\s+(?:[\p{L}-]+\s+){0,2}period(?![\p{L}])/iu;
// A waiting period printed as a bound before a duration ("up to 36 months") is the regulator ceiling, not this policy's period.
// The count may be in figures, words ("thirty six"), both ("36 (thirty six)") or in brackets alone ("[36]").
const BOUND_WORD = `(?:${NUMBER_WORDS.join('|')})`;
const BOUND_NUMBER = `(?:\\d{1,3}|${BOUND_WORD}(?:[\\s\\p{Pd}\\u2212]+(?:and\\s+)?${BOUND_WORD})*)`;
const BOUND_COUNT = `(?:${BOUND_NUMBER}(?:\\s*[(\\[][^()\\[\\]]{0,40}[)\\]])?|[(\\[]\\s*${BOUND_NUMBER}\\s*[)\\]])`;
const WAITING_BOUND = new RegExp(`(?<![\\p{L}])(?:up\\s*-?\\s*to|upto|max(?:imum)?|not\\s+exceeding)\\s*(?:of\\s+)?${BOUND_COUNT}\\s*(?:months?|years?|yrs?|days?)(?![\\p{L}])`, 'iu');
const MAX_LIMIT_TEXT = 60;
const slug = text => text.toLowerCase().normalize('NFC').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);

// A schedule row may start with its number ("1.1.a Room Rent", "2.12 Grace Period") and a CIS label may end with its code
// ("Initial waiting Period (Code-Excl03)"). Both are printed noise around the label: they are removed before the label is tested.
// The quote still holds the whole printed row.
const ROW_NUMBER = '(?:\\d{1,2}(?:\\.\\d{1,3}){1,3}(?:\\.?[a-z])?|\\d{1,2}[.)]|\\d{1,2}\\.[a-z])[.)]?';
const ROW_PREFIX = new RegExp(`^${ROW_NUMBER}\\s+(?=\\S)`, 'i');
const CODE_SUFFIX = /\s*\((?:code\s*[-:]?\s*)?[a-z]{2,6}\s*-?\s*\d{1,3}\)\s*$/i;
const labelText = cell => cell.replace(ROW_PREFIX, '').replace(CODE_SUFFIX, '').trim();

const isLabelCell = cell => { const text = labelText(cell); return SPECS.some(spec => spec.label.test(text)); };
const cellsOf = line => line.split(' | ').map(cell => cell.trim());

// Label/value pairs of one table row: each cell a label matches, with the cells after it up to the next label cell. The quote is
// exactly those printed cells joined as the row prints them, so it is a literal piece of the line. Several values after one label
// stay together and are read as ambiguous (no fact), as before.
function rowPairs(line) {
  const cells = cellsOf(line);
  const pairs = [];
  // A header row (two or more label cells, no digit anywhere) holds no values: its cells are read against the row below it.
  if (!/\d/.test(line) && cells.filter(cell => isLabelCell(cell)).length >= 2) return pairs;
  for (let index = 0; index < cells.length - 1; index += 1) {
    if (!cells[index] || !isLabelCell(cells[index])) continue;
    let end = index + 1;
    while (end < cells.length && !isLabelCell(cells[end])) end += 1;
    const values = cells.slice(index + 1, end).filter(Boolean);
    if (values.length === 0) continue;
    const quoteCells = cells.slice(index, end);
    while (quoteCells.length > 1 && !quoteCells[quoteCells.length - 1]) quoteCells.pop();
    pairs.push({ label: cells[index], rest: values.join(' | '), quote: quoteCells.join(' | ') });
  }
  return pairs;
}

function splitLine(line) {
  const pipe = line.indexOf(' | ');
  const colon = line.indexOf(':');
  // A table row (cells joined by " | ") or a "Label: value" line. The earlier separator wins.
  const useColon = colon >= 0 && (pipe < 0 || colon < pipe);
  if (useColon) return { label: line.slice(0, colon).trim(), rest: line.slice(colon + 1).trim() };
  if (pipe >= 0) return { label: line.slice(0, pipe).trim(), rest: line.slice(pipe + 3).trim() };
  return null;
}

// A numbered row with no separator ("1.6 Post-Hospitalization 180 days", "1.1.a Room Rent  At Actuals"): the longest run of
// words that reads as a label, the rest is the value. A number is required so a sentence is never read as a row.
function spacedRow(line) {
  const prefix = ROW_PREFIX.exec(line);
  if (!prefix) return [];
  const words = line.slice(prefix[0].length).trim().split(/\s+/);
  for (let count = Math.min(words.length - 1, 8); count >= 1; count -= 1) {
    const label = labelText(words.slice(0, count).join(' '));
    const rest = words.slice(count).join(' ');
    if (SPECS.some(spec => !spec.scoped && spec.label.test(label))) return [{ label, rest, quote: line }];
  }
  return [];
}

const MEMBER_LINE = /\b(?:self|spouse|child|son|daughter|father|mother|member\s*\d*|age)\b/i;
const NOT_MEMBER_AGE = /waiting|period|term|renew|since|policy|premium|cover|tenure/i;

/** One candidate per (fact type, scope) occurrence: { factType, scopeKey, value, raw, quote, page, blockIndex, clauseId }. */
// Premium certificates print the amount received in a sentence ("received an amount of ₹ 17,000 towards premium"). Read over the
// whole chunk text, so a sentence the OCR wrapped onto two lines, an amount printed in bold (markdown ** or __) and a "/-" suffix are
// still read. The quote is the matched text, a literal piece of the chunk.
const PREMIUM_SENTENCE = /(?:received\s+(?:an\s+)?amount\s+of|amount\s+of)\s+(?:\*\*|__)?\s*(?:₹|rs\.?|inr)\s*[0-9][0-9,]*(?:\.\d{1,2})?(?:\s*\/-)?\s*(?:\*\*|__)?\s+towards\s+(?:the\s+)?premium/gi;

// A policy period printed as its label followed directly by two dates, with no ":" or " | " between label and value, or with the
// label on one line and the dates on the next ("Period of Insurance From 01-04-2026 10:00 AM to 31-03-2027 Midnight"). Read over the
// whole chunk text, so a line longer than maxLineChars and a label and value inside one table cell are read too. A label followed by
// any other word ("Period of Insurance as stated in the Policy Schedule", "Period of Insurance is from ...") is not this shape, and
// neither is a label after "previous", "prior", "expiring", "last", "old", "earlier" or "past" (a renewal schedule prints the old period).
const PERIOD_DATE = '(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{4}|\\d{1,2}(?:st|nd|rd|th)?[\\s-](?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?,?[\\s-]\\d{4})';
const PERIOD_TIME = '(?:\\s*(?:\\d{1,2}[:.]\\d{2}(?:[:.]\\d{2})?\\s*(?:hrs?\\.?|hours)?\\s*(?:am|pm)?|mid\\s?-?night|noon)(?:\\s*hrs?\\.?)?)?';
const PERIOD_LABEL = '(?:policy\\s+period|period\\s+of\\s+(?:insurance|cover|policy)|insurance\\s+period)';
// The label either starts its own line and the dates open the next line, or the dates follow on the same line (after an optional
// ":" or " | "). A label that ends one table row never pairs with dates that open the next row.
const PERIOD_PHRASE = new RegExp(`(?:(?<=^|\\n)[ \\t]*${PERIOD_LABEL}[ \\t]*:?[ \\t]*\\n[ \\t]*|(?<![a-z])(?<!(?:previous|prior|expiring|last|old|earlier|past)\\s+)${PERIOD_LABEL}[ \\t]*(?:[:|][ \\t]*)?)(?:from\\s+)?${PERIOD_DATE}${PERIOD_TIME}\\s*(?:to|till|until|upto|up\\s+to|-|–)\\s*${PERIOD_DATE}${PERIOD_TIME}`, 'gi');

// Chunk-level readings: the premium sentence always; the period phrase only when no line of the chunk already gave a policy_period
// candidate, so a "Label | value" row keeps its tight quote as the only evidence.
function readChunkPhrases({ chunk, add, hadPeriod }) {
  const base = { page: chunk.page, blockIndex: chunk.blockIndexes?.[0] ?? null, clauseId: chunk.id ?? null };
  for (const match of chunk.text.matchAll(PREMIUM_SENTENCE)) {
    const values = valuesIn('money', match[0]);
    if (values.length === 1) add({ factType: 'premium_total', scopeKey: '', value: values[0], raw: match[0], quote: match[0], ...base });
  }
  if (hadPeriod) return;
  for (const match of chunk.text.matchAll(PERIOD_PHRASE)) {
    const values = valuesIn('date_range', match[0]);
    if (values.length === 1) add({ factType: 'policy_period', scopeKey: '', value: values[0], raw: match[0], quote: match[0], ...base });
  }
}

function readLine({ line, chunk, add, pairs = null }) {
  const base = { page: chunk.page, blockIndex: chunk.blockIndexes?.[0] ?? null, clauseId: chunk.id ?? null };
  const split = splitLine(line);
  // A row with no labelled cell may still be a "Label: value" line that holds a pipe in its value: read it the old way.
  const rows = pairs ?? (line.includes(' | ') ? rowPairs(line) : []);
  const labelledRow = line.includes(' | ') && cellsOf(line).some(cell => isLabelCell(cell));
  let candidates = rows.length || labelledRow ? rows : (split && split.rest ? [{ ...split, quote: line }] : []);
  if (candidates.length === 0 && !line.includes(' | ')) candidates = spacedRow(line);
  for (const pair of candidates) readPair({ pair, line, base, add });
  if (MEMBER_LINE.test(line) && !NOT_MEMBER_AGE.test(line)) {
    const where = { quote: line, ...base };
    const ages = valuesIn('age', line);
    // Lines with several ages are several members; the member index is assigned after all lines are read (see extractFacts).
    for (const value of ages) add({ factType: 'member_age', scopeKey: '', value, raw: scan('age', line)[0] ?? line, ...where, memberAge: true });
  }
}

function readPair({ pair, base, add }) {
  const split = pair;
  const where = { quote: pair.quote, ...base };
  {
    for (const spec of SPECS) {
      const labelMatch = spec.label.exec(labelText(split.label));
      if (!labelMatch) continue;
      const { rest } = split;
      if ((spec.factType !== 'seller_name' && (DEFINITION_TEXT.test(rest) || DEFINITION_LEAD.test(rest))) || (FACT_TYPES[spec.factType]?.parse === 'duration' && PERIOD_LEAD.test(rest)) || (spec.factType.startsWith('waiting_') && WAITING_BOUND.test(rest.replace(INVISIBLE_CHARACTERS, '')))) continue;
      if (spec.factType === 'ncb_table') {
        const table = parseNcbTiers(rest);
        if (table) {
          for (const tier of table.tiers) add({ factType: 'ncb_tier', scopeKey: `year_${tier.year}`, value: { bp: tier.bp }, raw: rest, ...where });
          add({ factType: 'ncb_max', scopeKey: '', value: { bp: table.maxBp }, raw: rest, ...where });
        }
        continue;
      }
      if (spec.factType === 'last_payment') {
        const event = parsePaymentEvent(rest);
        if (event?.mode) add({ factType: 'payment_mode_last', scopeKey: '', value: { value: event.mode }, raw: rest, ...where });
        if (event?.dateIso) add({ factType: 'payment_date_last', scopeKey: '', value: { iso: event.dateIso }, raw: rest, ...where });
        continue;
      }
      const definition = FACT_TYPES[spec.factType];
      const kind = definition.parse;
      const scopeKey = spec.fixedScope ?? (spec.scoped ? slug(labelMatch[1] ?? '') : '');
      if (spec.scoped && (!scopeKey || /^(?:initial|pre_existing|ped|maternity)/.test(scopeKey))) continue;
      if (kind === 'text') {
        // A text value is one printed cell: the cells after it (a phone number, a code) belong to other columns.
        const cell = rest.split(' | ')[0];
        // A printed text answer such as "At Actuals" for a limit; an amount is read as money by the fact type of the same label.
        if (spec.unlessMoney && valuesIn('money', rest).length > 0) continue;
        if (spec.limitText && (cell.length > MAX_LIMIT_TEXT || !/[a-z0-9]/i.test(cell))) continue;
        const value = parse('text', cell);
        if (value) add({ factType: spec.factType, scopeKey, value, raw: rest, ...where });
        continue;
      }
      const distinct = new Map(valuesIn(kind, rest).map(value => [comparable(kind, value), value]));
      // Exactly one distinct value on the line, or the line is ambiguous and is not read. A duration that could not be counted
      // ("9 months for plan A, 24/36 months for plan B") is such a second answer too.
      if (distinct.size === 1 && !(kind === 'duration' && hasUnreadDuration(rest))) add({ factType: spec.factType, scopeKey, value: [...distinct.values()][0], raw: rest, ...where });
    }
  }
}

// A two-row table: the first row holds only labels (no digits), exactly one row with the same number of cells follows, and the
// row after that (if any) has a different shape. Each column pairs its label with the value under it; the quote is the value row.
function headerPairs(lines, index) {
  const header = lines[index];
  const next = lines[index + 1];
  if (!header?.includes(' | ') || !next?.includes(' | ')) return null;
  const labels = cellsOf(header);
  const values = cellsOf(next);
  if (labels.length < 2 || labels.length !== values.length || labels.some(cell => /\d/.test(cell)) || values.some(cell => isLabelCell(cell))) return null;
  if (!labels.some(cell => isLabelCell(cell))) return null;
  const after = lines[index + 2];
  if (after && after.includes(' | ') && cellsOf(after).length === labels.length) return null;
  return labels.map((label, column) => ({ label, rest: values[column], quote: next })).filter(pair => pair.label && pair.rest);
}

/**
 * Reads candidate facts from sectioned chunks ({ id, page, blockIndexes, text }) and groups them into facts:
 *   one distinct value  -> extracted_unverified, primary evidence plus corroborating quotes of the same value
 *   several values      -> conflicting, no value, one conflicting quote per distinct value
 * seller_type with no printed seller gives state 'unknown' and no evidence; a seller is never inferred.
 * Returns { facts, truncated }.
 */
export function extractFacts(chunks) {
  const found = [];
  let lines = 0;
  let truncated = false;
  for (const chunk of (Array.isArray(chunks) ? chunks : []).slice(0, EXTRACTION_LIMITS.maxChunks)) {
    if (!chunk || typeof chunk.text !== 'string') continue;
    const chunkLines = chunk.text.split('\n').map(raw => raw.trim());
    const before = found.length;
    for (const [index, line] of chunkLines.entries()) {
      if (!line || line.length > EXTRACTION_LIMITS.maxLineChars) continue;
      lines += 1;
      if (lines > EXTRACTION_LIMITS.maxLines) { truncated = true; break; }
      readLine({ line, chunk, add: candidate => found.push(candidate) });
      const pairs = headerPairs(chunkLines, index);
      if (pairs) readLine({ line: chunkLines[index + 1], chunk, add: candidate => { if (!candidate.memberAge && candidate.factType !== 'premium_total') found.push(candidate); }, pairs });
    }
    if (truncated) break;
    readChunkPhrases({ chunk, add: candidate => found.push(candidate), hadPeriod: found.slice(before).some(candidate => candidate.factType === 'policy_period') });
  }

  // Members are numbered in reading order, one scope per member.
  let member = 0;
  for (const candidate of found) {
    if (candidate.memberAge) { member += 1; candidate.scopeKey = `member_${member}`; }
  }

  const groups = new Map();
  for (const candidate of found) {
    const key = `${candidate.factType}\u0000${candidate.scopeKey}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }

  const facts = [];
  for (const group of groups.values()) {
    const { factType, scopeKey } = group[0];
    const kind = FACT_TYPES[factType].parse;
    const byValue = new Map();
    for (const candidate of group) {
      const id = comparable(kind, candidate.value);
      if (id === null) continue;
      if (!byValue.has(id)) byValue.set(id, []);
      byValue.get(id).push(candidate);
    }
    if (byValue.size === 0) continue;
    const evidenceOf = (candidate, role) => ({ role, quote: candidate.quote, page: candidate.page, blockIndex: candidate.blockIndex, clauseId: candidate.clauseId });
    if (byValue.size === 1) {
      const [only] = byValue.values();
      const seen = new Set();
      const evidence = [];
      for (const candidate of only) {
        const id = `${candidate.page}:${candidate.quote}`;
        if (seen.has(id)) continue;
        seen.add(id);
        evidence.push(evidenceOf(candidate, evidence.length === 0 ? 'primary' : 'corroborating'));
        if (evidence.length >= EXTRACTION_LIMITS.maxEvidencePerFact) break;
      }
      facts.push({ factType, scopeKey, state: 'extracted_unverified', value: only[0].value, raw: only[0].raw, evidence });
    } else {
      const evidence = [...byValue.values()].slice(0, EXTRACTION_LIMITS.maxEvidencePerFact).map(list => evidenceOf(list[0], 'conflicting'));
      facts.push({ factType, scopeKey, state: 'conflicting', value: null, raw: null, evidence });
    }
  }

  // The seller type is always recorded: unknown when nothing is printed. Never inferred as 'direct'.
  if (!facts.some(fact => fact.factType === 'seller_type')) {
    facts.push({ factType: 'seller_type', scopeKey: '', state: 'unknown', value: null, raw: null, evidence: [] });
  }
  if (facts.length > EXTRACTION_LIMITS.maxFacts) truncated = true;
  return { facts: facts.slice(0, EXTRACTION_LIMITS.maxFacts), truncated };
}
